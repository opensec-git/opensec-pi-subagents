/**
 * 0.20.7: agents the end of the parent session interrupted are recorded as
 * such, and the next start of that session tells the parent, once, to resume
 * them. Real extension (src/index.ts), mocked runner.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension, { crashedAgentsFromEntries, formatInterruptedNotice, interruptedAgentsFromEntries } from "../src/index.js";
import { sessionTaskDir } from "../src/output-file.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
let hermetic: Hermetic | undefined;
const booted: Array<Map<string, any>> = [];

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
  hermetic = hermeticDir({ settings: { outputTranscript: false } });
});

afterEach(async () => {
  for (const lifecycle of booted.splice(0)) await lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  hermetic?.restore();
  hermetic = undefined;
});

function sessionPath() {
  const path = join(process.cwd(), "agent-session.jsonl");
  writeFileSync(path, `${JSON.stringify({
    type: "session", version: 3, id: "0b9f3c1e-2a4d-4c8e-9f10-1a2b3c4d5e6f",
    timestamp: new Date(0).toISOString(), cwd: process.cwd(),
  })}\n`);
  return path;
}

function fakeSession(file: string) {
  return {
    steer: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    messages: [],
    sessionManager: { getSessionFile: () => file },
    model: { provider: "anthropic", id: "claude-haiku", name: "Claude Haiku" },
  } as any;
}

/** Every run lasts until it is aborted. */
function runUntilAborted(file: string) {
  vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, opts: any) => new Promise((resolve) => {
    const session = fakeSession(file);
    opts.onSessionCreated?.(session);
    opts.signal?.addEventListener("abort", () => resolve({ responseText: "half done", session, aborted: false, steered: false } as any));
  }) as any);
}

async function bootSession(branch: unknown[] = [], parentFile?: string, mode = "tui") {
  const b = makePi();
  subagentsExtension(b.pi);
  booted.push(b.lifecycle);
  await b.lifecycle.get("session_start")?.({ reason: "startup" }, ctx({ mode, sessionManager: { getSessionId: () => "s1", getBranch: () => branch, getSessionFile: () => parentFile } }));
  return b;
}

function entriesOf(pi: any): unknown[] {
  return pi.appendEntry.mock.calls.map(([customType, data]: [string, unknown]) => ({ type: "custom", customType, data }));
}

async function spawn(b: any, description: string, toolCtx = ctx()): Promise<string> {
  const r = await b.tools.get("Agent").execute(
    `tc-${description}`, { prompt: "go", description, subagent_type: "Explore", run_in_background: true },
    undefined, undefined, toolCtx,
  );
  return r.details.agentId;
}

/** Stop an agent as a user does (here through the cross-extension RPC stop). */
async function userStop(b: any, agentId: string) {
  const [, stop] = b.pi.events.on.mock.calls.find(([channel]: any[]) => channel === "subagents:rpc:stop");
  await stop({ requestId: "stop-1", agentId });
  await flush();
}

/** The process dies under an instance: no shutdown, nothing more written. Its runs are left hanging. */
function crash(b: any) {
  booted.splice(booted.indexOf(b.lifecycle), 1);
  delete (globalThis as any)[MANAGER_KEY];
}

/** Shut an instance down as a quit does, and forget it. */
async function quit(b: any) {
  await b.lifecycle.get("session_shutdown")?.({ reason: "quit" });
  booted.splice(booted.indexOf(b.lifecycle), 1);
  delete (globalThis as any)[MANAGER_KEY];
}

