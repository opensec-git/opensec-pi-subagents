/**
 * session-switch-wiring.test.ts — what the extension does with running
 * background agents at `session_shutdown`, driven through the real extension
 * with a mocked runner (session-switch-e2e.test.ts drives Pi's real runtime).
 *
 * A switch (`new`, `resume`, `fork`, `reload`) parks the manager for the next
 * instance, which adopts it if it starts the target session; `quit` stops
 * everything as before. An agent's results go to the session that started it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<object>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import { runAgent } from "../src/agent-runner.js";
import { cleanupWorktree, createWorktree } from "../src/worktree.js";

vi.mock("../src/worktree.js", async (original) => ({
  ...(await original<object>()), createWorktree: vi.fn(), cleanupWorktree: vi.fn(),
  isWorktreeIsolationEnabled: () => true, pruneWorktrees: vi.fn(async () => {}),
}));

import subagentsExtension from "../src/index.js";
import { takeParkedSubagents } from "../src/session-handoff.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
const HANDOFF_KEY = Symbol.for("pi-subagents:handoff:@kushalkhemka/opensec-pi-subagents");

let hermetic: Hermetic | undefined;
let finishers: Array<() => void>;
const booted: Array<Map<string, any>> = [];

beforeEach(() => {
  hermetic = hermeticDir({ settings: { outputTranscript: false } });
  finishers = [];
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
    finishers.push(() => done("BACKGROUND-RESULT"));
    opts.signal?.addEventListener("abort", () => done(""));
  }) as any);
});

afterEach(async () => {
  for (const finish of finishers) finish();
  for (const lifecycle of booted.splice(0)) await lifecycle.get("session_shutdown")?.();
  const parked = (globalThis as any)[HANDOFF_KEY];
  if (parked) {
    takeParkedSubagents(parked.reason === "reload" ? parked.sessionFile : parked.targetSessionFile);
    await parked.stop().catch(() => {});
  }
  delete (globalThis as any)[MANAGER_KEY];
  hermetic?.restore();
  hermetic = undefined;
});

/** A persisted parent session with a conversation, as Pi writes one. */
function sessionFile(): string {
  const manager = SessionManager.create(process.cwd(), process.cwd());
  manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() } as never);
  return manager.getSessionFile() as string;
}

/** A ctx for the session in `file` (undefined: a session kept in memory). */
function sessionCtx(file: string | undefined) {
  return ctx({
    sessionManager: {
      getSessionId: () => (file ? file.slice(-20) : "memory"),
      getBranch: () => (file ? SessionManager.open(file).getBranch() : []),
      ...(file ? { getSessionFile: () => file } : {}),
    },
  });
}

async function boot(file: string | undefined) {
  const b = makePi();
  subagentsExtension(b.pi);
  booted.push(b.lifecycle);
  const c = sessionCtx(file);
  await b.lifecycle.get("session_start")?.({ type: "session_start" }, c);
  return { ...b, ctx: c };
}

/** Leave the instance the way Pi does at a switch, without running its shutdown again later. */
async function shutDown(instance: { lifecycle: Map<string, any> }, event: Record<string, unknown>) {
  booted.splice(booted.indexOf(instance.lifecycle), 1);
  await instance.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", ...event });
}

async function spawnBackground(instance: Awaited<ReturnType<typeof boot>>): Promise<string> {
  const result = await instance.tools.get("Agent").execute(
    "tc-1", { prompt: "go", description: "long job", subagent_type: "general-purpose", run_in_background: true },
    undefined, undefined, instance.ctx,
  );
  await flush();
  const id = result.details.agentId;
  if (!id) throw new Error(textOf(result));
  return id;
}

const recordsIn = (file: string) => readFileSync(file, "utf-8").trim().split("\n").map((line) => JSON.parse(line))
  .filter((e) => e.customType === "subagents:record");
const appended = (pi: any, id: string) => pi.appendEntry.mock.calls.filter(([type, data]: [string, any]) => type === "subagents:record" && data.id === id);
const registry = () => (globalThis as any)[MANAGER_KEY];

