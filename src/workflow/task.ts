/**
 * task.ts — the background record one workflow run lives in.
 *
 * A `SubagentWorkflow` tool call returns a task id immediately and the run continues
 * without it, so the run's state cannot live in the tool call's closure: the
 * inline card, the completion notification and (later) the `/agents → Workflows` dialog
 * all read it after `execute` has returned. This is that record, shaped after
 * Claude Code's `local_workflow` task so the fields line up with what the
 * renderers already expect.
 *
 * The progress log is append-only and collapses by index (see `progress.ts`),
 * so every derived counter here is recomputed from the log rather than
 * incremented as entries arrive — a re-emitted agent entry replaces its
 * predecessor, and adding its tokens on top would double-count them.
 */

import { randomUUID } from "node:crypto";
import { escapeXml } from "../xml.js";
import { readJournal, type WorkflowJournalEntry } from "./journal.js";
import type { WorkflowMeta } from "./meta.js";
import {
  appendProgress,
  collapse,
  elapsedMs,
  MAX_WORKFLOW_LOG_LINES,
  stats,
  type WorkflowAgentEntry,
  type WorkflowEntry,
  type WorkflowRunStatus,
} from "./progress.js";
import type { WorkflowControl, WorkflowRunResult } from "./runtime.js";

/**
 * Settled workflow runs a session keeps in memory (card, fleet row, dialog,
 * `resumeFromRunId`). Each holds its script and full progress log, so an
 * unbounded map grows for the whole life of a long session.
 */
export const MAX_SETTLED_WORKFLOW_TASKS = 50;

/**
 * Drop the oldest settled runs beyond `max`, in insertion (start) order. Live
 * runs — running or paused — are never dropped.
 */
export function pruneSettledWorkflowTasks(tasks: Map<string, WorkflowTask>, max = MAX_SETTLED_WORKFLOW_TASKS): void {
  let settled = 0;
  for (const task of tasks.values()) if (task.status !== "running" && task.status !== "paused") settled++;
  for (const [id, task] of tasks) {
    if (settled <= max) return;
    if (task.status === "running" || task.status === "paused") continue;
    tasks.delete(id);
    settled--;
  }
}

