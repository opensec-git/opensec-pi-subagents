import { afterEach, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension, { pendingResultsFromEntries } from "../src/index.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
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

const agentIdOf = (result: { content: { text: string }[] }): string => /Agent ID: (\S+)/.exec(result.content[0].text)![1];

const turnEnd = (b: BootedPi, stopReason = "toolUse") =>
  b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason } });

const sentContents = (b: BootedPi): string[] => b.pi.sendMessage.mock.calls.map(([message]) => message.content);
const saved = (b: BootedPi) =>
  b.pi.appendEntry.mock.calls.map(([customType, data]) => ({ type: "custom", customType, data }));
const read = (b: Awaited<ReturnType<typeof boot>>, agent_id: string) =>
  b.tools.get("get_subagent_result").execute("read", { agent_id }, undefined, undefined, b.parentCtx);

it("delivers every grouped completion after a long parent tool batch", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    b = await boot({ defaultJoinMode: "group" });
  await spawn(b, b.parentCtx, "alpha");
  await spawn(b, b.parentCtx, "beta");
  runs.settle("alpha");
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  runs.settle("beta");
  await vi.advanceTimersByTimeAsync(0);
  expect(pendingResultsFromEntries(saved(b)).map((r) => r.result)).toEqual(["alpha done", "beta done"]);
  await turnEnd(b);
  await vi.advanceTimersByTimeAsync(30_001);
  await turnEnd(b);
  expect(sentContents(b).join(" ")).toContain("beta done");
  expect(sentContents(b).join(" ")).toContain("alpha done");
});

it("acknowledges an explicit read after a steer was queued then cleared", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    b = await boot();
  const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
  runs.settle("alpha");
  await vi.advanceTimersByTimeAsync(1);
  await turnEnd(b); // host accepted steer but never saved it
  expect(sentContents(b)[0]).toContain("alpha done");
  expect(pendingResultsFromEntries(saved(b))).toHaveLength(1);
  expect((await read(b, id)).content[0].text).toContain("alpha done");
  expect(pendingResultsFromEntries(saved(b)).map((r) => r.result)).toEqual([]);
});

it("recovers the first report if its pre-resume steer is dropped before Pi saves it", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    b = await boot();
  const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
  runs.settle("alpha");
  await vi.advanceTimersByTimeAsync(50);
  const inline = spawn(b, b.parentCtx, "again", { resume: id, run_in_background: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(sentContents(b)[0]).toContain("alpha done");
  expect(pendingResultsFromEntries(saved(b)).map((r) => r.result)).toEqual(["alpha done"]);
  runs.settle("again");
  expect((await inline).content[0].text).toContain("again done");
  expect(pendingResultsFromEntries(saved(b)).map((r) => r.result)).toEqual(["alpha done"]);
});

it("group registration should not count an unsettled stop as a completed agent", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    b = await boot({ defaultJoinMode: "group" });
  const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
  await spawn(b, b.parentCtx, "beta");
  runs.settle("beta");
  await vi.advanceTimersByTimeAsync(1);
  await b.tools.get("stop_subagent").execute("stop", { agent_id: id }, undefined, undefined, b.parentCtx);
  expect((await read(b, id)).content[0].text).toContain("still winding down");
  await turnEnd(b);
  const premature = sentContents(b);
  runs.settle("alpha");
  await vi.advanceTimersByTimeAsync(10);
  await turnEnd(b);
  expect(sentContents(b).join(" ")).toContain("alpha done");
  expect(sentContents(b).join(" ")).toContain("beta done");
  expect.soft(sentContents(b).length).toEqual(1);
  expect(premature).toEqual([]);
});

it("forwards the old completion if it arrives during the managers wait for a stopped run", async () => {
  vi.useFakeTimers();
  const runs = controllableRuns(),
    b = await boot();
  let finish!: () => void;
  vi.mocked(runAgent).mockImplementationOnce(async (_c, _t, _prompt, options) => {
    const session = { dispose: vi.fn(), messages: [] };
    await Promise.resolve();
    options?.onSessionCreated?.(session as never);
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { responseText: "alpha partial", session, aborted: true, steered: false } as AgentRunnerModule.RunResult;
  });
  const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
  await turnEnd(b);
  await b.tools.get("stop_subagent").execute("stop", { agent_id: id }, undefined, undefined, b.parentCtx);
  await turnEnd(b);
  const resume = spawn(b, b.parentCtx, "again", { resume: id });
  await vi.advanceTimersByTimeAsync(1);
  finish();
  await resume;
  runs.settle("again");
  await vi.advanceTimersByTimeAsync(1);
  await turnEnd(b);
  expect(
    saved(b)
      .filter((e) => e.customType === "subagents:record")
      .map((e) => e.data.result),
  ).toEqual(["alpha partial", "again done"]);
  expect(sentContents(b).join(" ")).toContain("again done");
  expect(sentContents(b).join(" ")).toContain("alpha partial");
});