describe("interrupted workflow recovery", () => {
  const id = "wf_0123456789ab";
  const run = (data: object = {}) => ({
    type: "custom", customType: "subagents:workflow-run",
    data: { id, owner: "s1", name: "audit", status: "running", hasArgs: true, ...data },
  });

  it("names the interrupted run only once and reminds the parent to provide inputs", async () => {
    const dir = sessionTaskDir(ctx().cwd, "s1");
    writeFileSync(join(dir, id + ".workflow.js"), "return args;");
    writeFileSync(join(dir, id + ".workflow.jsonl"), JSON.stringify({ index: 0, key: "q", ok: true, text: "answer" }));
    const entries = [run()];
    const b = await bootSession(entries);
    const notice = await b.lifecycle.get("before_agent_start")({}, ctx());
    expect(notice.message.content).toContain(`resumeFromRunId: "${id}" and the original args`);
    expect(runAgent).not.toHaveBeenCalled();
    crash(b);
    const c = await bootSession([...entries, ...entriesOf(b.pi)]);
    expect(await c.lifecycle.get("before_agent_start")({}, ctx())).toBeUndefined();
  });

  it("does not suggest replay when a valid answer is followed by a broken record", async () => {
    const dir = sessionTaskDir(ctx().cwd, "s1");
    writeFileSync(join(dir, id + ".workflow.js"), "return args;");
    writeFileSync(join(dir, id + ".workflow.jsonl"), '{"index":0,"key":"q","ok":true,"text":"answer"}\n{');
    const b = await bootSession([run()]);
    const notice = await b.lifecycle.get("before_agent_start")({}, ctx());
    expect(notice.message.content).toContain("No complete replay checkpoint");
    expect(notice.message.content).not.toContain("resumeFromRunId");
  });

  it("does not suggest replay without a journal, or wake a stopped or foreign workflow", async () => {
    const b = await bootSession([run(), run({ id: "wf_111111111111", owner: "other" }),
      run({ id: "wf_222222222222" }), run({ id: "wf_222222222222", status: "stopped" })]);
    const notice = await b.lifecycle.get("before_agent_start")({}, ctx());
    expect(notice.message.details.ids).toEqual([id]);
    expect(notice.message.content).toContain("No complete replay checkpoint");
    expect(notice.message.content).not.toContain("resumeFromRunId");
  });

  it.each(["print", "json"])("hands a saved result to the prompt %s mode was started with, not to a turn of its own", async mode => {
    vi.useFakeTimers();
    try {
      const b = await bootSession([run({ status: "finished", message: { content: "SAVED", details: { id } } })], undefined, mode);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(b.pi.sendMessage).not.toHaveBeenCalled();
      const start = async () => (await Promise.all(b.pi.on.mock.calls
        .filter(([event]: [string]) => event === "before_agent_start")
        .map(([, handler]: [string, any]) => handler({}, ctx({ mode }))))).filter(Boolean);
      expect(await start()).toEqual([{ message: expect.objectContaining({ customType: "subagent-notification", content: "SAVED", details: { id } }) }]);
      expect(await start()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the full result of a settled workflow after a failed send without rerunning it", async () => {
    const content = "answer".repeat(4000);
    const branch = [run(), run({ status: "finished", message: { content, details: { id } } })];
    const b = await bootSession(branch);
    const end = { message: { role: "assistant", stopReason: "stop" } };
    b.pi.sendMessage.mockImplementationOnce(() => { throw new Error("busy"); });
    await b.lifecycle.get("turn_end")(end);
    crash(b);
    const c = await bootSession([...branch, ...entriesOf(b.pi)]);
    expect(await c.lifecycle.get("before_agent_start")({}, ctx())).toBeUndefined();
    await c.lifecycle.get("turn_end")(end);
    expect(c.pi.sendMessage.mock.calls[0][0].content).toBe(content);
    // A successful send followed by a cleared queue leaves no custom_message.
    expect(c.pi.appendEntry).not.toHaveBeenCalledWith("subagents:delivered", expect.anything());
    crash(c);
    const missing = [...branch, ...entriesOf(c.pi)];
    const d = await bootSession(missing);
    const prior = { type: "custom", customType: "another-extension", data: {} };
    const boundary = await d.lifecycle.get("turn_end")({ ...end, entries: [prior] }, ctx());
    expect(boundary.entries).toEqual([prior, expect.objectContaining({ type: "custom_message", content })]);
    expect(boundary.continue).toBe(true);
    expect(d.pi.sendMessage).not.toHaveBeenCalled();
    crash(d);
    const reopened = await bootSession([...missing, ...boundary.entries]);
    await reopened.lifecycle.get("turn_end")(end);
    expect(reopened.pi.sendMessage).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("an agent interrupted by its session's end", () => {
  it("is recorded with stopCause session-end, on the record and in its resume state", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const first = await bootSession();
    const id = await spawn(first, "long job");
    await flush();
    await quit(first);

    const last = entriesOf(first.pi).filter((e: any) => e.data?.id === id).at(-1) as any;
    expect(last.data).toMatchObject({ status: "stopped", stopCause: "session-end", resume: { id, sessionFile: file, stopCause: "session-end" } });
  });

  it("is named once to the first run of the next start, which records the notice", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const first = await bootSession();
    const a = await spawn(first, "audit");
    const b = await spawn(first, "fuzz");
    await flush();
    await quit(first);
    const entries = entriesOf(first.pi);

    const second = await bootSession(entries);
    const result = await second.lifecycle.get("before_agent_start")({ type: "before_agent_start", prompt: "continue" }, ctx());
    // Order follows the shutdown's records, which do not order agents started in the same millisecond.
    expect(result.message).toMatchObject({ customType: "subagents-interrupted", display: true });
    expect([...result.message.details.ids].sort()).toEqual([a, b].sort());
    expect(result.message.content).toContain("- river1 (Explore): audit");
    expect(result.message.content).toContain("- tiger2 (Explore): fuzz");
    expect(second.pi.appendEntry).toHaveBeenCalledWith("subagents:interrupted-notice", { ids: result.message.details.ids });
    // Once: the next run gets nothing.
    expect(await second.lifecycle.get("before_agent_start")({ type: "before_agent_start", prompt: "again" }, ctx())).toBeUndefined();
    await quit(second);

    // Nor does a later start that reads the notice entry.
    const third = await bootSession([...entries, ...entriesOf(second.pi)]);
    expect(await third.lifecycle.get("before_agent_start")({ type: "before_agent_start", prompt: "x" }, ctx())).toBeUndefined();
  });

  it("a foreground run Pi's shutdown aborted just before is recorded as interrupted too", async () => {
    const file = sessionPath();
    // A run that winds down only after the session is gone, like a tool still unwinding.
    let settle!: () => void;
    vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, opts: any) => new Promise((resolve) => {
      const session = fakeSession(file);
      opts.onSessionCreated?.(session);
      settle = () => resolve({ responseText: "half done", session, aborted: false, steered: false } as any);
    }) as any);
    const first = await bootSession();
    const toolCall = new AbortController();
    void first.tools.get("Agent").execute(
      "tc-fg", { prompt: "go", description: "foreground job", subagent_type: "Explore", run_in_background: false },
      toolCall.signal, undefined, ctx(),
    );
    await flush();
    toolCall.abort(); // Pi aborts the tool call, then fires session_shutdown
    await flush();
    const shutdown = quit(first);
    settle();
    await shutdown;

    const last = entriesOf(first.pi).filter((e: any) => e.customType === "subagents:record" && e.data?.description === "foreground job").at(-1) as any;
    expect(last.data).toMatchObject({ status: "stopped", stopCause: "session-end" });
  });

  it("an agent the user stopped is not named", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const first = await bootSession();
    const id = await spawn(first, "audit");
    await flush();
    await userStop(first, id);
    await quit(first);

    const last = entriesOf(first.pi).filter((e: any) => e.data?.id === id).at(-1) as any;
    expect(last.data.status).toBe("stopped");
    expect(last.data.stopCause).toBeUndefined();
    const second = await bootSession(entriesOf(first.pi));
    expect(await second.lifecycle.get("before_agent_start")({ type: "before_agent_start", prompt: "x" }, ctx())).toBeUndefined();
  });
});

describe("an agent the process died under (0.20.10)", () => {
  const parent = () => join(process.cwd(), "parent-session.jsonl");
  /** The main session's ctx, as Pi hands it to a tool: it names the session file. */
  const pctx = () => ctx({ sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionFile: () => parent() } });

  it("names an interrupted queued job without inventing a checkpoint", async () => {
    hermetic?.restore();
    hermetic = hermeticDir({ settings: { outputTranscript: false, maxConcurrent: 1 } });
    runUntilAborted(sessionPath());
    const first = await bootSession([], parent());
    await spawn(first, "busy", pctx());
    const id = await spawn(first, "audit", pctx());
    const branch = entriesOf(first.pi);
    const queued = branch.find((e: any) => e.customType === "subagents:running" && e.data.id === id) as any;
    expect(queued.data.queued).toBe(true);
    crash(first);
    vi.mocked(runAgent).mockClear();
    const b = await bootSession(branch, parent());
    const notice = await b.lifecycle.get("before_agent_start")({}, ctx());
    expect(notice.message.content).toContain(`${queued.data.shortId} (Explore, no checkpoint, cannot resume)`);
    expect(notice.message.content).toContain("resume with Agent");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("is named once to the next start, recorded as interrupted, and resumable by its id", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const first = await bootSession([], parent());
    const a = await spawn(first, "audit", pctx());
    const b = await spawn(first, "fuzz", pctx());
    await flush();
    const entries = entriesOf(first.pi);
    // Written while they run, with what resuming them needs.
    const running = entries.filter((e: any) => e.customType === "subagents:running") as any[];
    expect(running.map((e) => e.data.id).sort()).toEqual([a, b].sort());
    expect(running[0].data).toMatchObject({ owner: parent(), resume: { sessionFile: file } });
    expect(running[0].data.resume.handle).toBeTruthy();
    expect(entries.some((e: any) => e.customType === "subagents:record")).toBe(false);
    crash(first);

    const second = await bootSession(entries, parent());
    const records = entriesOf(second.pi).filter((e: any) => e.customType === "subagents:record") as any[];
    expect(records.map((e) => e.data.id).sort()).toEqual([a, b].sort());
    expect(records[0].data).toMatchObject({ status: "stopped", stopCause: "session-end", resume: { sessionFile: file, stopCause: "session-end" } });
    const result = await second.lifecycle.get("before_agent_start")({ type: "before_agent_start", prompt: "continue" }, ctx());
    expect([...result.message.details.ids].sort()).toEqual([a, b].sort());

    const resumed = await second.tools.get("Agent").execute(
      "tc-resume", { prompt: "continue", description: "audit", resume: a, run_in_background: true },
      undefined, undefined, pctx(),
    );
    expect(textOf(resumed)).not.toContain("Agent not found");
    expect(textOf(resumed)).toContain("Agent ID: river1");
    await flush();
    // The resumed run is running again, so it gets its own entry.
    expect(entriesOf(second.pi).some((e: any) => e.customType === "subagents:running" && e.data.id === a)).toBe(true);
  });

  it("a later start that reads those records names nothing again", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const first = await bootSession([], parent());
    await spawn(first, "audit", pctx());
    await flush();
    const entries = entriesOf(first.pi);
    crash(first);
    const second = await bootSession(entries, parent());
    await second.lifecycle.get("before_agent_start")({ type: "before_agent_start", prompt: "continue" }, ctx());
    const later = [...entries, ...entriesOf(second.pi)];
    await quit(second);
    const third = await bootSession(later, parent());
    expect(entriesOf(third.pi).filter((e: any) => e.customType === "subagents:record")).toEqual([]);
    expect(await third.lifecycle.get("before_agent_start")({ type: "before_agent_start", prompt: "x" }, ctx())).toBeUndefined();
  });

  it("an agent that finished, or a clean quit, leaves nothing to recover", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const first = await bootSession([], parent());
    const a = await spawn(first, "audit", pctx());
    await spawn(first, "fuzz", pctx());
    await flush();
    await userStop(first, a);
    await quit(first);
    expect(crashedAgentsFromEntries(entriesOf(first.pi), parent())).toEqual([]);
  });
});