/** `wf_` + hex, matching Claude Code's `^wf_[a-z0-9-]{6,}$` run ids. */
export function workflowRunId(): string {
  return `wf_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** What {@link workflowRunId} produces, and nothing else: safe as a file name. */
export const WORKFLOW_RUN_ID = /^wf_[0-9a-f]{12}$/;

export interface WorkflowTask {
  /** Discriminator, alongside Claude Code's `local_agent` / `local_bash`. */
  type: "local_workflow";
  id: string;
  status: WorkflowRunStatus;
  script: string;
  /** Where the script can be edited and re-run from. */
  scriptPath?: string;
  args?: unknown;
  meta?: WorkflowMeta;
  workflowName?: string;
  /** The `tool_use_id` of the call that started this, when one did. */
  toolCallId?: string;
  /**
   * The session that started the run. Only that session's tools may stop it or
   * one of its agents ({@link checkWorkflowOwner}).
   */
  ownerSessionId?: string;
  /** Settles when the run has settled (completed, failed or stopped). Never rejects. */
  finished?: Promise<void>;

  /**
   * Pause, skip and retry, once the run is up.
   *
   * Absent before the runtime hands it over and after the run settles — the
   * dialog treats "no control" as "those keys do nothing", which is the same
   * thing it does for a run that has finished.
   */
  control?: WorkflowControl;
  /** When the current pause started, so `totalPausedMs` can be closed out. */
  pausedAt?: number;

  /** Where this run records its own settled calls, for a later resume. */
  journalPath?: string;
  /** A previous run's journal, when this call asked to resume one. */
  replay?: readonly WorkflowJournalEntry[];
  /** The run id this one resumed, for the result line that says so. */
  resumedFrom?: string;
  /** How many agents came back from {@link replay} instead of being spawned. */
  replayedCount: number;

  /** The append-only event log, in emission order. */
  workflowProgress: WorkflowEntry[];
  /** Bumped once per applied batch, so a renderer can tell nothing changed. */
  progressVersion: number;
  agentCount: number;
  /**
   * Agents that have settled successfully, recomputed with the other counters.
   *
   * Cached rather than derived on read because the fleet list asks five times a
   * second: deriving it there would walk the whole append-only log on every
   * tick, which for a thousand-agent run is real work in the render loop.
   */
  doneCount: number;
  totalTokens: number;
  totalToolCalls: number;
  logs: string[];

  abortController: AbortController;
  startTime: number;
  endTime?: number;
  /** Excluded from the elapsed clock the header shows. */
  totalPausedMs: number;

  /** The script's return value, once the run produced one. */
  value?: unknown;
  error?: string;
}

export function createWorkflowTask(init: {
  id: string;
  script: string;
  scriptPath?: string;
  args?: unknown;
  meta?: WorkflowMeta;
  toolCallId?: string;
  ownerSessionId?: string;
  startTime?: number;
  journalPath?: string;
  replay?: readonly WorkflowJournalEntry[];
  resumedFrom?: string;
}): WorkflowTask {
  return {
    type: "local_workflow",
    id: init.id,
    status: "running",
    script: init.script,
    scriptPath: init.scriptPath,
    args: init.args,
    meta: init.meta,
    workflowName: init.meta?.name,
    toolCallId: init.toolCallId,
    ownerSessionId: init.ownerSessionId,
    journalPath: init.journalPath,
    replay: init.replay,
    resumedFrom: init.resumedFrom,
    replayedCount: 0,
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 0,
    doneCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    abortController: new AbortController(),
    startTime: init.startTime ?? Date.now(),
    totalPausedMs: 0,
  };
}

/** Incremental per-task collapsed agent index so progress updates are O(batch) instead of O(N log N). */
const taskAgentIndex = new WeakMap<WorkflowTask, Map<number, WorkflowAgentEntry>>();

function getTaskAgents(task: WorkflowTask): Map<number, WorkflowAgentEntry> {
  let map = taskAgentIndex.get(task);
  if (!map) {
    map = new Map<number, WorkflowAgentEntry>();
    for (let i = 0; i < task.workflowProgress.length; i++) {
      const e = task.workflowProgress[i];
      if (e.type === "workflow_agent") map.set(e.index, e);
    }
    taskAgentIndex.set(task, map);
  }
  return map;
}

/**
 * Apply one batch of progress entries in O(entries.length) time using
 * incremental delta accounting instead of re-collapsing and sorting the full
 * append-only log on every event.
 */
export function updateWorkflowProgressBatch(
  task: WorkflowTask,
  entries: readonly WorkflowEntry[],
): void {
  if (entries.length === 0) return;
  const agents = getTaskAgents(task);
  const prevLen = task.workflowProgress.length;
  appendProgress(task.workflowProgress, entries);
  task.progressVersion++;

  const compacted = task.workflowProgress.length < prevLen + entries.length;
  let totalTokens = task.totalTokens;
  let totalToolCalls = task.totalToolCalls;
  let done = task.doneCount;
  let logsAdded = false;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.type === "workflow_agent") {
      const prev = agents.get(entry.index);
      if (prev !== undefined) {
        totalTokens -= prev.tokens ?? 0;
        totalToolCalls -= prev.toolCalls ?? 0;
        if (prev.state === "done") done--;
      }
      agents.set(entry.index, entry);
      totalTokens += entry.tokens ?? 0;
      totalToolCalls += entry.toolCalls ?? 0;
      if (entry.state === "done") done++;
    } else if (entry.type === "workflow_log") {
      task.logs.push(entry.message);
      logsAdded = true;
    }
  }

  if (compacted || (logsAdded && task.logs.length > MAX_WORKFLOW_LOG_LINES + 1)) {
    // Re-sync logs once after compaction trims oldest log lines with a drop marker.
    const nextLogs: string[] = [];
    for (let i = 0; i < task.workflowProgress.length; i++) {
      const e = task.workflowProgress[i];
      if (e.type === "workflow_log") nextLogs.push(e.message);
    }
    task.logs = nextLogs;
  }

  task.agentCount = Math.max(task.agentCount, agents.size);
  task.totalTokens = totalTokens;
  task.totalToolCalls = totalToolCalls;
  task.doneCount = done;
}

/**
 * Hold the run, and stop its clock.
 *
 * The elapsed figure every surface shows subtracts `totalPausedMs`, so a run
 * left paused overnight does not come back reading as a twelve-hour run.
 */
export function pauseWorkflowTask(task: WorkflowTask, now = Date.now()): boolean {
  if (task.status !== "running" || task.control === undefined) return false;
  task.control.pause();
  task.status = "paused";
  task.pausedAt = now;
  return true;
}

/** Let it go again, banking however long it was held. */
export function resumeWorkflowTask(task: WorkflowTask, now = Date.now()): boolean {
  if (task.status !== "paused" || task.control === undefined) return false;
  task.control.resume();
  task.status = "running";
  task.totalPausedMs = (task.totalPausedMs ?? 0) + Math.max(0, now - (task.pausedAt ?? now));
  task.pausedAt = undefined;
  return true;
}

/** Whether the run is still going: running, or held at a pause. */
export const isWorkflowLive = (task: WorkflowTask): boolean => task.status === "running" || task.status === "paused";

/**
 * Stop a live run. The one stop every surface goes through: the inspector's `x`
 * key and the `workflow_stop` tool. Aborting the run's controller is the whole
 * stop — the runtime aborts every in-flight child (and a running gate's process
 * group, through the same signal), settles as `killed`, and the completion
 * notification goes out like any other run's.
 *
 * False when there is nothing to stop: the run already settled, or a stop is
 * already under way.
 */
export function stopWorkflowTask(task: WorkflowTask): boolean {
  if (task.abortController.signal.aborted || !isWorkflowLive(task)) return false;
  task.abortController.abort();
  return true;
}

/** What a stop announces, from the inspector and the tool alike. */
export const workflowStoppedNotice = (task: WorkflowTask): string => `Stopped workflow "${task.meta?.name ?? task.id}".`;

/**
 * Stop one agent of a live run (the inspector's `s` key): its `agent()` call
 * returns `null`, as a failed call does, and the run goes on. False when that
 * agent is not running or queued any more.
 */
export function skipWorkflowAgent(task: WorkflowTask, index: number): boolean {
  return task.control?.skip(index) === true;
}

/**
 * Refuse a run another session started. Workflow runs are kept per session, so
 * this guards a run id handed over from elsewhere (a resumed transcript, a peer
 * session's message) rather than a lookup that would otherwise succeed.
 */
export function checkWorkflowOwner(task: WorkflowTask, sessionId: string | undefined): string | undefined {
  if (task.ownerSessionId === undefined || sessionId === undefined || task.ownerSessionId === sessionId) return undefined;
  return `Workflow "${task.id}" belongs to another session; only the session that started it can stop it.`;
}

/**
 * Resolve the `agent` of a `workflow_stop` / `steer_subagent` call to one agent
 * of the run: its label (as the inspector and the result list it), its agent
 * id, or `#<n>` for the n-th agent the run started (1-based, the inspector's
 * order). Labels are not unique, so a label shared by several agents still
 * running is refused rather than guessed.
 */
