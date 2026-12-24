/**
 * lifecycle-races.test.ts — races between a run's settle, a stop and a resume
 * in AgentManager, with a mocked runner and mocked git.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import type { AgentRecord } from "../src/types.js";

vi.mock("../src/agent-runner.js", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(async () => {}),
  restoreWorktree: vi.fn(async () => undefined),
  isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { cleanupWorktree, createWorktree, restoreWorktree } from "../src/worktree.js";

const pi = {} as any;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function liveSession(file: string | undefined) {
  return {
    messages: [{ role: "assistant", content: [{ type: "text", text: "kept" }] }],
    dispose: vi.fn(),
    steer: vi.fn(async () => {}),
    isStreaming: false,
    sessionManager: { getSessionFile: () => file },
    extensionRunner: { hasHandlers: () => false, emit: vi.fn(async () => {}) },
  } as any;
}

let m: AgentManager | undefined;
let dir: string;
let file: string;
let ctx: any;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lifecycle-races-"));
  file = join(dir, "s.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "0b9f3c1e-2a4d-4c8e-9f10-1a2b3c4d5e6f", timestamp: new Date(0).toISOString(), cwd: dir })}\n`);
  ctx = { cwd: dir, modelRegistry: { find: () => undefined } };
});

afterEach(async () => {
  await m?.dispose();
  m = undefined;
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(createWorktree).mockReset();
  vi.mocked(cleanupWorktree).mockReset();
  vi.mocked(cleanupWorktree).mockImplementation(async () => ({ hasChanges: false }) as any);
  vi.mocked(restoreWorktree).mockReset();
  vi.mocked(restoreWorktree).mockImplementation(async () => undefined);
  rmSync(dir, { recursive: true, force: true });
});

/** A worktree under the test dir that exists on disk, so a resume does not restore it. */
function worktreeIn(name = "wt") {
  const path = join(dir, name);
  mkdirSync(path, { recursive: true });
  return { path, branch: "pi-agent-x", baseSha: "abc", workPath: path };
}

describe("two overlapping resumes of a released agent", () => {
  it("start one run; the second is refused", async () => {
    let gate!: () => void;
    const hold = new Promise<void>(r => { gate = r; });
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, o: any) => {
      const session = liveSession(file);
      o.onSessionCreated?.(session);
      if (o.resumeSessionFile) await hold;
      return { responseText: o.resumeSessionFile ? "second" : "first", session, aborted: false, steered: false } as any;
    });
    m = new AgentManager(undefined, 5);
    m.setSessionReleaseMs(0);
    const id = m.spawn(pi, ctx, "general-purpose", "x", { description: "A", isBackground: true });
    await m.getRecord(id)!.promise;
    await sleep(10); // released

    const [a, b] = await Promise.all([
      m.resume(id, "one", undefined, { pi, ctx, isBackground: true }),
      m.resume(id, "two", undefined, { pi, ctx, isBackground: true }),
    ]);
    const reopens = vi.mocked(runAgent).mock.calls.filter(c => (c[3] as any).resumeSessionFile !== undefined);
    expect(reopens).toHaveLength(1);
    expect(a).toBe(m.getRecord(id));
    expect(b).toBeUndefined();
    gate();
    await m.getRecord(id)!.promise;
  });

  it("removing a record that was already replaced leaves the newer one in place", () => {
    m = new AgentManager(undefined, 5);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any);
    const id = m.spawn(pi, ctx, "general-purpose", "x", { description: "A", isBackground: true });
    const current = m.getRecord(id)!;
    const stale = { ...current } as AgentRecord;
    (m as any).removeRecord(id, stale);
    expect(m.getRecord(id)).toBe(current);
  });
});

