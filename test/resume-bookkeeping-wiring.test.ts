// Resume and agent-record bookkeeping, driven through the real extension with
// the model calls mocked: what a resume keeps, what it reports, and what a
// grouped result survives.

import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";
import type * as OutputFileModule from "../src/output-file.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/output-file.js", async () => {
  const actual = await vi.importActual<typeof OutputFileModule>("../src/output-file.js");
  return {
    ...actual,
    createOutputFilePath: vi.fn(() => "/tmp/fake-subagent.output"),
    writeInitialEntry: vi.fn(),
    ensureOutputFile: vi.fn(),
    streamToOutputFile: vi.fn(() => vi.fn()),
  };
});

import { RECORD_ENTRY_TYPE } from "../src/agent-manager.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { streamToOutputFile } from "../src/output-file.js";
import { flush, type Hermetic, hermeticDir, makePi, ctx as mkCtx } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
let hermetic: Hermetic | undefined;
let shutdown: (() => Promise<void>) | undefined;

afterEach(async () => {
  await shutdown?.();
  shutdown = undefined;
  delete (globalThis as any)[MANAGER_KEY];
  hermetic?.restore();
  hermetic = undefined;
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(streamToOutputFile).mockClear();
});

const text = (r: any): string => (Array.isArray(r?.content) ? r.content.map((c: any) => c?.text ?? "").join("\n") : String(r));
const idOf = (r: any): string => {
  const m = /Agent ID: (\S+)/.exec(text(r));
  if (!m) throw new Error(text(r));
  return m[1];
};

function fakeSession(prompt: string) {
  return {
    messages: [{ role: "user", content: prompt }] as any[],
    subscribe: vi.fn(() => vi.fn()),
    steer: vi.fn(async () => {}),
    dispose: vi.fn(),
    isStreaming: false,
    sessionManager: { getSessionFile: () => undefined },
  } as any;
}

/**
 * runAgent: a prompt listed in `auto` settles at once; any other settles when
 * `release(prompt, text)` is called, or as aborted when its run is stopped.
 */
function controlledRunner(auto: Record<string, string> = {}) {
  const pending = new Map<string, (t: string) => void>();
  vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, prompt: string, o: any) => {
    const s = fakeSession(prompt);
    o.onSessionCreated?.(s);
    const t = prompt in auto
      ? auto[prompt]
      : await new Promise<string | undefined>((resolve) => {
        pending.set(prompt, resolve);
        o.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    if (t === undefined) return { responseText: "", session: s, aborted: true, steered: false } as any;
    s.messages.push({ role: "assistant", content: [{ type: "text", text: t }] });
    return { responseText: t, session: s, aborted: false, steered: false } as any;
  });
  return { release: (p: string, t: string) => pending.get(p)!(t) };
}

async function boot(settings: Record<string, unknown> = {}, ctxOver: Record<string, unknown> = {}) {
  hermetic = hermeticDir({ settings: { schedulingEnabled: false, ...settings } });
  const b = makePi();
  subagentsExtension(b.pi);
  const c = mkCtx(ctxOver);
  await b.lifecycle.get("session_start")?.({ type: "session_start" }, c);
  shutdown = async () => { await b.lifecycle.get("session_shutdown")?.({}, c); };
  const call = (name: string, params: any, id = "call") => b.tools.get(name).execute(id, params, undefined, undefined, c);
  return { ...b, c, call };
}

const sentText = (pi: any): string => pi.sendMessage.mock.calls.map((c: any) => c[0].content).join("\n=====\n");

describe("group join: a resume before the group reports", () => {
  it("delivers the answer the agent finished with, not the resumed run's state", async () => {
    const runner = controlledRunner();
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {})); // resumed run still going
    const turn = new AbortController();
    const b = await boot({ defaultJoinMode: "group" }, { signal: turn.signal });
    const a = idOf(await b.call("Agent", { prompt: "A", description: "agent A", subagent_type: "general-purpose", run_in_background: true }, "tc-a"));
    await b.call("Agent", { prompt: "B", description: "agent B", subagent_type: "general-purpose", run_in_background: true }, "tc-b");
    await b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" } });
    runner.release("A", "A FIRST ANSWER");
    await flush();
    expect(b.pi.sendMessage).not.toHaveBeenCalled(); // held for B

    await b.call("Agent", { prompt: "follow-up", description: "agent A again", subagent_type: "general-purpose", resume: a, run_in_background: true }, "tc-resume");
    runner.release("B", "B ANSWER");
    await flush();
    await b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    await flush();

    const sent = sentText(b.pi);
    expect(sent).toContain("A FIRST ANSWER");
    expect(sent).toContain("B ANSWER");
    expect(sent).toContain("<tool-use-id>tc-a</tool-use-id>");
  });
});