export function resolveWorkflowAgent(
  task: WorkflowTask,
  ref: string,
): { ok: true; agent: WorkflowAgentEntry } | { ok: false; message: string } {
  const agents = collapse(task.workflowProgress).agents;
  const want = ref.trim();
  const byNumber = /^#(\d+)$/.exec(want);
  let matches: WorkflowAgentEntry[];
  if (byNumber) {
    const n = Number(byNumber[1]);
    matches = agents.filter(a => a.index === n - 1);
  } else {
    matches = agents.filter(a => a.recordId === want);
    if (matches.length === 0) matches = agents.filter(a => a.label === want);
    if (matches.length === 0) matches = agents.filter(a => a.label.toLowerCase() === want.toLowerCase());
  }
  const live = matches.filter(a => a.state === "start" || a.state === "progress");
  if (live.length > 1) {
    return {
      ok: false,
      message: `${live.length} running agents of workflow "${task.id}" are labelled "${want}": name one as ${live.map(a => `"#${a.index + 1}"`).join(" or ")}.`,
    };
  }
  const agent = live[0] ?? matches[0];
  if (agent === undefined) {
    const running = agents.filter(a => a.state === "start" || a.state === "progress");
    return {
      ok: false,
      message:
        `No agent "${want}" in workflow "${task.id}". ` +
        (running.length > 0
          ? `Running: ${running.map(a => `#${a.index + 1} "${a.label}"`).join(", ")}.`
          : "None of its agents is running."),
    };
  }
  return { ok: true, agent };
}