describe("a foreground worktree run stopped during startup", () => {
  it("is consumed when stopped during the repo copy, so no completion nudge follows", async () => {
    let releaseCopy!: () => void;
    const wt = worktreeIn();
    vi.mocked(createWorktree).mockImplementationOnce(() => new Promise(resolve => { releaseCopy = () => resolve(wt as any); }));
    const seen: Array<{ status: string; consumed?: boolean }> = [];
    m = new AgentManager(r => { seen.push({ status: r.status, consumed: r.resultConsumed }); }, 5);
    const parent = new AbortController();
    const p = m.spawnAndWait(pi, ctx, "general-purpose", "go", { description: "go", isolation: "worktree", signal: parent.signal });
    await sleep(0);
    parent.abort();
    releaseCopy();
    await p;
    expect(seen).toEqual([{ status: "stopped", consumed: true }]);
  });

  it("is consumed when stopped while a reopen restores its worktree", async () => {
    const wt = worktreeIn();
    vi.mocked(createWorktree).mockResolvedValueOnce(wt as any);
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, o: any) => {
      const session = liveSession(file);
      o.onSessionCreated?.(session);
      return { responseText: "first", session, aborted: false, steered: false } as any;
    });
    const seen: Array<{ status: string; consumed?: boolean }> = [];
    m = new AgentManager(r => { seen.push({ status: r.status, consumed: r.resultConsumed }); }, 5);
    m.setSessionReleaseMs(0);
    const id = m.spawn(pi, ctx, "general-purpose", "x", { description: "A", isBackground: true, isolation: "worktree" });
    await m.awaitStartup(id);
    await m.getRecord(id)!.promise;
    await sleep(10); // released: the resume reopens through the spawn path
    seen.length = 0;

    let releaseRestore!: () => void;
    vi.mocked(restoreWorktree).mockImplementationOnce(() => new Promise(r => { releaseRestore = () => r(undefined); }));
    const parent = new AbortController();
    const p = m.resume(id, "again", parent.signal, { pi, ctx });
    await sleep(5);
    parent.abort();
    releaseRestore();
    await p;
    expect(seen).toEqual([{ status: "stopped", consumed: true }]);
  });
});

describe("a stopped worktree agent with nested writers", () => {
  afterEach(() => { vi.useRealTimers(); });

  async function stopParent(stuck: boolean) {
    vi.useFakeTimers();
    const wt = worktreeIn();
    vi.mocked(createWorktree).mockResolvedValueOnce(wt);
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, prompt, options) => {
      await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve()));
      if (prompt === "writer") {
        if (stuck) return new Promise<never>(() => {});
        await sleep(10);
      }
      return { responseText: prompt, session: liveSession(undefined), aborted: false, steered: false };
    });
    m = new AgentManager();
    m.setStopGraceMs(20);
    const background = { description: "test", isBackground: true };
    const parent = m.spawn(pi, ctx, "general-purpose", "parent", { ...background, isolation: "worktree" });
    await m.awaitStartup(parent);
    const child = m.spawn(pi, ctx, "general-purpose", "child", { ...background, parentAgentId: parent });
    m.spawn(pi, ctx, "general-purpose", "writer", { ...background, parentAgentId: child });
    m.abort(parent);
    await vi.advanceTimersByTimeAsync(5);
    expect(cleanupWorktree).not.toHaveBeenCalled();
    return m.getRecord(parent)!;
  }

  it("waits for a grandchild's final write before cleanup", async () => {
    const parent = await stopParent(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(cleanupWorktree).toHaveBeenCalledOnce();
    expect(m!.isRunActive(parent.id)).toBe(false);
  });

  it("keeps the checkout and releases the parent when a grandchild ignores its stop", async () => {
    const parent = await stopParent(true);
    await vi.advanceTimersByTimeAsync(30);
    expect(m!.hasRunning()).toBe(false);
    expect(cleanupWorktree).not.toHaveBeenCalled();
    expect(parent.worktreeResult).toMatchObject({ kept: true, path: parent.worktree?.path });
    expect(parent.result).toContain("may still be writing");
    expect(parent.result).not.toContain("Changes saved to branch");
  });
});

