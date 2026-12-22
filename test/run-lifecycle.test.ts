import { afterEach, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import type * as AgentRunnerModule from "../src/agent-runner.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension, { pendingResultsFromEntries } from "../src/index.js";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import { runWorkflow, type WorkflowControl } from "../src/workflow/runtime.js";
import type * as WorktreeModule from "../src/worktree.js";
import { createWorktree } from "../src/worktree.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual<typeof WorktreeModule>("../src/worktree.js");
  return {
    ...actual,
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
    isWorktreeIsolationEnabled: vi.fn(() => true),
  };
});

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let booted: BootedPi | undefined;
let hermetic: Hermetic | undefined;

afterEach(async () => {
  await booted?.lifecycle.get("session_shutdown")?.();
  Reflect.deleteProperty(globalThis, MANAGER_KEY);
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(createWorktree).mockReset();
  vi.useRealTimers();
});

/** Boot the extension with a parent whose run state the test controls. */
async function boot(settings: Record<string, unknown> = {}) {
  hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, ...settings } });
  booted = makePi();
  subagentsExtension(booted.pi);
  const parent = { running: true };
  const signal = new AbortController().signal;
  const parentCtx = ctx();
  Object.defineProperty(parentCtx, "signal", { get: () => (parent.running ? signal : undefined) });
  await booted.lifecycle.get("session_start")({ type: "session_start" }, parentCtx);
  return { ...booted, parent, parentCtx };
}

/** Runs that settle only when `settle(description)` is called. */
function controllableRuns() {
  const finishers = new Map<string, () => void>();
  vi.mocked(runAgent).mockImplementation(
    (_c, _t, prompt) =>
      new Promise<AgentRunnerModule.RunResult>((resolve) => {
        finishers.set(prompt, () =>
          resolve({
            responseText: `${prompt} done`,
            session: { dispose: vi.fn(), messages: [] },
            aborted: false,
            steered: false,
          } as AgentRunnerModule.RunResult),
        );
      }),
  );
  vi.mocked(resumeAgent).mockImplementation(
    (_s, prompt) =>
      new Promise((resolve) => {
        finishers.set(prompt, () => resolve({ text: `${prompt} done` }));
      }),
  );
  return { settle: (prompt: string) => finishers.get(prompt)!() };
}

const spawn = (b: BootedPi, parentCtx: ReturnType<typeof ctx>, prompt: string, extra: Record<string, unknown> = {}) =>
  b.tools
    .get("Agent")
    .execute(
      `call-${prompt}`,
      { prompt, description: prompt, subagent_type: "general-purpose", run_in_background: true, ...extra },
      undefined,
      undefined,
      parentCtx,
    );

const agentIdOf = (result: { content: { text: string }[] }): string =>
  /Agent ID: (\S+)/.exec(result.content[0].text)![1];

const turnEnd = (b: BootedPi, stopReason = "toolUse") =>
  b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason } });

const sentContents = (b: BootedPi): string[] => b.pi.sendMessage.mock.calls.map(([message]) => message.content);

