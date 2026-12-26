/**
 * stop-tools.test.ts — the model's stop and steer controls: `workflow_stop`,
 * `stop_subagent`, and `steer_subagent` with a `workflow_id`.
 *
 * Each goes through the code a person's key goes through (`stopWorkflowTask` /
 * `skipWorkflowAgent` for the inspector's `x` / `s`, `manager.abort` for the
 * panel's stop, `steerAgent` for a steer), so what is pinned here is the
 * wiring around that: the run or agent really stops, the run's notification
 * still goes out, and nothing outside the calling session's own work can be
 * stopped or steered.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), steerAgent: vi.fn() };
});

import { runAgent, steerAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

/** Enough of a pi session for the manager to keep. */
const fakeSession = () => ({
  steer: vi.fn().mockResolvedValue(undefined),
  dispose: vi.fn(),
  subscribe: vi.fn(() => vi.fn()),
  messages: [],
  getActiveToolNames: vi.fn(() => []),
  getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 } }),
});

/** A child that runs until it is aborted, like a model mid-turn. */
function holdUntilAborted() {
  vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, opts: any) => {
    const session = fakeSession();
    opts.onSessionCreated?.(session as any);
    await new Promise<void>(resolve => {
      if (opts.signal?.aborted) resolve();
      opts.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return { responseText: "partial", session: session as any, aborted: true, steered: false };
  });
}

const call = (tools: Map<string, any>, name: string, params: Record<string, unknown>, context = ctx()) =>
  tools.get(name).execute(`tc-${name}`, params, undefined, undefined, context);

