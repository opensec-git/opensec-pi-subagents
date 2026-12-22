/**
 * lifecycle-races-wiring.test.ts — the extension's side of lifecycle races
 * (src/index.ts), driven through the real extension with a mocked runner and
 * mocked git: what a session switch or a quit does to results and to agents
 * of another session.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));
vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js");
  return {
    ...actual,
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
    pruneWorktrees: vi.fn(async () => {}),
    isWorktreeIsolationEnabled: vi.fn(() => true),
  };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { takeParkedSubagents } from "../src/session-handoff.js";
import { cleanupWorktree, createWorktree } from "../src/worktree.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
const HANDOFF_KEY = Symbol.for("pi-subagents:handoff:@kushalkhemka/opensec-pi-subagents");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let hermetic: Hermetic | undefined;
/** Finishes a run normally, by agent id. */
let finishers: Map<string, () => void>;
const booted: Array<Map<string, any>> = [];

beforeEach(() => {
  hermetic = hermeticDir({ settings: { outputTranscript: false } });
  finishers = new Map();
  vi.mocked(runAgent).mockReset();
  // Each run waits for the test to finish it — or for its abort.
  vi.mocked(runAgent).mockImplementation((_c: any, _t: any, _p: any, opts: any) => new Promise((resolve) => {
    const session = {
      steer: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      messages: [],
      sessionManager: { getSessionFile: () => join(process.cwd(), `child-${opts.agentId}.jsonl`) },
      model: { provider: "anthropic", id: "claude-haiku", name: "Claude Haiku" },
    } as any;
    opts.onSessionCreated?.(session);
    const done = (text: string) => resolve({ responseText: text, session, aborted: false, steered: false } as any);
    finishers.set(opts.agentId, () => done("BACKGROUND-RESULT"));
    opts.signal?.addEventListener("abort", () => done(""));
  }) as any);
});

afterEach(async () => {
  for (const finish of finishers.values()) finish();
  for (const lifecycle of booted.splice(0)) await lifecycle.get("session_shutdown")?.();
  const parked = (globalThis as any)[HANDOFF_KEY];
  if (parked) {
    takeParkedSubagents(parked.reason === "reload" ? parked.sessionFile : parked.targetSessionFile);
    await parked.stop().catch(() => {});
  }
  delete (globalThis as any)[MANAGER_KEY];
  vi.mocked(createWorktree).mockReset();
  vi.mocked(cleanupWorktree).mockReset();
  vi.mocked(cleanupWorktree).mockImplementation(async () => ({ hasChanges: false }) as any);
  hermetic?.restore();
  hermetic = undefined;
});

/** A persisted parent session with a conversation, as Pi writes one. */
function sessionFile(): string {
  const manager = SessionManager.create(process.cwd(), process.cwd());
  manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() } as never);
  return manager.getSessionFile() as string;
}

function sessionCtx(file: string, busy = false) {
  const c = ctx({
    sessionManager: {
      getSessionId: () => file.slice(-20),
      getBranch: () => SessionManager.open(file).getBranch(),
      getSessionFile: () => file,
    },
  });
  if (busy) Object.defineProperty(c, "signal", { get: () => new AbortController().signal });
  return c;
}

async function boot(c: any) {
  const b = makePi();
  subagentsExtension(b.pi);
  booted.push(b.lifecycle);
  await b.lifecycle.get("session_start")?.({ type: "session_start" }, c);
  return { ...b, ctx: c };
}

/** Run the instance's shutdown the way Pi does, once. */
async function shutDown(instance: { lifecycle: Map<string, any> }, event: Record<string, unknown>) {
  booted.splice(booted.indexOf(instance.lifecycle), 1);
  await instance.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", ...event });
}

async function spawnBackground(instance: Awaited<ReturnType<typeof boot>>, extra: Record<string, unknown> = {}): Promise<string> {
  const result = await instance.tools.get("Agent").execute(
    "tc-1", { prompt: "go", description: "long job", subagent_type: "general-purpose", run_in_background: true, ...extra },
    undefined, undefined, instance.ctx,
  );
  await flush();
  const id = /Agent ID: (\S+)/.exec(textOf(result))?.[1];
  if (!id) throw new Error(textOf(result));
  return id;
}