describe("group join: a resumed run that finishes before the group reports", () => {
  /** Boot in `group` mode with a parent turn that can be ended (`setTurn(false)`). */
  async function bootGroup() {
    const turn = new AbortController();
    let active = true;
    const b = await boot({ defaultJoinMode: "group" });
    Object.defineProperty(b.c, "signal", { get: () => (active ? turn.signal : undefined), configurable: true });
    return { ...b, setTurn: (on: boolean) => { active = on; } };
  }
  const notificationWindow = () => new Promise((resolve) => setTimeout(resolve, 400));

  it("delivers each run once and associates the resumed answer with its new call", async () => {
    const runner = controlledRunner();
    let finishResume!: (r: unknown) => void;
    vi.mocked(resumeAgent).mockImplementation(() => new Promise((resolve) => { finishResume = resolve; }));
    const b = await bootGroup();
    const a = idOf(await b.call("Agent", { prompt: "A", description: "agent A", subagent_type: "general-purpose", run_in_background: true }, "tc-a"));
    await b.call("Agent", { prompt: "B", description: "agent B", subagent_type: "general-purpose", run_in_background: true }, "tc-b");
    await b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" } });
    runner.release("A", "A FIRST ANSWER");
    await flush();

    await b.call("Agent", { prompt: "follow-up", description: "agent A again", subagent_type: "general-purpose", resume: a, run_in_background: true }, "tc-resume");
    await b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    b.setTurn(false);
    finishResume({ text: "A SECOND ANSWER" });
    await flush();
    runner.release("B", "B ANSWER");
    await flush();
    await notificationWindow();

    const sent = sentText(b.pi);
    expect(sent).toContain("A SECOND ANSWER");
    expect(sent).toContain("B ANSWER");
    expect(sent.match(/A FIRST ANSWER/g)).toHaveLength(1);
    expect(sent.match(/A SECOND ANSWER/g)).toHaveLength(1);
    expect(sent).toContain("<tool-use-id>tc-resume</tool-use-id>");
  });

  it("does not let the held result replace a newer completion still waiting to be sent", async () => {
    const runner = controlledRunner();
    vi.mocked(resumeAgent).mockResolvedValue({ text: "A SECOND ANSWER" } as any);
    const b = await bootGroup();
    const a = idOf(await b.call("Agent", { prompt: "A", description: "agent A", subagent_type: "general-purpose", run_in_background: true }, "tc-a"));
    await b.call("Agent", { prompt: "B", description: "agent B", subagent_type: "general-purpose", run_in_background: true }, "tc-b");
    await b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" } });
    runner.release("A", "A FIRST ANSWER");
    await flush();

    // Resumed and finished (a later completion) inside a turn that is then
    // aborted: its notification waits.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await b.call("Agent", { prompt: "follow-up", description: "agent A again", subagent_type: "general-purpose", resume: a, run_in_background: true }, "tc-resume");
    await flush();
    await b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "aborted" } });
    b.setTurn(false);
    runner.release("B", "B ANSWER");
    await flush();
    await notificationWindow();

    const sent = sentText(b.pi);
    expect(sent).toContain("A SECOND ANSWER");
    expect(sent).toContain("B ANSWER");
  });
});

describe("shutdown with results held for a group", () => {
  const pendingRecords = (pi: any, id: string) =>
    pi.appendEntry.mock.calls.filter(([type, data]: [string, any]) => type === RECORD_ENTRY_TYPE && data.shortId === id && data.pending === true);

  it("writes a result the group join holds as pending", async () => {
    const runner = controlledRunner();
    const turn = new AbortController();
    const b = await boot({ defaultJoinMode: "group" }, { signal: turn.signal });
    const a = idOf(await b.call("Agent", { prompt: "A", description: "agent A", subagent_type: "general-purpose", run_in_background: true }, "tc-a"));
    await b.call("Agent", { prompt: "B", description: "agent B", subagent_type: "general-purpose", run_in_background: true }, "tc-b");
    await b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" } });
    runner.release("A", "A ANSWER");
    await flush();
    expect(b.pi.sendMessage).not.toHaveBeenCalled(); // held for B

    await shutdown!();
    shutdown = undefined;
    expect(pendingRecords(b.pi, a)).toHaveLength(1);
  });

  it("writes a result held for its turn's group as pending", async () => {
    const runner = controlledRunner();
    const turn = new AbortController();
    const b = await boot({ defaultJoinMode: "group" }, { signal: turn.signal });
    const a = idOf(await b.call("Agent", { prompt: "A", description: "agent A", subagent_type: "general-purpose", run_in_background: true }, "tc-a"));
    await b.call("Agent", { prompt: "B", description: "agent B", subagent_type: "general-purpose", run_in_background: true }, "tc-b");
    runner.release("A", "A ANSWER"); // before the turn ends: waits for its group to be registered
    await flush();

    await shutdown!();
    shutdown = undefined;
    expect(pendingRecords(b.pi, a)).toHaveLength(1);
  });
});