describe("workflow_stop", () => {
  let hermetic: Hermetic;
  beforeEach(() => {
    hermetic = hermeticDir({ settings: { workflowsEnabled: true } });
    holdUntilAborted();
  });
  afterEach(() => {
    vi.mocked(runAgent).mockReset();
    hermetic.restore();
  });

  const TWO_AGENTS =
    'export const meta = { name: "pair", description: "d" };\n' +
    'const [a, b] = await parallel([() => agent("count to ten", { label: "alpha" }), () => agent("count to ten", { label: "beta" })]);\n' +
    "return { a, b };\n";

  /** Boot, start the two-agent run and wait until both children are running. */
  async function startRun() {
    const booted = makePi();
    subagentsExtension(booted.pi);
    const context = ctx({ cwd: hermetic.dir });
    const started = await call(booted.tools, "SubagentWorkflow", { script: TWO_AGENTS }, context);
    const runId = /Task ID: (wf_[0-9a-f]+)/.exec(textOf(started))![1];
    await vi.waitFor(() => expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2));
    return { ...booted, context, runId, started: textOf(started) };
  }

  it("is registered with SubagentWorkflow, and its start result names it", async () => {
    const { tools, started, runId } = await startRun();
    expect(tools.has("workflow_stop")).toBe(true);
    expect(started).toContain(`workflow_stop({task_id: "${runId}"})`);
    expect(started).toMatch(/not bg_stop/);
    expect(started).toContain("Do NOT poll, sleep, or rerun the workflow to wait.");
    expect(started).toContain("Continue other work or end your turn.");
    expect(started).not.toContain("call SubagentWorkflow again");
    const wrongTool = await call(tools, "get_subagent_result", { agent_id: runId });
    expect(wrongTool.isError).toBe(true);
    expect(textOf(wrongTool)).toContain("workflow. Its result arrives by notification");
    expect(tools.get("SubagentWorkflow").promptGuidelines.join("\n")).toMatch(/workflow_stop/);
    await call(tools, "workflow_stop", { task_id: runId });
  });

  it("distinguishes active and pending workflows on an empty agent list without consuming the result", async () => {
    const { tools, lifecycle, runId, pi } = await startRun();
    const list = async () => textOf(await call(tools, "list_subagents", {}));
    expect(await list()).toBe(`Workflow ${runId} | running | pair`);
    await call(tools, "workflow_stop", { task_id: runId });
    expect(await list()).toBe(`Workflow ${runId} | notice pending | pair`);
    lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" } });
    expect(pi.sendMessage).toHaveBeenCalledOnce();
    expect(await list()).toBe("No agents in this session.");
  });

  it("keeps a workflow actionable alongside ordinary agents and respects list filters", async () => {
    const { tools, runId, context } = await startRun();
    const started = await call(tools, "Agent", {
      prompt: "read", description: "side task", subagent_type: "Explore", run_in_background: true,
    }, context);
    const id = /Agent ID: (\S+)/.exec(textOf(started))![1];
    const list = async (status: string) => textOf(await call(tools, "list_subagents", { status }, context));
    const all = await list("all");
    expect(all).toContain(id);
    expect(all).toContain(`Workflow ${runId} | running | pair`);
    expect(all).not.toMatch(/alpha|beta/);
    expect(await list("running")).toContain(runId);
    expect(await list("undelivered")).not.toContain(runId);
    await call(tools, "workflow_stop", { task_id: runId }, context);
    expect(await list("undelivered")).toContain(`Workflow ${runId} | notice pending`);
    expect(await list("running")).not.toContain(runId);
    await call(tools, "stop_subagent", { agent_id: id }, context);
  });

  it("flags rejected workflow calls as errors before starting a run", async () => {
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    for (const [params, reason] of [
      [{ script: "return 1" }, /export const meta/],
      [{ scriptPath: "missing.js" }, /script/i],
      [{ resumeFromRunId: "wf_000000000000" }, /wf_000000000000/],
    ] as const) {
      const result = await call(tools, "SubagentWorkflow", params, ctx({ cwd: hermetic.dir }));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(reason);
    }
    expect(pi.appendEntry).not.toHaveBeenCalledWith("subagents:workflow-run", expect.anything());
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("is not registered when workflows are off", () => {
    hermetic.restore();
    hermetic = hermeticDir({ settings: { workflowsEnabled: false } });
    const booted = makePi();
    subagentsExtension(booted.pi);
    expect(booted.tools.has("workflow_stop")).toBe(false);
  });

  it("records an interruption if the session closes before either child finishes", async () => {
    const { pi, lifecycle, runId } = await startRun();
    await lifecycle.get("session_shutdown")({ reason: "quit" });
    await new Promise(resolve => setImmediate(resolve));
    const states = pi.appendEntry.mock.calls.filter(([key]) => key === "subagents:workflow-run").map(([, data]) => data);
    expect(states).toEqual([expect.objectContaining({ id: runId, status: "running", owner: "s1" })]);
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("stops the whole run, which settles as killed and still notifies", async () => {
    const { tools, runId, pi } = await startRun();
    const stopped = await call(tools, "workflow_stop", { task_id: runId });
    expect(textOf(stopped)).toMatch(new RegExp(`^Stopped workflow "${runId}"`));
    expect(textOf(stopped)).toContain(`resumeFromRunId: "${runId}"`);
    const states = pi.appendEntry.mock.calls.filter(([key]) => key === "subagents:workflow-run").map(([, data]) => data.status);
    expect(states).toEqual(["running", "stopped", "finished"]);

    // Settled: a second stop finds nothing to stop.
    const again = await call(tools, "workflow_stop", { task_id: runId });
    expect(textOf(again)).toMatch(/is not running \(status: killed\)/);

    // The run's own notification goes out as for any other run.
    await vi.waitFor(() => {
      const sent = JSON.stringify([...pi.sendMessage.mock.calls]);
      expect(sent).toContain(runId);
      expect(sent).toContain("Stopped");
    });
  });

  it("announces the stop the way the inspector's x does", async () => {
    const { tools, runId } = await startRun();
    const notify = vi.fn();
    await call(tools, "workflow_stop", { task_id: runId }, ctx({ cwd: hermetic.dir, hasUI: true, ui: { notify, setStatus: vi.fn(), setWidget: vi.fn() } }));
    expect(notify).toHaveBeenCalledWith('Stopped workflow "pair".', "info");
  });

  it("stops one agent by label; its call returns null and the run goes on", async () => {
    const { tools, runId } = await startRun();
    const one = await call(tools, "workflow_stop", { task_id: runId, agent: "alpha" });
    expect(textOf(one)).toBe(`Stopped agent #1 "alpha" of workflow "${runId}". Its agent() call returns null and the run goes on.`);

    // The other agent is untouched, so the run is still live.
    await vi.waitFor(async () => {
      const list = await call(tools, "workflow_stop", { task_id: runId, agent: "nope" });
      expect(textOf(list)).toMatch(/Running: #2 "beta"\.$/);
    });

    await call(tools, "workflow_stop", { task_id: runId, agent: "#2" });
    // Both skipped: the script returns and the run completes on its own.
    await vi.waitFor(async () => {
      // With `agent`, so a poll that lands while the run is still live stops nothing.
      const after = await call(tools, "workflow_stop", { task_id: runId, agent: "alpha" });
      expect(textOf(after)).toMatch(/is not running \(status: completed\)/);
    });
  });

  it("refuses an unknown run and says which are running", async () => {
    const { tools, runId } = await startRun();
    const r = await call(tools, "workflow_stop", { task_id: "wf_000000000000" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('No workflow run "wf_000000000000" in this session');
    expect(textOf(r)).toContain(`Running: ${runId}.`);
    await call(tools, "workflow_stop", { task_id: runId });
  });

  it("refuses a run another session started, and leaves it running", async () => {
    const { tools, runId } = await startRun();
    const other = ctx({ cwd: hermetic.dir, sessionManager: { getSessionId: vi.fn(() => "s2"), getBranch: vi.fn(() => []) } });
    const r = await call(tools, "workflow_stop", { task_id: runId }, other);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/belongs to another session/);
    const steer = await call(tools, "steer_subagent", { workflow_id: runId, agent_id: "alpha", message: "hi" }, other);
    expect(steer.isError).toBe(true);
    expect(textOf(steer)).toMatch(/belongs to another session/);
    // Still live for its owner.
    const own = await call(tools, "workflow_stop", { task_id: runId });
    expect(textOf(own)).toMatch(/^Stopped workflow/);
  });

  it("refuses a label shared by several running agents", async () => {
    const booted = makePi();
    subagentsExtension(booted.pi);
    const context = ctx({ cwd: hermetic.dir });
    const started = await call(booted.tools, "SubagentWorkflow", {
      script:
        'export const meta = { name: "same", description: "d" };\n' +
        'return await parallel([() => agent("x", { label: "twin" }), () => agent("y", { label: "twin" })]);\n',
    }, context);
    const runId = /Task ID: (wf_[0-9a-f]+)/.exec(textOf(started))![1];
    await vi.waitFor(() => expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2));
    const r = await call(booted.tools, "workflow_stop", { task_id: runId, agent: "twin" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('2 running agents of workflow');
    expect(textOf(r)).toContain('"#1" or "#2"');
    await call(booted.tools, "workflow_stop", { task_id: runId });
  });

  it("steers one agent of the run with steer_subagent and workflow_id, off the event bus", async () => {
    const { tools, runId, pi } = await startRun();
    vi.mocked(steerAgent).mockReset();
    const r = await call(tools, "steer_subagent", { workflow_id: runId, agent_id: "beta", message: "stop at five" });
    expect(textOf(r)).toMatch(/^Steering message sent to agent /);
    expect(vi.mocked(steerAgent)).toHaveBeenCalledWith(expect.anything(), "stop at five");
    // A workflow's agents emit no lifecycle events.
    expect(pi.events.emit.mock.calls.some((c: unknown[]) => c[0] === "subagents:steered")).toBe(false);
    await call(tools, "workflow_stop", { task_id: runId });
  });

  it("stop_subagent refuses a workflow's agent and names the workflow_stop call", async () => {
    const { tools, runId } = await startRun();
    // The child's record id, from the run's own description of it.
    const steer = await call(tools, "steer_subagent", { workflow_id: runId, agent_id: "alpha", message: "m" });
    const childId = /sent to agent (\S+)\./.exec(textOf(steer))![1];
    const r = await call(tools, "stop_subagent", { agent_id: childId });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(`workflow_stop({task_id: "${runId}", agent: "${childId}"})`);
    // ...and that call works, by agent id.
    const stop = await call(tools, "workflow_stop", { task_id: runId, agent: childId });
    expect(textOf(stop)).toMatch(/^Stopped agent #1 "alpha"/);
    await call(tools, "workflow_stop", { task_id: runId });
  });

  it("is withdrawn with SubagentWorkflow when another extension owns workflows", async () => {
    hermetic.restore();
    hermetic = hermeticDir({ settings: {} });
    const booted = makePi();
    subagentsExtension(booted.pi);
    expect(booted.pi.getActiveTools()).toContain("workflow_stop");
    booted.pi.getAllTools.mockReturnValue([
      { name: "Workflow", description: "another", sourceInfo: { source: "other-ext", path: "/x/other-ext.ts" } },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await booted.lifecycle.get("session_start")?.({}, ctx());
    warn.mockRestore();
    expect(booted.pi.getActiveTools()).not.toContain("SubagentWorkflow");
    expect(booted.pi.getActiveTools()).not.toContain("workflow_stop");
    expect(booted.pi.getActiveTools()).toContain("stop_subagent");
  });
});

describe("stop_subagent", () => {
  let hermetic: Hermetic;
  beforeEach(() => {
    hermetic = hermeticDir();
    holdUntilAborted();
  });
  afterEach(() => {
    vi.mocked(runAgent).mockReset();
    hermetic.restore();
  });

  async function spawn() {
    const booted = makePi();
    subagentsExtension(booted.pi);
    const r = await call(booted.tools, "Agent", {
      prompt: "go",
      description: "stoppable agent",
      subagent_type: "general-purpose",
      run_in_background: true,
    });
    const id = /Agent ID: (\S+)/.exec(textOf(r))![1];
    await flush();
    return { ...booted, id };
  }

  it("stops a running agent the way the panel does", async () => {
    const { tools, id } = await spawn();
    const notify = vi.fn();
    const r = await call(tools, "stop_subagent", { agent_id: id }, ctx({ hasUI: true, ui: { notify, setStatus: vi.fn(), setWidget: vi.fn() } }));
    expect(textOf(r)).toContain(`Stopped agent ${id} ("stoppable agent")`);
    expect(textOf(r)).toContain("Agent({resume, prompt})");
    expect(notify).toHaveBeenCalledWith('Stopped "stoppable agent".', "info");

    const again = await call(tools, "stop_subagent", { agent_id: id });
    expect(textOf(again)).toMatch(/is not running \(status: stopped\)/);
  });

  it("points failed lookups to the session list", async () => {
    const { pi, tools } = makePi();
    subagentsExtension(pi);
    for (const tool of ["stop_subagent", "steer_subagent", "get_subagent_result", "Agent"]) {
      const args = tool === "Agent" ? { resume: "nope", prompt: "go" } : { agent_id: "nope", message: "go" };
      const result = await call(tools, tool, args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/Agent not found: "nope".*list_subagents/);
    }
  });

  it("does not reach another session's agent", async () => {
    const { tools, id, lifecycle } = await spawn();
    // Switch sessions: the agent keeps running, parked for its own session.
    await lifecycle.get("session_shutdown")?.({ reason: "new" }, ctx());
    const other = ctx({ sessionManager: { getSessionId: vi.fn(() => "s2"), getBranch: vi.fn(() => []), getSessionFile: vi.fn(() => "/tmp/s2.jsonl") } });
    await lifecycle.get("session_start")?.({}, other);
    const r = await call(tools, "stop_subagent", { agent_id: id }, other);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Agent not found/);
  });
});