describe("a stopped worktree run whose cleanup outlasts the stop grace", () => {
  it("is cleaned up once, with no abandonment error and one branch note (spawn)", async () => {
    vi.mocked(createWorktree).mockResolvedValueOnce(worktreeIn() as any);
    vi.mocked(cleanupWorktree).mockImplementation(async () => {
      await sleep(80);
      return { hasChanges: true, branch: "pi-agent-x" } as any;
    });
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, o: any) => {
      const session = liveSession(undefined);
      o.onSessionCreated?.(session);
      await new Promise<void>(r => o.signal.addEventListener("abort", () => r(), { once: true }));
      return { responseText: "partial", session, aborted: false, steered: false } as any;
    });
    m = new AgentManager(undefined, 5);
    m.setStopGraceMs(20);
    const id = m.spawn(pi, ctx, "general-purpose", "go", { description: "go", isBackground: true, isolation: "worktree" });
    await m.awaitStartup(id);
    await sleep(5);
    m.abort(id);
    await sleep(250);
    const r = m.getRecord(id)!;
    expect(vi.mocked(cleanupWorktree)).toHaveBeenCalledTimes(1);
    expect(r.error).toBeUndefined();
    expect(r.result?.match(/Changes saved to branch/g)).toHaveLength(1);
  });

  it("is cleaned up once when the stopped run throws (spawn)", async () => {
    vi.mocked(createWorktree).mockResolvedValueOnce(worktreeIn() as any);
    vi.mocked(cleanupWorktree).mockImplementation(async () => {
      await sleep(80);
      return { hasChanges: true, branch: "pi-agent-x" } as any;
    });
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, o: any) => {
      o.onSessionCreated?.(liveSession(undefined));
      await new Promise<void>(r => o.signal.addEventListener("abort", () => r(), { once: true }));
      throw new Error("boom");
    });
    m = new AgentManager(undefined, 5);
    m.setStopGraceMs(20);
    const id = m.spawn(pi, ctx, "general-purpose", "go", { description: "go", isBackground: true, isolation: "worktree" });
    await m.awaitStartup(id);
    await sleep(5);
    m.abort(id);
    await sleep(250);
    const r = m.getRecord(id)!;
    expect(vi.mocked(cleanupWorktree)).toHaveBeenCalledTimes(1);
    expect(r.error).not.toMatch(/abandoned/);
    expect(r.error?.match(/Changes saved to branch/g)).toHaveLength(1);
  });

  it("is not abandoned while discarding a copy it was stopped during", async () => {
    let releaseCopy!: () => void;
    const wt = worktreeIn();
    vi.mocked(createWorktree).mockImplementationOnce(() => new Promise(resolve => { releaseCopy = () => resolve(wt as any); }));
    vi.mocked(cleanupWorktree).mockImplementation(async () => {
      await sleep(80);
      return { hasChanges: false } as any;
    });
    m = new AgentManager(undefined, 5);
    m.setStopGraceMs(20);
    const id = m.spawn(pi, ctx, "general-purpose", "go", { description: "go", isBackground: true, isolation: "worktree" });
    await sleep(0);
    m.abort(id);
    releaseCopy();
    await sleep(250);
    expect(m.getRecord(id)!.error).toBeUndefined();
  });

  /** A finished worktree agent, resumed and then stopped; its resumed run's cleanup takes 80 ms against a 20 ms grace. */
  async function stopSlowResume(isBackground: boolean): Promise<AgentRecord> {
    vi.mocked(createWorktree).mockResolvedValueOnce(worktreeIn() as any);
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, o: any) => {
      const session = liveSession(file);
      o.onSessionCreated?.(session);
      return { responseText: "first", session, aborted: false, steered: false } as any;
    });
    m = new AgentManager(undefined, 5);
    const id = m.spawn(pi, ctx, "general-purpose", "go", { description: "go", isBackground: true, isolation: "worktree" });
    await m.awaitStartup(id);
    await m.getRecord(id)!.promise;
    expect(vi.mocked(cleanupWorktree)).toHaveBeenCalledTimes(1);

    vi.mocked(cleanupWorktree).mockImplementation(async () => {
      await sleep(80);
      return { hasChanges: true, branch: "pi-agent-x" } as any;
    });
    vi.mocked(resumeAgent).mockImplementation(async (_s: any, _p: any, o: any) => {
      await new Promise<void>(r => o.signal.addEventListener("abort", () => r(), { once: true }));
      return { text: "partial" } as any;
    });
    m.setStopGraceMs(20);
    const resumed = m.resume(id, "again", undefined, { pi, ctx, isBackground });
    await sleep(5);
    m.abort(id);
    await resumed;
    await sleep(250);
    return m.getRecord(id)!;
  }

  it("is cleaned up once, with no abandonment error (background resume)", async () => {
    const r = await stopSlowResume(true);
    expect(vi.mocked(cleanupWorktree)).toHaveBeenCalledTimes(2);
    expect(r.error).toBeUndefined();
    expect(r.result?.match(/Changes saved to branch/g)).toHaveLength(1);
  });

  it("is cleaned up once, with no abandonment error (foreground resume)", async () => {
    const r = await stopSlowResume(false);
    expect(vi.mocked(cleanupWorktree)).toHaveBeenCalledTimes(2);
    expect(r.error).toBeUndefined();
    expect(r.result?.match(/Changes saved to branch/g)).toHaveLength(1);
  });
});