it("saves a result that is ready just as shutdown starts", async () => {
  const fileA = sessionFile();
  const a = await boot(fileA);
  const id = await spawnBackground(a);
  finishers[0]();
  await shutDown(a, { reason: "reload" });
  const back = await boot(fileA);
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(registry().getRecord(id)).toMatchObject({status:"completed", result:"BACKGROUND-RESULT"});
  expect.soft([...appended(a.pi, id), ...appended(back.pi, id), ...recordsIn(fileA)]).toHaveLength(1);
  expect(back.pi.sendMessage).toHaveBeenCalledTimes(1);
});

it("saves a completed background worktree result when shutdown waits for its cleanup", async () => {
  const fileA = sessionFile();
  const a = await boot(fileA);
  vi.mocked(createWorktree).mockResolvedValueOnce({path:process.cwd(),workPath:process.cwd(),branch:"b",baseSha:"s"});
  let release!: () => void;
  vi.mocked(cleanupWorktree).mockImplementationOnce(() => new Promise(resolve => {release = () => resolve({hasChanges:false});}));
  const result = await a.tools.get("Agent").execute("tc-1", {
    prompt:"go", description:"test", subagent_type:"general-purpose", run_in_background:true, isolation:"worktree",
  }, undefined, undefined, a.ctx);
  const id = result.details.agentId;
  expect(id).toBeTruthy();
  await flush();
  finishers[0]();
  await flush();
  expect(registry().getRecord(id)).toMatchObject({status:"completed", result:"BACKGROUND-RESULT"});
  const shutdown = shutDown(a, {reason:"quit"});
  release();
  await shutdown;
  expect(appended(a.pi,id)).toEqual([["subagents:record",expect.objectContaining({id,status:"completed",pending:true,result:"BACKGROUND-RESULT"})]]);
});

it("preserves a result settled between activations across two immediate switches", async () => {
  const fileA = sessionFile();
  const fileB = sessionFile();
  const a = await boot(fileA);
  const id = await spawnBackground(a);
  await shutDown(a, {reason:"new",targetSessionFile:fileB});
  finishers[0]();
  await flush();
  const b = await boot(fileB);
  await shutDown(b, {reason:"resume",targetSessionFile:fileA});
  const back = await boot(fileA);
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(registry().getRecord(id)).toMatchObject({status:"completed",result:"BACKGROUND-RESULT"});
  expect.soft(recordsIn(fileA)).toHaveLength(1);
  expect(back.pi.sendMessage).toHaveBeenCalledTimes(1);
});

it("delivers results completed after Pi opens the /resume target but before teardown", async () => {
  const fileA = sessionFile();
  const fileB = sessionFile();
  const a = await boot(fileA);
  const id = await spawnBackground(a);
  await shutDown(a, {reason:"new",targetSessionFile:fileB});
  const b = await boot(fileB);
  // AgentSessionRuntime.switchSession opens the target before aborting the old session.
  const target = SessionManager.open(fileA);
  finishers[0]();
  await flush();
  expect(recordsIn(fileA).at(-1)?.data).toMatchObject({id,status:"completed",pending:true});
  await shutDown(b, {reason:"resume",targetSessionFile:fileA});
  const back = makePi();
  subagentsExtension(back.pi);
  booted.push(back.lifecycle);
  back.pi.appendEntry.mockImplementation((type:string,data:unknown)=>target.appendCustomEntry(type,data));
  await back.lifecycle.get("session_start")({type:"session_start",reason:"resume"},ctx({sessionManager:target}));
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(registry().getRecord(id)).toMatchObject({status:"completed",result:"BACKGROUND-RESULT"});
  target.appendMessage({role:"user",content:"next",timestamp:Date.now()});
  expect.soft(SessionManager.open(fileA).getBranch().some(e=>e.type==="custom" && e.customType==="subagents:record")).toBe(true);
  expect(back.pi.sendMessage).toHaveBeenCalledTimes(1);
});