it("preserves a group-held result on shutdown", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    b = await boot({ defaultJoinMode: "group" });
  const a = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
  await spawn(b, b.parentCtx, "beta");
  turnEnd(b);
  runs.settle("alpha");
  await vi.advanceTimersByTimeAsync(0);
  await b.lifecycle.get("session_shutdown")({ reason: "quit" });
  booted = undefined;
  const entries = b.pi.appendEntry.mock.calls.map(([customType, data]) => ({
    type: "custom",
    customType,
    data,
  }));
  expect(sentContents(b)).toHaveLength(0);
  expect(
    entries.some((e) => e.customType === "subagents:record" && e.data.shortId === a && e.data.result === "alpha done"),
  ).toBe(true);
  expect(pendingResultsFromEntries(entries).map((r) => r.shortId)).toContain(a);
});
it("retains the first answer when a group member resumes", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    b = await boot({ defaultJoinMode: "group" });
  const a = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
  await spawn(b, b.parentCtx, "beta");
  turnEnd(b);
  runs.settle("alpha");
  await vi.advanceTimersByTimeAsync(0);
  await spawn(b, b.parentCtx, "again", { resume: a });
  runs.settle("beta");
  await vi.advanceTimersByTimeAsync(0);
  turnEnd(b);
  const messages = sentContents(b).join(" ");
  expect(messages.match(/alpha done/g)).toHaveLength(1);
  expect(messages).toContain("<tool-use-id>call-alpha</tool-use-id>");
  expect(messages).not.toContain("<tool-use-id>call-again</tool-use-id>");
});
it("starts live foreground resume transcript", async () => {
  const runs = controllableRuns(),
    m = new AgentManager();
  const p = m.spawnAndWait(makePi().pi, ctx(), "general-purpose", "a", { description: "alpha" });
  runs.settle("a");
  const { id } = await p;
  const onStarted = vi.fn();
  vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "new" });
  const result = await m.resume(id, "b", undefined, { onStarted });
  await m.dispose();
  expect(result?.result).toBe("new");
  expect(onStarted).toHaveBeenCalledOnce();
});
it("keeps evicted records scoped to the owner session", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    m = new AgentManager();
  m.setVisibleOwner("A");
  const c = ctx({ sessionManager: { getSessionFile: () => "A" } });
  const id = m.spawn(makePi().pi, c, "general-purpose", "a", { description: "alpha", isBackground: true });
  await m.awaitStartup(id);
  const record = m.getRecord(id)!;
  runs.settle("a");
  await record.promise;
  record.sessionFile = "childA.jsonl";
  m.spawn(makePi().pi, c, "general-purpose", "active", { description: "active", isBackground: true });
  m.setVisibleOwner(null);
  m.setVisibleOwner("B");
  m.clearCompleted(true);
  expect(m.resolveMention(id)).toBeUndefined();
  expect(m.listTombstones()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  const found = m.resolveMention(id);
  expect(m.findTombstone(id)).toBeUndefined();
  expect(m.listTombstones()).toHaveLength(0);
  expect(await m.resume(id, "follow up")).toBeUndefined();
  m.setVisibleOwner("A");
  expect(m.findTombstone(id)?.ownerSession).toBe("A");
  expect(m.resolveMention(id)?.kind).toBe("tombstone");
  runs.settle("active");
  await m.waitForAll();
  await m.dispose();
  expect(found).toBeUndefined();
});
it("orders resumed records by newest start", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    m = new AgentManager();
  const spawnOne = async (name: string) => {
    const p = m.spawnAndWait(makePi().pi, ctx(), "general-purpose", name, { description: name });
    runs.settle(name);
    return (await p).id;
  };
  const a = await spawnOne("a");
  await vi.advanceTimersByTimeAsync(5);
  await spawnOne("b");
  expect(m.listAgents()[0].description).toBe("b");
  await vi.advanceTimersByTimeAsync(5);
  vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "new" });
  await m.resume(a, "again");
  const list = m.listAgents();
  await m.dispose();
  expect(list[0].description).toBe("a");
});

it("records an immediate failed scheduled worktree launch as an error", async () => {
  hermetic = hermeticDir();
  const m = new AgentManager();
  const s = new SubagentScheduler();
  const store = new ScheduleStore(hermetic.dir + "/jobs.json");
  s.start(makePi().pi, ctx(), m, store);
  const job = s.addJob({
    schedule: "1m",
    name: "s",
    prompt: "run",
    description: "d",
    subagent_type: "general-purpose",
    isolation: "worktree",
  });
  vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
  await (s as unknown as { fireJob(id: string): Promise<void> }).fireJob(job.id);
  await new Promise((resolve) => setImmediate(resolve));
  s.stop();
  await m.dispose();
  expect(createWorktree).toHaveBeenCalledOnce();
  expect(runAgent).not.toHaveBeenCalled();
  expect(store.get(job.id)?.lastStatus).toBe("error");
});
const header = 'export const meta = { name: "probe", description: "a test workflow" };\n';
it("counts retry spend", async () => {
  let control: WorkflowControl;
  let calls = 0;
  const result = await runWorkflow({
    script: header + "await agent('first');return budget.spent();",
    onControl: (c) => (control = c),
    host: {
      abortAgent() {},
      async spawnAgent() {
        if (++calls === 1) {
          control.retry(0);
          return { ok: false, skipped: true, outputTokens: 70 };
        }
        return { ok: true, text: "done", outputTokens: 30 };
      },
    },
  });
  expect(calls).toBe(2);
  expect(result.status).toBe("completed");
  expect(result.value).toBe(100);
});
it("returns the new answer after resuming a schema workflow child", async () => {
  hermetic = hermeticDir();
  const m = new AgentManager();
  vi.mocked(runAgent).mockResolvedValueOnce({
    responseText: "initial",
    structuredJson: '{"answer":"old"}',
    session: { messages: [], dispose: vi.fn() },
  } as AgentRunnerModule.RunResult);
  vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "updated" });
  const host = createWorkflowHost({ pi: makePi().pi, ctx: ctx(), manager: m, workflowId: "wf" });
  const result = await runWorkflow({
    script:
      header +
      "await agent('first',{label:'a',schema:{type:'object',properties:{answer:{type:'string'}},required:['answer']}});return await agent('second',{resume:'a'});",
    host,
  });
  await m.dispose();
  expect(resumeAgent).toHaveBeenCalledOnce();
  expect(result.status).toBe("completed");
  expect(result.value).toBe("updated");
});