/** Settle a task from the run's own result. */
export function completeWorkflowTask(task: WorkflowTask, result: WorkflowRunResult): void {
  // Banked before the status moves off "paused": a run that finished while held
  // still spent that time held, and the elapsed figure has to say so.
  if (task.pausedAt !== undefined) {
    task.totalPausedMs = (task.totalPausedMs ?? 0) + Math.max(0, Date.now() - task.pausedAt);
    task.pausedAt = undefined;
  }
  // Nothing left to control, and holding the handle would let the dialog offer
  // pause on a run that has already stopped.
  task.control = undefined;
  task.status = result.status;
  task.meta ??= result.meta;
  task.workflowName ??= result.meta.name;
  task.agentCount = Math.max(task.agentCount, result.agentCount);
  task.replayedCount = result.replayedCount;
  task.value = result.value;
  task.error = result.error;
  task.endTime = Date.now();
}

/**
 * Settle a task that never produced a result — a script rejected before the
 * worker started (bad `meta`, oversized source, non-JSON `args`).
 */
export function failWorkflowTask(task: WorkflowTask, error: string): void {
  task.control = undefined;
  task.pausedAt = undefined;
  task.status = "failed";
  task.error = error;
  task.endTime = Date.now();
}

/** The run's outcome as text, for the notification and the LLM-facing result. */
export function workflowResultText(task: WorkflowTask): string {
  if (task.error !== undefined) return task.error;
  if (task.value === undefined) return "No output.";
  if (typeof task.value === "string") return task.value;
  return JSON.stringify(task.value, null, 2);
}

/**
 * Resolve a `resumeFromRunId` against the runs this session has seen.
 *
 * Same-session only, and deliberately so: the journal lives beside the
 * session's task files, and a run id from another session would silently find
 * nothing to replay — reporting that as "resumed" would be a lie the caller
 * could not see through. An unknown id is an error rather than a cold start,
 * because a caller that asked to resume is expecting not to pay.
 *
 * `persisted` finds a run that is no longer in memory — one from before a
 * restart, `/resume` or `/reload`, or one past the in-memory cap — by its files
 * in this session's task directory. Such a run cannot be running in this
 * process: live runs are never dropped from `tasks`.
 */
export function resolveResumeTarget(
  runId: string | undefined,
  tasks: ReadonlyMap<string, WorkflowTask>,
  persisted?: (runId: string) => { journalPath: string; scriptPath?: string } | undefined,
):
  | undefined
  | { ok: true; runId: string; journalPath: string; scriptPath: string }
  | { ok: false; message: string } {
  const id = runId?.trim();
  if (id === undefined || id === "") return undefined;

  const prior = tasks.get(id);
  // Only an id of the shape `workflowRunId` makes: it becomes a file name.
  const onDisk = prior === undefined && WORKFLOW_RUN_ID.test(id) ? persisted?.(id) : undefined;
  if (onDisk !== undefined) {
    return { ok: true, runId: id, journalPath: onDisk.journalPath, scriptPath: onDisk.scriptPath ?? "" };
  }
  if (prior === undefined) {
    const known = [...tasks.keys()];
    return {
      ok: false,
      message:
        `No workflow run "${id}" in this session. ` +
        (known.length > 0
          ? `Runs this session: ${known.join(", ")}.`
          : "Nothing has run yet — call this without `resumeFromRunId`."),
    };
  }
  // A paused run is alive too: its worker, its journal and any running
  // children still exist, and a second run on the same journal would race it.
  if (prior.status === "running" || prior.status === "paused") {
    return {
      ok: false,
      message: `Workflow "${id}" is still ${prior.status}. Stop it with workflow_stop (or from /agents → Workflows) before resuming it.`,
    };
  }
  if (prior.journalPath === undefined) {
    return { ok: false, message: `Workflow "${id}" has no journal to resume from.` };
  }
  return {
    ok: true,
    runId: id,
    journalPath: prior.journalPath,
    // The persisted copy, which is what `scriptPath` holds when the call had
    // no file of its own.
    scriptPath: prior.scriptPath ?? "",
  };
}

