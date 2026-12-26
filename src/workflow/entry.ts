/**
 * entry.ts — what a finished workflow leaves behind in the session transcript.
 *
 * A workflow started from `--subagents-workflow-file` has no tool call to hang
 * its result card on, so it appends a custom session entry instead. That entry
 * has to survive a reload, which is why this is a plain-JSON snapshot rather
 * than the live {@link WorkflowTask}: the task holds an `AbortController`, the
 * script source and the run's control handle, none of which belongs in a
 * session file.
 *
 * Deliberately free of any renderer import. The card this data renders through
 * lives in `ui/workflow-card.ts` (`renderWorkflowEntryCard`), so the shape a
 * session file stores does not depend on the code that draws it.
 */

import { type OutboxMessage, savedNotifications } from "../completion-outbox.js";
import { isOtherLiveProcess, type ProcessIdentity } from "../process-identity.js";
import type { WorkflowMeta } from "./meta.js";
import type { WorkflowEntry, WorkflowRunStatus } from "./progress.js";
import { WORKFLOW_RUN_ID, type WorkflowTask } from "./task.js";

/** Separate from the UI card. Keep only what the owning parent needs after restart. */
export const WORKFLOW_RUN_ENTRY = "subagents:workflow-run";

export interface WorkflowRunEntry {
  id: string;
  owner: string;
  name: string;
  writer: ProcessIdentity;
  hasArgs: boolean;
  status: "running" | "stopped" | "finished";
  /** Saved independently of the journal so a missing final answer is detectable after reload. */
  doneCount?: number;
  message?: OutboxMessage;
}

export function pendingWorkflowRuns(entries: readonly unknown[], owner: string): WorkflowRunEntry[] {
  const pending = new Map<string, WorkflowRunEntry>();
  for (const entry of entries) {
    const e = entry as { type?: string; customType?: string; data?: { ids?: unknown } } | null;
    if (e?.type === "custom_message") {
      for (const notice of savedNotifications(e)) pending.delete(notice.id);
    }
    if (e?.type !== "custom" || !e.data) continue;
    if (e.customType === WORKFLOW_RUN_ENTRY) {
      const run = e.data as WorkflowRunEntry;
      if (run.owner !== owner || typeof run.id !== "string" || !WORKFLOW_RUN_ID.test(run.id)) continue;
      pending.delete(run.id);
      if (run.status === "running" || (run.status === "finished" && typeof run.message?.content === "string" && run.message.details?.id === run.id)) {
        pending.set(run.id, run);
      }
    } else if (e.customType === "subagents:delivered" && Array.isArray(e.data.ids)) {
      for (const id of e.data.ids) pending.delete(id);
    }
  }
  return [...pending.values()].filter(run => !isOtherLiveProcess(run.writer));
}

/** `customType` of the session entry a flag-launched workflow renders through. */
export const WORKFLOW_ENTRY_TYPE = "subagents:workflow";

/** The persisted snapshot of a settled run. */
export interface WorkflowEntryData {
  name: string;
  status: WorkflowRunStatus;
  startTime: number;
  endTime?: number;
  progress: WorkflowEntry[];
  agentCount: number;
  totalTokens: number;
  meta?: WorkflowMeta;
}

/** Snapshot a settled task for {@link WORKFLOW_ENTRY_TYPE}. */
export function workflowEntryData(task: WorkflowTask): WorkflowEntryData {
  return {
    name: task.workflowName ?? task.id,
    status: task.status,
    startTime: task.startTime,
    endTime: task.endTime,
    progress: task.workflowProgress,
    agentCount: task.agentCount,
    totalTokens: task.totalTokens,
    ...(task.meta !== undefined ? { meta: task.meta } : {}),
  };
}
