/**
 * list-subagents.ts — what the `list_subagents` tool tells the model.
 *
 * The parent only ever learns an agent's id from the `Agent` call that started
 * it and from its completion notification. After a compaction, a restart of the
 * parent's own session, or a notification that never started a turn, the id is
 * gone from its context and nothing it can call names the agent again, so it
 * can neither resume, steer nor read it. This lists every top-level agent of
 * the session — live records and records already released from memory — with
 * its id, status and whether its result reached the parent.
 *
 * Pure: the tool in index.ts gathers the entries; formatting, ordering and the
 * repeat-call note live here so they can be tested without booting pi.
 */
import type { AgentResumeState, StopCause } from "./types.js";

/** Where an agent's result stands with respect to the parent. */
export type ResultState =
  /** Still running or queued: there is no result yet. */
  | "none"
  /** Finished; its completion notification is waiting to be sent. */
  | "pending"
  /** Finished; its completion notification was sent to the parent. */
  | "delivered"
  /** Finished; the parent read it with get_subagent_result (no notification is sent). */
  | "read"
  /** A foreground run: its result was the return value of the Agent call. */
  | "inline"
  /** Released from memory: whether its notification was read is no longer known. */
  | "released";

export interface ListedAgent {
  id: string;
  sourceType?: string;
  worktree?: AgentResumeState["worktree"];
  worktreeResult?: AgentResumeState["worktreeResult"];
  baseCwd?: string;
  /** False when a run failed before creating a session. */
  resumable?: boolean;
  /** Validate saved sessions only for rows being displayed. */
  savedSession?: string;
  type: string;
  description: string;
  status: string;
  stopCause?: StopCause;
  /** A stopped agent still winding down (its run has not settled). */
  stopping?: boolean;
  startedAt?: number;
  completedAt?: number;
  /** Last write to the agent's session file, a sign of life for a running agent. */
  lastWriteAt?: number;
  toolUses?: number;
  result: ResultState;
  /** Its in-memory record was released; it lives on in its saved session file. */
  released?: boolean;
}

export type ListFilter = "all" | "running" | "finished" | "failed" | "undelivered";

export const LIST_FILTERS: readonly ListFilter[] = ["all", "running", "finished", "failed", "undelivered"];

/** Finished agents shown when no limit is given; running and undelivered ones are always shown. */
export const DEFAULT_LIST_LIMIT = 30;
export const MAX_LIST_LIMIT = 500;

const RUNNING = new Set(["queued", "running"]);
const FINISHED = new Set(["completed", "steered"]);

export function isRunningEntry(a: ListedAgent): boolean {
  return RUNNING.has(a.status) || !!a.stopping;
}

function isFailedEntry(a: ListedAgent): boolean {
  return !isRunningEntry(a) && !FINISHED.has(a.status);
}

/** Running agents and results the parent has not received yet: never cut by the limit. */
function isAlwaysShown(a: ListedAgent): boolean {
  return isRunningEntry(a) || a.result === "pending";
}

function matches(a: ListedAgent, filter: ListFilter): boolean {
  switch (filter) {
    case "running":
      return isRunningEntry(a);
    case "finished":
      return !isRunningEntry(a) && FINISHED.has(a.status);
    case "failed":
      return isFailedEntry(a);
    case "undelivered":
      return a.result === "pending";
    default:
      return true;
  }
}

/** Every field stays on one line. A task containing a pipe cannot create a new column. */
function cell(value: string): string {
  return value.replace(/[|\p{Cc}\u2028\u2029]/gu, c => c === "|" ? "｜" : " ").replace(/\s+/g, " ").trim();
}

function row(a: ListedAgent): string {
  let status = a.stopping ? "stopping" : a.status;
  if (!isRunningEntry(a)) {
    if (a.status === "stopped") {
      status = a.stopCause === "session-end" ? "interrupted" : a.stopCause === "parent" ? "stopped by parent" : "stopped by user";
    }
    if (a.status === "steered") status = "finished at turn limit";
    if (a.status === "aborted") status = "aborted at turn limit";
    if (a.resumable === false) status += " (no resume)";
    if (a.result === "pending") status += " (notice pending)";
  }
  return [a.id, a.type, status, a.description].map(cell).join(" | ");
}

/** Order: running (oldest first), then undelivered results, then the rest (most recent first). */
function sortKey(a: ListedAgent): [number, number] {
  if (isRunningEntry(a)) return [0, a.startedAt ?? 0];
  if (a.result === "pending") return [1, -(a.completedAt ?? 0)];
  return [2, -(a.completedAt ?? a.startedAt ?? 0)];
}

export function sortListed(agents: ListedAgent[]): ListedAgent[] {
  return [...agents].sort((x, y) => {
    const [gx, kx] = sortKey(x);
    const [gy, ky] = sortKey(y);
    return gx - gy || kx - ky || x.id.localeCompare(y.id);
  });
}

/**
 * What changed between two calls: the parent's tool calls are not refused here
 * the way a polling shell command is, so a model that lists to wait would spin.
 * A call that finds nothing new while agents run says so.
 */
export function listSignature(agents: ListedAgent[]): string {
  return JSON.stringify(sortListed(agents));
}

export interface FormatOptions {
  filter?: ListFilter;
  limit?: number;
  offset?: number;
  /** The previous call's signature, to say when nothing changed. */
  previousSignature?: string;
  /** Active or undelivered workflow runs, without their individual children. */
  workflows?: { id: string; status: string; name?: string }[];
}

export function agentPage(all: ListedAgent[], opts: FormatOptions = {}) {
  const filter = opts.filter ?? "all";
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIST_LIMIT)), MAX_LIST_LIMIT);

  const selected = sortListed(all.filter(a => matches(a, filter)));
  const always = selected.filter(isAlwaysShown);
  const rest = selected.filter(a => !isAlwaysShown(a));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const shownRest = rest.slice(offset, offset + limit);
  const shown = [...always, ...shownRest];
  const hidden = rest.length - offset - shownRest.length;

  return { shown, hidden, nextOffset: offset + limit };
}

export function formatAgentList(all: ListedAgent[], opts: FormatOptions = {}, page = agentPage(all, opts)): string {
  const { shown, hidden, nextOffset } = page;
  const workflows = opts.workflows ?? [];
  if (!shown.length && !workflows.length) return !all.length ? "No agents in this session." : "No matching agents on this page.";
  const lines = shown.length ? ["id | type | status | task", ...shown.map(row)] : [];
  if (hidden > 0) lines.push(`${hidden} older. Continue with offset=${nextOffset} and the same filter.`);
  for (const run of workflows) {
    lines.push(`Workflow ${run.id} | ${run.status}${run.name ? " | " + cell(run.name) : ""}`);
  }
  if (!workflows.length && shown.some(isRunningEntry) && opts.previousSignature === listSignature(all)) {
    lines.push("Nothing changed. Active agents report automatically.");
  }
  return lines.join("\n");
}
