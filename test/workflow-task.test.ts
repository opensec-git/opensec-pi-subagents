/**
 * workflow-task.test.ts — the record one run lives in.
 *
 * Most of `task.ts` is covered through the tool and command suites, which drive
 * it the way the extension does. The pause bookkeeping is not: it is a small
 * state machine that spans the record and the run's control surface, and the
 * two ways it can go wrong — flipping the record without telling the runtime,
 * or letting a held run keep counting elapsed time — are both invisible from
 * the outside. So it gets driven directly, against a control stub.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { appendJournal } from "../src/workflow/journal.js";
import type { WorkflowControl } from "../src/workflow/runtime.js";
import {
  completeWorkflowTask,
  createWorkflowTask,
  failWorkflowTask,
  formatWorkflowNotification,
  pauseWorkflowTask,
  resolveResumeTarget,
  resumeWorkflowTask,
  type WorkflowTask,
} from "../src/workflow/task.js";

function stubControl(): WorkflowControl & { pause: ReturnType<typeof vi.fn> } {
  return {
    pause: vi.fn(),
    resume: vi.fn(),
    isPaused: vi.fn(() => false),
    skip: vi.fn(() => true),
    retry: vi.fn(() => true),
  } as unknown as WorkflowControl & { pause: ReturnType<typeof vi.fn> };
}

function runningTask(): { task: WorkflowTask; control: ReturnType<typeof stubControl> } {
  const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
  const control = stubControl();
  task.control = control;
  return { task, control };
}

describe("pausing a run", () => {
  it("tells the run to hold, not just the record", () => {
    // Flipping the status alone would show a paused run in every surface while
    // it kept starting agents.
    const { task, control } = runningTask();

    expect(pauseWorkflowTask(task, 5_000)).toBe(true);
    expect(control.pause).toHaveBeenCalledTimes(1);
    expect(task.status).toBe("paused");
    expect(task.pausedAt).toBe(5_000);
  });

  it("banks the held time on resume, so elapsed does not count it", () => {
    const { task, control } = runningTask();
    pauseWorkflowTask(task, 5_000);

    expect(resumeWorkflowTask(task, 9_000)).toBe(true);
    expect(control.resume).toHaveBeenCalledTimes(1);
    expect(task.status).toBe("running");
    expect(task.totalPausedMs).toBe(4_000);
    expect(task.pausedAt).toBeUndefined();
  });

  it("accumulates across several pauses", () => {
    const { task } = runningTask();
    pauseWorkflowTask(task, 2_000);
    resumeWorkflowTask(task, 3_000);
    pauseWorkflowTask(task, 4_000);
    resumeWorkflowTask(task, 10_000);

    expect(task.totalPausedMs).toBe(7_000);
  });

  it("refuses when there is no run behind the record", () => {
    // A task whose run has settled keeps its progress but loses its control;
    // pausing it would be a status the runtime never agreed to.
    const task = createWorkflowTask({ id: "wf_abc123", script: "" });
    expect(pauseWorkflowTask(task)).toBe(false);
    expect(task.status).toBe("running");
  });

  it("refuses to pause twice or resume something running", () => {
    const { task, control } = runningTask();
    expect(pauseWorkflowTask(task, 1_000)).toBe(true);
    expect(pauseWorkflowTask(task, 2_000)).toBe(false);
    expect(control.pause).toHaveBeenCalledTimes(1);
    // And the first pause's clock is untouched by the refused second one.
    expect(task.pausedAt).toBe(1_000);

    expect(resumeWorkflowTask(task, 3_000)).toBe(true);
    expect(resumeWorkflowTask(task, 4_000)).toBe(false);
    expect(control.resume).toHaveBeenCalledTimes(1);
  });
});

describe("settling a run", () => {
  const result = {
    status: "completed" as const,
    value: 1,
    meta: { name: "wf", description: "d" },
    progress: [],
    agentCount: 0,
    replayedCount: 0,
  };

  it("drops the control so a finished run cannot be paused", () => {
    const { task } = runningTask();
    completeWorkflowTask(task, result);

    expect(task.control).toBeUndefined();
    expect(pauseWorkflowTask(task)).toBe(false);
  });

  it("banks a pause that was still open when the run finished", () => {
    // A run held at a pause can still settle — its last agents finish and the
    // script returns. That time was spent held, and elapsed has to say so.
    const { task } = runningTask();
    pauseWorkflowTask(task, Date.now() - 3_000);
    completeWorkflowTask(task, result);

    expect(task.pausedAt).toBeUndefined();
    expect(task.totalPausedMs).toBeGreaterThanOrEqual(3_000);
    expect(task.status).toBe("completed");
  });

  it("drops the control when the run never started", () => {
    const { task } = runningTask();
    task.replay = [{ index: 0, key: "previous", ok: true, text: "old answer" }];
    failWorkflowTask(task, "bad meta");

    expect(task.control).toBeUndefined();
    expect(task.replay).toBeUndefined();
    expect(task.status).toBe("failed");
  });

  it.each(["completed", "failed", "killed"] as const)("releases prior replay entries after a %s run", status => {
    const task = createWorkflowTask({
      id: "wf_abc123", script: "", resumedFrom: "wf_old123",
      replay: [{ index: 0, key: "previous", ok: true, text: "old answer" }],
    });
    completeWorkflowTask(task, { ...result, status, replayedCount: 1 });
    expect(task.replay).toBeUndefined();
    expect(formatWorkflowNotification(task)).toContain("1 replayed from wf_old123");
  });
});

describe("the completion notification", () => {
  it("delivers the entire structured return value past 4,000 characters", () => {
    const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
    const value = { report: "x".repeat(5_000), conclusion: "A & B" };
    completeWorkflowTask(task, { status: "completed", value, meta: { name: "w", description: "d" }, progress: [], agentCount: 0, replayedCount: 0 });
    expect(formatWorkflowNotification(task)).toContain(`<result>${JSON.stringify(value, null, 2).replace("&", "&amp;")}</result>`);
  });

  it("lists isolated children's branches and kept worktrees, whatever the script returned", () => {
    const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
    task.workflowProgress.push(
      { type: "workflow_agent", index: 0, label: "fix", state: "done", branch: "pi-agent-a" },
      { type: "workflow_agent", index: 1, label: "port", state: "error", branch: "pi-agent-b", worktreePath: "/wt/b" },
      { type: "workflow_agent", index: 2, label: "read", state: "done" },
    );
    completeWorkflowTask(task, { status: "completed", value: { ok: true }, meta: { name: "w", description: "d" }, agentCount: 3, replayedCount: 0 } as never);

    const text = formatWorkflowNotification(task, 2_000);
    expect(text).toContain("<worktrees>\nfix: branch pi-agent-a\nport: branch pi-agent-b worktree kept at /wt/b\n</worktrees>");
    expect(text).not.toContain("read:");
  });
});

describe("the completion notification's failures", () => {
  it("says why each agent failed, and leaves skips out", () => {
    const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
    task.workflowProgress.push(
      { type: "workflow_agent", index: 0, label: "scan", state: "start" },
      { type: "workflow_agent", index: 0, label: "scan", state: "error", error: 'Unknown or disabled agent type: "general-purpose".' },
      { type: "workflow_agent", index: 1, label: "skipped", state: "error", skipped: true, error: "Skipped by user." },
      { type: "workflow_agent", index: 2, label: "read", state: "done" },
    );
    completeWorkflowTask(task, { status: "completed", value: null, meta: { name: "w", description: "d" }, agentCount: 3, replayedCount: 0 } as never);

    const text = formatWorkflowNotification(task, 2_000);
    expect(text).toContain('<failures>\n[scan] failed: Unknown or disabled agent type: "general-purpose".\n</failures>');
    expect(text).not.toContain("Skipped by user");
  });

  it("bounds the separate diagnostic block for a failed fan-out", () => {
    const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
    for (let index = 0; index < 50; index++) {
      task.workflowProgress.push({ type: "workflow_agent", index, label: `a${index}`, state: "error", error: "x".repeat(1_000) });
    }
    completeWorkflowTask(task, { status: "completed", value: null, meta: { name: "w", description: "d" }, agentCount: 50, replayedCount: 0 } as never);

    const block = /<failures>\n([\s\S]*)\n<\/failures>/.exec(formatWorkflowNotification(task, 2_000))?.[1] ?? "";
    expect(block.startsWith("[a0] failed: x")).toBe(true);
    expect(block.endsWith("\n...(truncated)")).toBe(true);
    expect(block.length).toBeLessThan(4_100);
  });

  it("lists parallel() and pipeline() slots whose code threw", () => {
    const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
    task.workflowProgress.push(
      { type: "workflow_log", message: "just a log line" },
      { type: "workflow_log", message: "parallel[1] failed: x is not defined", failure: true },
    );
    completeWorkflowTask(task, { status: "completed", value: [1, null], meta: { name: "w", description: "d" }, agentCount: 0, replayedCount: 0 } as never);
    expect(formatWorkflowNotification(task, 2_000)).toContain("<failures>\nparallel[1] failed: x is not defined\n</failures>");
  });

  it.each(["killed", "failed"] as const)("gives the finished answers and the journal of a %s run", status => {
    const dir = mkdtempSync(join(tmpdir(), "wf-task-"));
    try {
      const journalPath = join(dir, "wf_abc123.workflow.jsonl");
      const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000, journalPath });
      appendJournal(journalPath, { index: 1, key: "k1", after: 0, ok: true, text: "y".repeat(30_000) });
      appendJournal(journalPath, { index: 0, key: "k0", after: 0, ok: true, text: "ANSWER <A>" });
      appendJournal(journalPath, { index: 2, key: "k2", after: 0, ok: false });
      task.workflowProgress.push(
        { type: "workflow_agent", index: 0, label: "scan", state: "done" },
        { type: "workflow_agent", index: 1, label: "long", state: "done" },
      );
      completeWorkflowTask(task, { status, error: "over", meta: { name: "w", description: "d" }, agentCount: 3, replayedCount: 0 } as never);

      const text = formatWorkflowNotification(task, 2_000);
      expect(text).toContain(`<journal>${journalPath}</journal>`);
      expect(text).toContain("<finished-agents>\n[scan] ANSWER &lt;A&gt;\n\n[long] yyy");
      expect(text).toContain("y".repeat(30_000) + "\n</finished-agents>");
      rmSync(journalPath);
      expect(formatWorkflowNotification(task, 2_000)).toContain("missing from the workflow journal");

      task.status = "completed";
      expect(formatWorkflowNotification(task, 2_000)).not.toContain("<finished-agents>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has no failures block when nothing failed", () => {
    const task = createWorkflowTask({ id: "wf_abc123", script: "", startTime: 1_000 });
    task.workflowProgress.push({ type: "workflow_agent", index: 0, label: "read", state: "done" });
    completeWorkflowTask(task, { status: "completed", value: null, meta: { name: "w", description: "d" }, agentCount: 1, replayedCount: 0 } as never);
    expect(formatWorkflowNotification(task, 2_000)).not.toContain("<failures>");
  });
});

describe("resolving resumeFromRunId", () => {
  const persisted = vi.fn((id: string) => (id === "wf_0123456789ab" ? { journalPath: `/t/${id}.workflow.jsonl`, scriptPath: `/t/${id}.workflow.js` } : undefined));

  it("finds a run from before a restart by its files", () => {
    expect(resolveResumeTarget("wf_0123456789ab", new Map(), persisted)).toEqual({
      ok: true,
      runId: "wf_0123456789ab",
      journalPath: "/t/wf_0123456789ab.workflow.jsonl",
      scriptPath: "/t/wf_0123456789ab.workflow.js",
    });
  });

  it("never turns an id of another shape into a file name", () => {
    persisted.mockClear();
    const result = resolveResumeTarget("../../etc/passwd", new Map(), persisted);
    expect(result).toMatchObject({ ok: false });
    expect(persisted).not.toHaveBeenCalled();
  });

  it("prefers the run in memory, which may still be running", () => {
    const { task } = runningTask();
    const result = resolveResumeTarget(task.id, new Map([[task.id, task]]), () => ({ journalPath: "/x" }));
    expect(result).toMatchObject({ ok: false });
  });

  it("reports an unknown id when nothing is on disk either", () => {
    expect(resolveResumeTarget("wf_ffffffffffff", new Map(), persisted)).toMatchObject({ ok: false });
  });
});
