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
import { getStatusNote } from "./status-note.js";
import type { StopCause } from "./types.js";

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
  handle?: string;
  /** The spawn's `name`, which addresses it like the handle. */
  alias?: string;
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
  /** False when it has neither a live session nor a readable session file: resume cannot continue it. */
  resumable?: boolean;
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

/** `2026-11-24T13:02Z (47m ago)` */
export function formatWhen(ts: number, now: number): string {
  const iso = new Date(ts).toISOString().slice(0, 16) + "Z";
  return `${iso} (${formatAge(now - ts)} ago)`;
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `${Math.floor(h / 24)}d`;
}

function resultText(a: ListedAgent): string {
  switch (a.result) {
    case "pending":
      return "result: finished, notification not yet delivered";
    case "delivered":
      return "result: notification delivered";
    case "read":
      return "result: read with get_subagent_result";
    case "inline":
      return "result: returned by its foreground Agent call";
    case "released":
      return a.resumable === false
        ? "result: its saved session is gone"
        : "result: in its saved session (get_subagent_result reads it)";
    default:
      return "result: none yet";
  }
}

function nextText(a: ListedAgent): string {
  if (a.stopping) return "next: winding down after a stop; its partial result follows";
  if (isRunningEntry(a)) {
    return a.status === "queued"
      ? "next: queued; its notification arrives when it finishes"
      : "next: steer_subagent to redirect it; its notification arrives when it finishes";
  }
  if (a.result === "pending") return "next: its notification is coming, or read it now with get_subagent_result";
  if (a.resumable === false) {
    if (a.released) return "next: none, nothing is left to continue or reread";
    return isFailedEntry(a)
      ? "next: it has no session to resume; a fresh Agent call starts its task over"
      : "next: get_subagent_result rereads its result";
  }
  if (isFailedEntry(a)) return "next: Agent({ resume, prompt, description }) continues it with its context";
  return "next: Agent({ resume, prompt, description }) continues it; get_subagent_result rereads its result";
}

/** ` (@name, @handle)`, either alone, or "". */
function handles(a: ListedAgent): string {
  const names = [a.alias, a.handle].filter((n): n is string => !!n).map(n => `@${n}`);
  return names.length ? ` (${names.join(", ")})` : "";
}

function line(a: ListedAgent, now: number): string {
  const parts = [
    `${a.id}${handles(a)}`,
    a.type,
    `${a.stopping ? "stopping" : a.status}${a.stopping ? "" : getStatusNote(a.status, a.stopCause)}`,
    JSON.stringify(a.description),
  ];
  if (a.startedAt) parts.push(`started ${formatWhen(a.startedAt, now)}`);
  if (a.completedAt && !isRunningEntry(a)) parts.push(`ended ${formatWhen(a.completedAt, now)}`);
  if (a.lastWriteAt && isRunningEntry(a)) parts.push(`last session write ${formatAge(now - a.lastWriteAt)} ago`);
  if (a.toolUses !== undefined) parts.push(`${a.toolUses} tool use${a.toolUses === 1 ? "" : "s"}`);
  if (a.released) parts.push("released from memory");
  parts.push(resultText(a), nextText(a));
  return `- ${parts.join(" · ")}`;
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
  return sortListed(agents).map(a => `${a.id}:${a.stopping ? "stopping" : a.status}:${a.result}`).join("|");
}

export interface FormatOptions {
  filter?: ListFilter;
  limit?: number;
  now?: number;
  /** The previous call's signature, to say when nothing changed. */
  previousSignature?: string;
}

export function formatAgentList(all: ListedAgent[], opts: FormatOptions = {}): string {
  const now = opts.now ?? Date.now();
  const filter = opts.filter ?? "all";
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIST_LIMIT)), MAX_LIST_LIMIT);

  const running = all.filter(isRunningEntry).length;
  const pending = all.filter(a => a.result === "pending").length;
  const finished = all.filter(a => !isRunningEntry(a) && FINISHED.has(a.status)).length;
  const failed = all.filter(isFailedEntry).length;
  const header =
    `${all.length} agent${all.length === 1 ? "" : "s"} in this session: ${running} running or queued, ` +
    `${finished} finished, ${failed} stopped or failed; ${pending} finished with a notification not yet delivered.`;

  if (all.length === 0) return "No agents have been started in this session.";

  const notes: string[] = [];
  if (opts.previousSignature !== undefined && opts.previousSignature === listSignature(all) && running > 0) {
    notes.push(
      "No agent changed status or result since your last list_subagents call. Running agents report on their own: if nothing else is " +
        "left to do now, end your turn — the next completion notification starts your next turn.",
    );
  }

  const selected = sortListed(all.filter(a => matches(a, filter)));
  const always = selected.filter(isAlwaysShown);
  const rest = selected.filter(a => !isAlwaysShown(a));
  const shownRest = rest.slice(0, limit);
  const shown = [...always, ...shownRest];
  const hidden = rest.length - shownRest.length;

  const body = shown.length
    ? shown.map(a => line(a, now)).join("\n")
    : `No agent matches status "${filter}".`;
  // A status filter helps only when the hidden agents are both finished and failed.
  const filterNarrows = filter === "all" && rest.some(isFailedEntry) && rest.some(a => !isFailedEntry(a));
  const advice = limit >= MAX_LIST_LIMIT
    ? `${MAX_LIST_LIMIT} is the most one call lists${filterNarrows ? "; a status filter narrows them" : ""}`
    : `pass a larger limit${filterNarrows ? ", or a status filter" : ""}`;
  const more = hidden > 0 ? `\n(${hidden} older agent${hidden === 1 ? "" : "s"} not shown: ${advice}.)` : "";

  return [
    header,
    ...notes,
    filter === "all" ? "" : `Showing status "${filter}".`,
    body + more,
    "Ids and handles work in get_subagent_result, steer_subagent and Agent({ resume: \"<id>\", prompt, description }). Not for waiting: a " +
      "running agent's completion notification arrives on its own.",
  ].filter(Boolean).join("\n");
}
