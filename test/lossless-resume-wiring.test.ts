/**
 * A headless restart through the real extension (src/index.ts), mocked runner: what the last process left behind goes
 * on by itself, once, and the parent is told by id.
 */
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
let hermetic: Hermetic | undefined;
const booted: Array<Map<string, any>> = [];
/** The parent session's entries, as its file would hold them across restarts. */
let entries: unknown[] = [];
/** The short id the parent sees, by internal id. */
const names = new Map<string, string>();
let runs: { id: string; prompt: string; options: any; finish: (text?: string) => void }[] = [];

const parent = () => join(process.cwd(), "parent.jsonl");
const sessionOf = (id: string) => join(process.cwd(), `${id}.jsonl`);
const leaves = new Map<string, string>();
let nextMessage = 0;
function line(file: string, message: unknown) {
  const parentId = leaves.get(file) ?? null;
  const id = String(++nextMessage);
  leaves.set(file, id);
  return JSON.stringify({ type: "message", id, parentId, timestamp: new Date(0).toISOString(), message }) + "\n";
}
/** The agent makes a turn: a reply with a tool call that never comes back. */
const turn = (id: string, command: string) => appendFileSync(sessionOf(id), line(sessionOf(id), {
  role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: command, name: "bash", arguments: { command } }],
}));