describe("crashedAgentsFromEntries", () => {
  const running = (id: string, owner = "/p.jsonl") =>
    ({ type: "custom", customType: "subagents:running", data: { id, type: "Explore", description: id, startedAt: 5, owner, resume: { id, sessionFile: "/missing.jsonl", handle: "explore" } } });
  const record = (id: string) => ({ type: "custom", customType: "subagents:record", data: { id, status: "completed" } });

  it("keeps running entries no later record answers, of this owner only", () => {
    const entries = [running("a"), running("b"), record("b"), record("c"), running("c"), running("d", "/fork-origin.jsonl")];
    const out = crashedAgentsFromEntries(entries, "/p.jsonl");
    expect(out.map((d) => d.id)).toEqual(["a", "c"]);
    expect(out[0]).toMatchObject({ status: "stopped", stopCause: "session-end", completedAt: 5, resume: { handle: "explore", status: "stopped", stopCause: "session-end", completedAt: 5 } });
    expect(crashedAgentsFromEntries(entries, undefined)).toEqual([]);
  });

  it("skips agents whose writer, another Pi process, still runs; a later entry of the same agent decides", () => {
    const by = (id: string, pid: number) => {
      const e = running(id);
      return { ...e, data: { ...e.data, writer: { host: "h", pid, start: 1 } } };
    };
    const alive = (w: unknown) => (w as { pid?: number } | undefined)?.pid === 111;
    const entries = [by("live", 111), by("dead", 222), running("old"), by("moved", 111), by("moved", 222)];
    expect(crashedAgentsFromEntries(entries, "/p.jsonl", alive).map((d) => d.id)).toEqual(["dead", "old", "moved"]);
    expect(crashedAgentsFromEntries([by("back", 222), by("back", 111)], "/p.jsonl", alive)).toEqual([]);
  });
});