/** Characters of finished answers a stopped or failed run's notification carries. */
const FINISHED_ANSWERS_MAX = 20_000;

/**
 * What the agents of a run that returned nothing had already answered, from its
 * journal. Each gets an equal share of the room; the journal holds them whole.
 */
function finishedAnswers(task: WorkflowTask): string {
  if (task.status === "completed" || task.journalPath === undefined) return "";
  const done = readJournal(task.journalPath).filter(entry => entry.ok).sort((a, b) => a.index - b.index);
  const share = Math.floor(FINISHED_ANSWERS_MAX / Math.max(1, done.length));
  const labels = new Map(collapse(task.workflowProgress).agents.map(agent => [agent.index, agent.label]));
  return done
    .map(({ index, text = "" }) =>
      `[${labels.get(index) ?? `#${index + 1}`}] ${text.length > share ? `${text.slice(0, share)}\n...(cut; whole in the journal)` : text}`)
    .join("\n\n");
}

/** `<task-notification>`, in the same shape a finished background agent sends. */
export function formatWorkflowNotification(task: WorkflowTask, now = Date.now()): string {
  const totals = stats(task.workflowProgress, task.agentCount);
  const status =
    task.status === "completed" ? "Done"
    : task.status === "killed" ? "Stopped"
    : `Error: ${task.error ?? "unknown"}`;
  const result = workflowResultText(task);
  // Isolated children's branches and kept worktrees, whatever the script
  // returned: the script's value may well not mention them.
  const worktrees = collapse(task.workflowProgress).agents
    .filter((agent) => agent.branch !== undefined || agent.worktreePath !== undefined)
    .map((agent) => [
      `${agent.label}:`,
      agent.branch !== undefined ? `branch ${agent.branch}` : undefined,
      agent.worktreePath !== undefined ? `worktree kept at ${agent.worktreePath}` : undefined,
    ].filter(Boolean).join(" "));
  // Why each null the script got was a null, which neither the summary's count
  // nor the script's value says. Skips are the user's doing and stay out.
  // Bound the combined failure log independently of the script’s return value.
  const failures = [
    ...collapse(task.workflowProgress).agents
      .filter((agent) => agent.state === "error" && agent.skipped !== true)
      .map((agent) => `[${agent.label}] failed: ${agent.error ?? "Agent failed."}`),
    ...task.workflowProgress.flatMap((entry) => entry.type === "workflow_log" && entry.failure ? [entry.message] : []),
  ].join("\n");
  const finished = finishedAnswers(task);
  return [
    `<task-notification>`,
    `<task-id>${task.id}</task-id>`,
    task.toolCallId ? `<tool-use-id>${escapeXml(task.toolCallId)}</tool-use-id>` : null,
    task.scriptPath ? `<script>${escapeXml(task.scriptPath)}</script>` : null,
    task.journalPath ? `<journal>${escapeXml(task.journalPath)}</journal>` : null,
    `<status>${escapeXml(status)}</status>`,
    `<summary>Workflow "${escapeXml(task.workflowName ?? task.id)}" ${task.status} — ${totals.done}/${totals.total} agents${
      task.replayedCount > 0 ? `, ${task.replayedCount} replayed from ${escapeXml(task.resumedFrom ?? "an earlier run")}` : ""
    }</summary>`,
    `<result>${escapeXml(result)}</result>`,
    finished ? `<finished-agents>\n${escapeXml(finished)}\n</finished-agents>` : null,
    worktrees.length > 0 ? `<worktrees>\n${escapeXml(worktrees.join("\n"))}\n</worktrees>` : null,
    failures.length > 0
      ? `<failures>\n${escapeXml(failures.length > 4000 ? `${failures.slice(0, 4000)}\n...(truncated)` : failures)}\n</failures>`
      : null,
    `<usage><total_tokens>${task.totalTokens}</total_tokens><tool_uses>${task.totalToolCalls}</tool_uses><duration_ms>${elapsedMs(task, now)}</duration_ms></usage>`,
    `</task-notification>`,
  ].filter(Boolean).join("\n");
}