beforeEach(() => {
  vi.stubEnv("PI_SUBAGENTS_AUTO_RESUME", "1");
  vi.stubEnv("PI_SUBAGENTS_RESUME_FILTER", undefined);
  names.clear();
  leaves.clear();
  entries = [];
  runs = [];
  vi.mocked(runAgent).mockReset();
  vi.mocked(runAgent).mockImplementation((_c: any, _t: any, prompt: any, options: any) => new Promise((resolve) => {
    const id = options.agentId as string;
    const file = sessionOf(id);
    if (!options.resumeSessionFile) {
      writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "0b9f3c1e-2a4d-4c8e-9f10-1a2b3c4d5e6f", timestamp: new Date(0).toISOString(), cwd: process.cwd() })}\n`);
    }
    const session = { steer: vi.fn(async () => {}), dispose: vi.fn(), subscribe: () => () => {}, messages: [], sessionManager: { getSessionFile: () => file, getLeafId: () => leaves.get(file) }, model: { provider: "p", id: "m", name: "M" } } as any;
    options.onSessionCreated?.(session);
    appendFileSync(file, line(file, { role: "user", content: [{ type: "text", text: prompt }] }));
    const finish = (text = "done") => resolve({ responseText: text, session, aborted: false, steered: false } as any);
    options.signal?.addEventListener("abort", () => finish("half"));
    runs.push({ id, prompt, options, finish });
  }) as any);
});

afterEach(async () => {
  for (const lifecycle of booted.splice(0)) await lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  vi.unstubAllEnvs();
  hermetic?.restore();
  hermetic = undefined;
});

const sessionCtx = (mode: string) => ctx({
  mode, sessionManager: { getSessionId: () => "s1", getBranch: () => [...entries], getSessionFile: parent },
});

async function boot(opts: { mode?: string; maxConcurrent?: number } = {}) {
  hermetic ??= hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, maxConcurrent: opts.maxConcurrent ?? 10 } });
  const b = makePi();
  b.pi.appendEntry.mockImplementation((customType: string, data: unknown) => { entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) }); });
  subagentsExtension(b.pi);
  booted.push(b.lifecycle);
  const c = sessionCtx(opts.mode ?? "print");
  await b.lifecycle.get("session_start")({ reason: "startup" }, c);
  return {
    ...b, c,
    begin: async () => (await b.lifecycle.get("before_agent_start")({ prompt: "continue" }, c))?.message as { content: string; details: { ids: string[] } } | undefined,
    /** Return the internal ID used in the journal and the child session. */
    spawn: async (description: string, extra: Record<string, unknown> = {}) => {
      const answer = textOf(await b.tools.get("Agent").execute(
        `tc-${description}`, { prompt: `task ${description}`, description, subagent_type: "Explore", run_in_background: true, ...extra }, undefined, undefined, c,
      ));
      const name = /Agent ID: (\S+)/.exec(answer)![1];
      const id = (globalThis as any)[MANAGER_KEY].getRecord(name).id as string;
      names.set(id, name);
      return id;
    },
  };
}

/** SIGKILL: nothing more is written, whatever runs is gone. */
function kill() {
  booted.length = 0;
  runs = [];
  delete (globalThis as any)[MANAGER_KEY];
}
const named = (type: string) => entries.filter((e: any) => e.customType === type).map((e: any) => e.data);

describe("interrupted agents of a headless session", () => {
  it.each(["kill", "quit"])("are resumed by the plugin after a %s, told what was cut, and named to the parent as resumed", async (how) => {
    const first = await boot();
    const a = await first.spawn("audit");
    const b = await first.spawn("fuzz");
    await flush();
    turn(a, "make poc");
    if (how === "quit") await first.lifecycle.get("session_shutdown")({ reason: "quit" });
    kill();

    const second = await boot();
    expect(runs).toEqual([]); // with the first run, not before it
    const notice = (await second.begin())!;
    await flush();
    expect(runs.map((r) => r.id).sort()).toEqual([a, b].sort());
    const again = runs.find((r) => r.id === a)!;
    expect(again.options.resumeSessionFile).toBe(sessionOf(a));
    expect(again.prompt).toContain("Interrupted tools: bash");
    expect(again.prompt).not.toContain("make poc");
    expect(notice.content).toContain("ALREADY RESUMED");
    expect(notice.content).toContain(`- ${names.get(a)} (Explore): audit`);
    expect([...notice.details.ids].sort()).toEqual([a, b].sort());
    expect(await second.begin()).toBeUndefined();
  });

  it("in a session a person sits at, are only named, as before", async () => {
    const first = await boot({ mode: "tui" });
    const a = await first.spawn("audit");
    await flush();
    kill();
    const second = await boot({ mode: "tui" });
    expect((await second.begin())!.content).toContain(`resume it with the Agent tool`);
    await flush();
    expect(runs).toEqual([]);
    expect(named("subagents:interrupted-notice")).toEqual([{ ids: [a] }]);
  });

  it("are brought back three times without a new reply, then left to the parent; a new reply starts the count again", async () => {
    const first = await boot();
    const a = await first.spawn("audit");
    await flush();
    for (let i = 0; i < 2; i++) { kill(); await (await boot()).begin(); await flush(); expect(runs).toHaveLength(1); }
    turn(a, "progress");
    for (let i = 0; i < 3; i++) { kill(); await (await boot()).begin(); await flush(); expect(runs).toHaveLength(1); }
    kill();
    const last = await boot();
    const notice = (await last.begin())!;
    await flush();
    expect(runs).toEqual([]);
    expect(notice.content).toMatch(new RegExp(`NOT running[\\s\\S]*- ${names.get(a)} .*three attempts without a reply`));
    // Named and left: not taken up again by itself.
    kill();
    expect(await (await boot()).begin()).toBeUndefined();
  });

  it("not one a person stopped, also when the process dies before it has wound down", async () => {
    const first = await boot();
    const a = await first.spawn("audit");
    const b = await first.spawn("fuzz");
    await flush();
    vi.mocked(runAgent).mock.calls.length = 0;
    // The stop is asked for; its run has not ended when the process dies.
    const [, stop] = first.pi.events.on.mock.calls.find(([channel]: any[]) => channel === "subagents:rpc:stop");
    const stopped = stop({ requestId: "1", agentId: a });
    const atDeath = [...entries];
    await stopped;
    await flush();
    kill();
    entries = atDeath;
    expect(named("subagents:stop-requested")).toEqual([{ id: a }]);

    const second = await boot();
    const notice = (await second.begin())!;
    await flush();
    expect(runs.map((r) => r.id)).toEqual([b]);
    expect(notice.content).not.toContain(names.get(a));
    const failed = second.pi.events.emit.mock.calls.find(([key, data]: any[]) => key === "subagents:failed" && data.id === a);
    expect(failed[1].stopCause).toBeUndefined();
    // The parent still learns of the stop.
    second.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    expect(second.pi.sendMessage.mock.calls[0][0].content).toContain("STOPPED BY THE USER");
  });

  it("requires explicit opt-in at launch and restart", async () => {
    vi.stubEnv("PI_SUBAGENTS_AUTO_RESUME", undefined);
    const first = await boot();
    await first.spawn("first");
    await flush();
    expect(named("subagents:launch")).toEqual([]);
    kill();
    vi.stubEnv("PI_SUBAGENTS_AUTO_RESUME", "1");
    const notice = await (await boot()).begin();
    expect(notice?.content).toContain("resume");
    expect(runs).toHaveLength(0);
  });

  it.each(["disabled", "external", "hold-off"])("keeps recovery manual when %s", async mode => {
    await (await boot()).spawn("first");
    await flush();
    kill();
    if (mode === "disabled") vi.stubEnv("PI_SUBAGENTS_AUTO_RESUME", undefined);
    if (mode === "external") vi.stubEnv("PI_SUBAGENTS_RESUME_FILTER", "exit 2");
    if (mode === "hold-off") vi.stubEnv("PI_SUBAGENTS_HOLD", "0");
    expect((await (await boot()).begin())?.content).toContain("resume");
    expect(runs).toHaveLength(0);
  });

  it("does not convert interrupted foreground calls to background work", async () => {
    const first = await boot();
    void first.tools.get("Agent").execute("fg", {
      description: "read", prompt: "read", subagent_type: "Explore", run_in_background: false,
    }, undefined, undefined, first.c);
    await flush();
    expect(runs).toHaveLength(1);
    expect(named("subagents:launch")).toHaveLength(0);
    kill();
    await (await boot()).begin();
    expect(runs).toHaveLength(0);
  });

  it("leaves RPC work to its caller even with automatic recovery enabled", async () => {
    const first = await boot();
    const [, spawn] = first.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:spawn");
    await spawn({ requestId: "external", type: "Explore", prompt: "read", options: { description: "external job" } });
    await flush();
    expect(runs).toHaveLength(1);
    expect(named("subagents:launch")).toHaveLength(0);
    kill();
    await (await boot()).begin();
    await flush();
    expect(runs).toHaveLength(0);
  });

  it("retains the original turn bound on every restart", async () => {
    await (await boot()).spawn("check", { max_turns: 7 });
    await flush();
    for (let i = 0; i < 2; i++) {
      kill();
      await (await boot()).begin();
      await flush();
      expect(runs[0].options.maxTurns).toBe(7);
    }
  });

  it("never replays a started task from scratch when its checkpoint disappears", async () => {
    const id = await (await boot()).spawn("check");
    await flush();
    turn(id, "finished step");
    unlinkSync(sessionOf(id));
    kill();
    const notice = await (await boot()).begin();
    expect(notice?.content).toContain("NOT running");
    expect(runs).toHaveLength(0);
  });

  it("keeps the parent stop cause on a recovered record and event", async () => {
    const first = await boot();
    const id = await first.spawn("check");
    await flush();
    entries.push({ type: "custom", customType: "subagents:stop-requested", data: { id, stopCause: "parent" } });
    kill();
    const second = await boot();
    await second.begin();
    expect(runs).toHaveLength(0);
    expect(named("subagents:record").at(-1)).toMatchObject({ id, stopCause: "parent", pending: true });
    expect(second.pi.events.emit).toHaveBeenCalledWith("subagents:failed", expect.objectContaining({ id, stopCause: "parent", recovered: true }));
  });

  it("not one that belongs to the session this one was forked from", async () => {
    const first = await boot();
    const a = await first.spawn("audit");
    await flush();
    await first.lifecycle.get("session_shutdown")({ reason: "quit" });
    kill();
    for (const e of entries as any[]) if (e.data?.owner) e.data.owner = "/origin.jsonl";
    const notice = (await (await boot()).begin())!;
    await flush();
    expect(runs).toEqual([]);
    expect(notice.content).toContain(names.get(a));
  });
});

describe("launches that never started", () => {
  it.each(["kill", "quit"])("start after a %s with their prompt, options, id and name, and wait for their slot again", async (how) => {
    const first = await boot({ maxConcurrent: 1 });
    const a = await first.spawn("audit");
    const b = await first.spawn("fuzz", { name: "fuzzer", max_turns: 7 });
    await flush();
    expect(runs.map((r) => r.id)).toEqual([a]);
    if (how === "quit") await first.lifecycle.get("session_shutdown")({ reason: "quit" });
    kill();

    const second = await boot();
    const notice = (await second.begin())!;
    await flush();
    expect(runs.map((r) => r.id)).toEqual([a]);
    expect(notice.content).toMatch(new RegExp(`ALREADY RESUMED[\\s\\S]*${names.get(a)}[\\s\\S]*ALREADY STARTED[\\s\\S]*- ${names.get(b)} \\(Explore\\): fuzz`));
    // Killed again while it still waits, more often than an agent that ran may be: it has had no try yet.
    for (let i = 0; i < 4; i++) { turn(a, `t${i}`); kill(); await (await boot()).begin(); await flush(); expect(runs.map((r) => r.id)).toEqual([a]); }
    runs[0].finish();
    await flush();
    expect(runs[1]).toMatchObject({ id: b, prompt: "task fuzz", options: { maxTurns: 7 } });
    expect(runs[1].options.resumeSessionFile).toBeUndefined();
    expect((globalThis as any)[MANAGER_KEY].getRecord(b)).toMatchObject({ handle: "explore-2", alias: "fuzzer" });
    runs[1].finish();
    await flush();
    kill();
    // Both finished: nothing left to start.
    expect(await (await boot()).begin()).toBeUndefined();
  });

  it.each(["now check the parser", "task audit", "audit"])("a queued resume keeps its own prompt (%s)", async prompt => {
    const first = await boot({ maxConcurrent: 1 });
    const a = await first.spawn("audit");
    await flush();
    runs[0].finish();
    await flush();
    await first.spawn("fuzz");
    await flush();
    await first.spawn("again", { resume: a, prompt });
    kill();
    await (await boot()).begin();
    await flush();
    runs[0].finish();
    await flush();
    expect(runs.find(r => r.id === a)?.prompt).toBe(prompt);
  });

  it("a launch that failed in front of the parent is not started again", async () => {
    const first = await boot();
    await expect(first.spawn("audit", { isolation: "worktree" })).rejects.toThrow(/worktree/);
    kill();
    expect(await (await boot()).begin()).toBeUndefined();
  });

  it("in a session a person sits at, are named and not started", async () => {
    const first = await boot({ mode: "tui", maxConcurrent: 1 });
    await first.spawn("audit");
    const b = await first.spawn("fuzz");
    kill();
    const notice = (await (await boot({ mode: "tui" })).begin())!;
    await flush();
    expect(runs).toEqual([]);
    expect(notice.content).toMatch(new RegExp(`- ${names.get(b)} .*no checkpoint, cannot resume`));
  });
});

describe("a finished agent's notification", () => {
  const sent = (b: any) => b.pi.sendMessage.mock.calls.map((c: any[]) => c[0]);
  const endTurn = (b: any) => b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" } });

  it("survives a kill before delivery, and one between sending it and the session holding it", async () => {
    const first = await boot();
    const a = await first.spawn("audit");
    await flush();
    runs[0].finish("THE RESULT");
    await flush();
    kill();
    for (let i = 0; i < 2; i++) {
      const b = await boot();
      expect(await b.begin()).toBeUndefined();
      endTurn(b);
      expect(sent(b)).toHaveLength(1);
      expect(sent(b)[0]).toMatchObject({ customType: "subagent-notification", details: { id: a } });
      expect(sent(b)[0].content).toContain("THE RESULT");
      kill(); // sent, not in the session yet
    }
  });

  it("is not repeated once the session holds it", async () => {
    const first = await boot();
    await first.spawn("audit");
    await flush();
    runs[0].finish();
    await flush();
    endTurn(first);
    const { customType, content, details } = sent(first)[0];
    entries.push({ type: "custom_message", customType, content, details });
    kill();
    const second = await boot();
    endTurn(second);
    expect(sent(second)).toEqual([]);
  });

  it("is not repeated when get_subagent_result gave the result", async () => {
    const first = await boot();
    const a = await first.spawn("audit");
    await flush();
    runs[0].finish();
    await flush();
    await first.tools.get("get_subagent_result").execute("r", { agent_id: a }, undefined, undefined, first.c);
    expect(named("subagents:delivered")).toMatchObject([{ ids: [a] }]);
    kill();
    const second = await boot();
    endTurn(second);
    expect(sent(second)).toEqual([]);
  });

  it("is not sent on its own while the restart is still bringing agents back", async () => {
    const first = await boot();
    await first.spawn("audit");
    await flush();
    runs[0].finish();
    await flush();
    kill();
    const second = await boot();
    await new Promise((resolve) => setTimeout(resolve, 300)); // past the idle hold
    expect(sent(second)).toEqual([]);
  });
});

describe("shutdown and recovery boundaries", () => {
  it.each(["1", undefined])("respects a stop immediately followed by quit (auto %s)", async auto => {
    vi.stubEnv("PI_SUBAGENTS_AUTO_RESUME", auto);
    const first = await boot();
    const id = await first.spawn("parse");
    await flush();
    const [, stop] = first.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:stop");
    const request = stop({ requestId: "stop", agentId: id });
    const quit = first.lifecycle.get("session_shutdown")({ reason: "quit" });
    await Promise.all([request, quit]);
    kill();

    const next = await boot();
    const notice = await next.begin();
    await flush();
    expect(runs).toHaveLength(0);
    expect(notice?.content ?? "").not.toContain("resume");
    const record = named("subagents:record").at(-1);
    expect(record).toMatchObject({ id, status: "stopped", pending: true });
    expect(record.stopCause).toBeUndefined();
    next.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    expect(next.pi.sendMessage.mock.calls[0][0].content).toContain("STOPPED BY THE USER");
  });

  it("marks missing files unavailable in manual recovery", async () => {
    vi.stubEnv("PI_SUBAGENTS_AUTO_RESUME", undefined);
    const first = await boot();
    const id = await first.spawn("read");
    await flush();
    unlinkSync(sessionOf(id));
    kill();

    const next = await boot();
    const notice = await next.begin();
    await flush();
    expect(runs).toHaveLength(0);
    expect(notice?.content).toContain(`${names.get(id)} (Explore, no checkpoint, cannot resume)`);
  });

  it("recovers once after a second crash before the first prompt", async () => {
    const first = await boot();
    const id = await first.spawn("collect");
    await flush();
    turn(id, "read fixtures");
    kill();
    await boot();
    kill();

    const next = await boot();
    const notice = await next.begin();
    await flush();
    expect(runs.map(r => r.id)).toEqual([id]);
    expect(runs[0].prompt).toContain("Interrupted tools: bash");
    expect(notice?.content).toContain("ALREADY RESUMED");
  });

  it("preserves the checkpoint of a queued resume through repeated restarts", async () => {
    const first = await boot({ maxConcurrent: 1 });
    const id = await first.spawn("look");
    await flush();
    runs[0].finish();
    await flush();
    const other = await first.spawn("parse");
    await flush();
    await first.spawn("review", { resume: id, prompt: "same" });
    for (let i = 0; i < 3; i++) {
      turn(other, "read");
      kill();
      const next = await boot();
      await next.begin();
      await flush();
      expect(runs.map(r => r.id)).toEqual([other]);
    }
    runs[0].finish();
    await flush();
    expect(runs[1]).toMatchObject({ id, prompt: "same", options: { resumeSessionFile: sessionOf(id) } });
  });
});

describe("completion event and restart ordering", () => {
  it("delivers the saved result without rerunning a child when a listener sees completion just before a crash", async () => {
    const first = await boot();
    let snapshot: unknown[] | undefined;
    first.pi.events.emit.mockImplementation((event: string) => {
      if (event === "subagents:completed") snapshot = structuredClone(entries);
    });
    const id = await first.spawn("read fixture");
    await flush();
    const file = sessionOf(id);
    appendFileSync(file, line(file, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "fixture total 21" }] }));
    runs[0].finish("fixture total 21");
    await flush();
    expect(snapshot).toBeDefined();
    kill();
    entries = snapshot!;

    const second = await boot();
    await second.begin();
    await flush();
    expect(runs).toHaveLength(0);
    second.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "stop" } });
    expect(second.pi.sendMessage.mock.calls).toHaveLength(1);
    expect(second.pi.sendMessage.mock.calls[0][0].content).toContain("fixture total 21");
  });
});