describe("reading an interrupted run after a crash", () => {
  function say(text: string) {
    return { role: "assistant", content: [{ type: "text", text }], provider: "x", model: "y", stopReason: "stop", timestamp: 1 } as never;
  }

  // Exercise Pi's actual JSONL persistence and the extension's restart path.
  async function crashDuring(work: (child: SessionManager) => void, resumed = true) {
    const child = SessionManager.create(process.cwd(), join(process.cwd(), "children"));
    child.appendModelChange("x", "y");
    if (resumed) {
      child.appendMessage({ role: "user", content: "first run", timestamp: 1 });
      child.appendMessage(say("OLD ANSWER"));
    }
    const parent = sessionPath();
    vi.mocked(runAgent).mockImplementation((_c, _t, _p, opts) => new Promise(() => {
      opts?.onSessionCreated?.({ ...fakeSession(""), sessionManager: child });
    }));
    const first = await bootSession([], parent);
    const parentCtx = ctx({ sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionFile: () => parent } });
    const id = await spawn(first, "scan", parentCtx);
    await flush();
    work(child);
    crash(first);
    let entries = entriesOf(first.pi);
    async function read() {
      const next = await bootSession(entries, parent);
      const text = textOf(await next.tools.get("get_subagent_result").execute("tc-r", { agent_id: id }, undefined, undefined, parentCtx));
      entries = [...entries, ...entriesOf(next.pi)];
      crash(next);
      return text;
    }
    return { child, read };
  }

  it.each([false, true])("pins the partial answer across restarts (resumed=%s)", async resumed => {
    const { child, read } = await crashDuring(session => {
      session.appendMessage({ role: "user", content: "scan", timestamp: 2 });
      session.appendMessage(say("PARTIAL"));
    }, resumed);
    expect(await read()).toContain("PARTIAL");
    child.appendMessage({ role: "user", content: "later", timestamp: 3 });
    child.appendMessage(say("NEWER"));
    expect(await read()).toContain("PARTIAL");
  });

  it.each([false, true])("never borrows a previous answer (prompt saved=%s)", async prompted => {
    const { read } = await crashDuring(session => {
      if (prompted) session.appendMessage({ role: "user", content: "scan", timestamp: 2 });
    });
    expect(await read()).toContain("No output.");
  });

  it("keeps text before a steer, an empty assistant turn and a torn final line", async () => {
    const partial = "測".repeat(70000) + "END";
    const { read } = await crashDuring(session => {
      session.appendMessage({ role: "user", content: "scan", timestamp: 2 });
      session.appendMessage(say(partial));
      session.appendMessage({ role: "user", content: "steer", timestamp: 3 });
      session.appendMessage(say(""));
      appendFileSync(session.getSessionFile()!, '{"type":"message","id":');
    });
    expect((await read()).endsWith(partial)).toBe(true);
  });

  it("ignores a later run already present when the parent restarts", async () => {
    const { child, read } = await crashDuring(session => {
      session.appendMessage({ role: "user", content: "scan", timestamp: 2 });
      session.appendMessage(say("PARTIAL"));
    });
    child.appendMessage({ role: "user", content: "later", timestamp: 3 });
    child.appendMessage(say("NEWER"));
    expect(await read()).toContain("PARTIAL");
  });

  it("recovers older running records by leaf and never treats a queued resume as started", () => {
    const child = SessionManager.create(process.cwd(), join(process.cwd(), "children"));
    child.appendMessage({ role: "user", content: "prior", timestamp: 1 });
    const start = child.appendMessage(say("PRIOR"));
    const resume = { id: "a", sessionFile: child.getSessionFile(), sessionLeafId: start };
    const entry = { type: "custom", customType: "subagents:running", data: { id: "a", owner: "/parent", resume } };
    child.appendMessage({ role: "user", content: "scan", timestamp: 2 });
    child.appendMessage(say("PARTIAL"));
    child.appendCustomEntry("subagents:continuation");
    child.appendMessage({ role: "user", content: "steer", timestamp: 3 });
    const result = child.appendMessage(say("UPDATED"));
    const last = child.appendCustomEntry("metadata");
    expect(crashedAgentsFromEntries([entry], "/parent")[0].resume).toMatchObject({ sessionLeafId: last, interruptedResultId: result });
    const queued = { ...entry, data: { ...entry.data, queued: true } };
    expect(crashedAgentsFromEntries([queued], "/parent")[0].resume).toMatchObject({ sessionLeafId: start, interruptedResultId: null });
  });
});