describe("a resume that never runs", () => {
  /** A finished worktree agent whose worktree was removed at settle, so a resume must restore it. */
  async function finishedWorktreeAgent(session: ReturnType<typeof liveSession>) {
    const wt = worktreeIn();
    vi.mocked(createWorktree).mockResolvedValueOnce(wt as any);
    vi.mocked(cleanupWorktree).mockImplementation(async () => {
      rmSync(wt.path, { recursive: true, force: true });
      return { hasChanges: false } as any;
    });
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, o: any) => {
      o.onSessionCreated?.(session);
      return { responseText: "first", session, aborted: false, steered: false } as any;
    });
    m = new AgentManager(undefined, 5);
    m.setSessionReleaseMs(30);
    const id = m.spawn(pi, ctx, "general-purpose", "x", { description: "A", isBackground: true, isolation: "worktree" });
    await m.awaitStartup(id);
    await m.getRecord(id)!.promise;
    return id;
  }

  it("still releases its live session when the worktree cannot be restored", async () => {
    const session = liveSession(file);
    const id = await finishedWorktreeAgent(session);
    vi.mocked(restoreWorktree).mockImplementation(async () => "branch gone");
    await expect(m!.resume(id, "again", undefined, { pi, ctx, isBackground: true })).rejects.toThrow(/branch gone/);
    await sleep(80);
    expect(session.dispose).toHaveBeenCalled();
  });

  it("still releases its live session when it is stopped while being prepared", async () => {
    const session = liveSession(file);
    const id = await finishedWorktreeAgent(session);
    let releaseRestore!: () => void;
    vi.mocked(restoreWorktree).mockImplementation(() => new Promise(r => { releaseRestore = () => r(undefined); }));
    const p = m!.resume(id, "again", undefined, { pi, ctx, isBackground: true });
    await sleep(5);
    expect(m!.abort(id)).toBe(true);
    releaseRestore();
    await p;
    await sleep(80);
    expect(session.dispose).toHaveBeenCalled();
    expect(resumeAgent).not.toHaveBeenCalled();
  });

  it("is stopped by abortAll while its worktree is being restored", async () => {
    const session = liveSession(file);
    const id = await finishedWorktreeAgent(session);
    let releaseRestore!: () => void;
    vi.mocked(restoreWorktree).mockImplementation(() => new Promise(r => { releaseRestore = () => r(undefined); }));
    const p = m!.resume(id, "again", undefined, { pi, ctx, isBackground: true });
    await sleep(5);
    expect(m!.getRecord(id)!.status).toBe("queued");
    expect(m!.abortAll("session-end")).toBe(1);
    expect(m!.getRecord(id)!.status).toBe("stopped");
    releaseRestore();
    await p;
    await sleep(10);
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(m!.getRecord(id)!.status).toBe("stopped");
  });
});

describe("evicted agents of another session", () => {
  const ctxOf = (owner: string) => ({ ...ctx, sessionManager: { getSessionFile: () => owner }, getSystemPrompt: () => "" });

  it("are not reachable from the session that is open", async () => {
    let settle!: () => void;
    vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, o: any) => new Promise((resolve) => {
      const session = liveSession(file);
      o.onSessionCreated?.(session);
      settle = () => resolve({ responseText: "A's result", session, aborted: false, steered: false } as any);
    }) as any);
    m = new AgentManager(undefined, 5);
    m.setVisibleOwner("/a.jsonl");
    const id = m.spawn(pi, ctxOf("/a.jsonl"), "Explore", "x", { description: "A agent", isBackground: true });
    await sleep(5);
    // Session B opens; A's agent is kept running, then finishes and is evicted.
    m.setVisibleOwner("/b.jsonl");
    m.clearCompleted(true);
    settle();
    await sleep(5);
    const record = m.getRecord(id)!;
    record.completedAt = Date.now() - 11 * 60_000;
    (m as any).cleanup();
    expect(m.getRecord(id)).toBeUndefined();

    expect(m.resolveMention("explore")).toBeUndefined();
    expect(m.resolveMention(id)).toBeUndefined();
    expect(m.listTombstones()).toEqual([]);
    expect(m.findTombstone(id)).toBeUndefined();
    expect(await m.resume(id, "foreign resume")).toBeUndefined();

    // Its own session still reaches it.
    m.setVisibleOwner("/a.jsonl");
    expect(m.resolveMention("explore")?.kind).toBe("tombstone");
    expect(m.listTombstones().map(t => t.id)).toEqual([id]);
  });
});