const appended = (pi: any, id: string) => pi.appendEntry.mock.calls.filter(([type, data]: [string, any]) => type === "subagents:record" && data.id === id);

describe("a completion held for the parent when the user quits", () => {
  it("stays pending for the next start while a worktree agent is still being cleaned up", async () => {
    const wtPath = mkdtempSync(join(tmpdir(), "lifecycle-races-wt-"));
    mkdirSync(wtPath, { recursive: true });
    try {
      const file = sessionFile();
      const b = await boot(sessionCtx(file, true));
      const done = await spawnBackground(b);
      vi.mocked(createWorktree).mockResolvedValueOnce({ path: wtPath, branch: "pi-agent-x", baseSha: "abc", workPath: wtPath } as any);
      vi.mocked(cleanupWorktree).mockImplementation(async () => {
        await sleep(400);
        return { hasChanges: false } as any;
      });
      await spawnBackground(b, { isolation: "worktree", description: "isolated job" });

      finishers.get(done)!();
      await flush();
      // The parent's turn is aborted by the quit: its `agent_end` arms the send.
      b.lifecycle.get("agent_end")?.({ type: "agent_end" }, b.ctx);
      await shutDown(b, { reason: "quit" });

      expect(b.pi.sendMessage).not.toHaveBeenCalled();
      expect(appended(b.pi, done).map(([, data]: [string, any]) => data.pending)).toContain(true);
    } finally {
      rmSync(wtPath, { recursive: true, force: true });
    }
  });
});

describe("an agent of another session, after its record is evicted", () => {
  it("is not found by get_subagent_result, Agent({ resume }) or list_subagents", async () => {
    const fileA = sessionFile();
    const fileB = sessionFile();
    const a = await boot(sessionCtx(fileA));
    const id = await spawnBackground(a);
    await shutDown(a, { reason: "new", targetSessionFile: fileB });
    const manager = (globalThis as any)[HANDOFF_KEY].manager;
    const b = await boot(sessionCtx(fileB));

    finishers.get(id)!();
    await flush();
    const record = manager.getRecord(id);
    expect(record.status).toBe("completed");
    record.completedAt = Date.now() - 11 * 60_000;
    manager.cleanup();
    expect(manager.getRecord(id)).toBeUndefined();
    expect(manager.findTombstone(id)).toBeUndefined();

    const result = textOf(await b.tools.get("get_subagent_result").execute("tc-2", { agent_id: id }, undefined, undefined, b.ctx));
    expect(result).not.toContain("released from memory");
    expect(result).toMatch(/not found/i);

    const resumed = textOf(await b.tools.get("Agent").execute(
      "tc-3", { resume: id, prompt: "again", description: "again", subagent_type: "general-purpose", run_in_background: true },
      undefined, undefined, b.ctx,
    ));
    expect(resumed).toContain(`Agent not found: "${id}"`);

    const listed = textOf(await b.tools.get("list_subagents").execute("tc-4", {}, undefined, undefined, b.ctx));
    expect(listed).not.toContain(id);
  });

  it("restored from the entries a fork carried over, belongs to the fork", async () => {
    const fork = sessionFile();
    const resume = {
      id: "forked-agent-1", type: "general-purpose", description: "before the fork",
      sessionFile: join(process.cwd(), "child-forked.jsonl"), completedAt: Date.now(), status: "completed",
      handle: "general-purpose", ownerSession: "/the-session-it-was-forked-from.jsonl",
    };
    const branch = [
      ...SessionManager.open(fork).getBranch(),
      { type: "custom", customType: "subagents:record", data: { id: resume.id, type: resume.type, description: resume.description, status: "completed", resume } },
    ];
    const c = sessionCtx(fork);
    c.sessionManager.getBranch = () => branch;
    const b = await boot(c);
    const listed = textOf(await b.tools.get("list_subagents").execute("tc-5", {}, undefined, undefined, b.ctx));
    expect(listed).toContain(resume.id);
  });
});