describe("resume by exact id", () => {
  it("finds a top-level agent whose record has no handle", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const entry = {
      type: "custom", customType: "subagents:record",
      data: { id: "hand-1", type: "Explore", description: "old", status: "stopped", stopCause: "session-end",
        resume: { id: "hand-1", type: "Explore", description: "old", sessionFile: file, completedAt: 1, status: "stopped", stopCause: "session-end" } },
    };
    const b = await bootSession([entry]);
    const r = await b.tools.get("Agent").execute(
      "tc-r", { prompt: "continue", description: "old", resume: "hand-1", run_in_background: true },
      undefined, undefined, ctx(),
    );
    expect(textOf(r)).toContain("Agent ID: hand-1");
  });
});

describe("interruptedAgentsFromEntries", () => {
  const record = (id: string, data: Record<string, unknown>) =>
    ({ type: "custom", customType: "subagents:record", data: { id, type: "Explore", description: id, ...data } });
  const resume = { sessionFile: "/s.jsonl" };

  it("lists session-end stops with a saved session; a later record of the same agent replaces it", () => {
    const entries = [
      record("a", { status: "stopped", stopCause: "session-end", resume }),
      record("b", { status: "stopped", resume: { ...resume, stopCause: "session-end" } }),
      record("c", { status: "stopped", stopCause: "session-end" }), // no saved session
      record("d", { status: "stopped", resume }), // the user's stop
      record("e", { status: "stopped", stopCause: "session-end", resume }),
      record("e", { status: "completed", resume }), // resumed and finished since
    ];
    expect(interruptedAgentsFromEntries(entries)).toEqual([
      { id: "a", type: "Explore", description: "a" },
      { id: "b", type: "Explore", description: "b" },
    ]);
  });

  it("drops agents a notice entry already named", () => {
    const entries = [
      record("a", { status: "stopped", stopCause: "session-end", resume }),
      record("b", { status: "stopped", stopCause: "session-end", resume }),
      { type: "custom", customType: "subagents:interrupted-notice", data: { ids: ["a"] } },
    ];
    expect(interruptedAgentsFromEntries(entries).map((a) => a.id)).toEqual(["b"]);
  });

  it("formats the notice in the singular and the plural", () => {
    const one = formatInterruptedNotice([{ id: "a", type: "Explore", description: "audit" }]);
    expect(one).toBe([
      "<interrupted-agents>",
      "1 background agent of this session was still running when the session last ended, and was interrupted by that, not stopped by anyone. Each keeps its whole context: to finish its task, resume it with the Agent tool (`resume: \"<id>\"` and a prompt to continue) instead of starting a fresh agent, which would redo its work.",
      "- a (Explore): audit",
      "</interrupted-agents>",
    ].join("\n"));
    const two = formatInterruptedNotice([{ id: "a", type: "Explore", description: "x" }, { id: "b", type: "Plan", description: "y" }]);
    expect(two).toContain("2 background agents of this session were still running");
    expect(two).toContain("- b (Plan): y");
  });
});

describe("the texts the parent reads", () => {
  it("the Agent tool checks session availability before recommending resume after a stop or failure", async () => {
    const b = await bootSession();
    const agent = b.tools.get("Agent");
    expect(agent.description).toContain("For stopped or failed agents, use list_subagents to check whether a session is available to resume.");
    expect(agent.description).toContain("Use resume with an agent ID or its @handle and a new prompt to continue the same conversation.");
    expect(agent.description).not.toContain("keeps its whole context:");
    expect(agent.parameters.properties.resume.description).toContain("Finished, stopped and failed agents stay resumable, with their context");
  });

  it("a user stop still reports the outcome without prompting a resume", async () => {
    const file = sessionPath();
    runUntilAborted(file);
    const b = await bootSession();
    const id = await spawn(b, "audit");
    await flush();
    await userStop(b, id);
    b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } });
    await new Promise((r) => setTimeout(r, 300)); // past the notification hold
    const sent: string[] = b.pi.sendMessage.mock.calls.map((c: any[]) => String(c[0]?.content ?? ""));
    expect(sent.join("\n")).toContain("STOPPED BY THE USER");
    expect(sent.join("\n")).not.toContain("<resume>");
  });
});