describe("foreground resume of a live agent", () => {
  it("opens the transcript stream, as a background resume does", async () => {
    controlledRunner({ "first task": "first answer" });
    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer" } as any);
    const b = await boot();
    const id = idOf(await b.call("Agent", { prompt: "first task", description: "First", subagent_type: "general-purpose", run_in_background: true }));
    await flush();

    vi.mocked(streamToOutputFile).mockClear();
    const fg = await b.call("Agent", { prompt: "again", description: "x", subagent_type: "general-purpose", resume: id, run_in_background: false });
    expect(text(fg)).toContain("resumed answer");
    expect(streamToOutputFile).toHaveBeenCalledTimes(1);
  });

  it("keeps the resume call's description", async () => {
    controlledRunner({ "first task": "first answer" });
    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer" } as any);
    const b = await boot();
    const id = idOf(await b.call("Agent", { prompt: "first task", description: "Original task", subagent_type: "general-purpose", run_in_background: true }));
    await flush();
    await b.call("Agent", { prompt: "do the new thing", description: "Brand new task", subagent_type: "general-purpose", resume: id, run_in_background: false });
    const list = text(await b.call("list_subagents", {}));
    expect(list).toContain("Brand new task");
    expect(list).not.toContain("Original task");
  });

  it("keeps the description of a background resume too", async () => {
    controlledRunner({ "first task": "first answer" });
    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer" } as any);
    const b = await boot();
    const id = idOf(await b.call("Agent", { prompt: "first task", description: "Original task", subagent_type: "general-purpose", run_in_background: true }));
    await flush();
    await b.call("Agent", { prompt: "do the new thing", description: "Brand new task", subagent_type: "general-purpose", resume: id, run_in_background: true });
    expect((globalThis as any)[MANAGER_KEY].getRecord(id).description).toBe("Brand new task");
  });
});

describe("resume of a queued agent", () => {
  it("says it is still queued", async () => {
    controlledRunner();
    const b = await boot({ maxConcurrent: 1 });
    await b.call("Agent", { prompt: "p1", description: "one", subagent_type: "general-purpose", run_in_background: true });
    const r2 = await b.call("Agent", { prompt: "p2", description: "two", subagent_type: "general-purpose", run_in_background: true });
    expect(text(r2)).toContain("queued");
    const res = await b.call("Agent", { prompt: "more", description: "x", subagent_type: "general-purpose", resume: idOf(r2) });
    expect(text(res)).toContain("is still queued");
    expect(text(res)).not.toContain("has no session");
  });
});

describe("a name equal to a saved agent's id", () => {
  it("does not shadow that agent in get_subagent_result or resume", async () => {
    const savedId = "0123abcd-4567-89e";
    const branch = [{
      type: "custom",
      customType: RECORD_ENTRY_TYPE,
      data: {
        id: savedId, type: "general-purpose", description: "saved one", status: "completed",
        resume: { id: savedId, type: "general-purpose", description: "saved one", sessionFile: "/nonexistent/saved.jsonl", completedAt: 1, handle: "general-purpose-9", status: "completed" },
      },
    }];
    controlledRunner({ "live task": "LIVE ANSWER" });
    const b = await boot({}, { sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) } });
    const liveId = idOf(await b.call("Agent", { prompt: "live task", description: "live one", subagent_type: "general-purpose", name: savedId, run_in_background: true }));
    await flush();

    const result = text(await b.call("get_subagent_result", { agent_id: savedId }));
    expect(result).not.toContain(liveId);
    expect(result).toContain(savedId);

    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed" } as any);
    const resumed = text(await b.call("Agent", { prompt: "go on", description: "x", subagent_type: "general-purpose", resume: savedId }));
    expect(resumed).not.toContain(liveId);
    expect(resumeAgent).not.toHaveBeenCalled();
  });
});
