/**
 * completion-outbox.ts — When background completions reach the parent.
 *
 * Claude Code queues each completion and, after every tool batch, hands the
 * model everything that queued up in one go: a busy parent sees what finished
 * during the batch before its next model call, and nothing waits for a sibling.
 * pi's steering queue would split those into one model call each under its
 * default `one-at-a-time` mode, so the outbox holds them and sends ONE message
 * at the boundary instead.
 *
 * - Parent busy: held until `turn_end`, which pi emits after the tool batch and
 *   before it reads the steering queue.
 * - Parent idle: sent after a short hold, so near-simultaneous completions
 *   share a turn and `get_subagent_result` still gets a moment to consume one.
 * - Parent turn aborted (Esc) or failed: held through it — pi clears its own
 *   queues on Esc — and sent once the run has ended, starting a turn. Claude
 *   Code keeps an agent's completion queued through Esc the same way and runs
 *   it as soon as the interrupted turn stops.
 *
 * Answers go out whole while they fit in one message's limit. Past it, the long
 * ones are cut to an equal share: the parent cannot decline a notification, and
 * a wide fan-out finishing together could otherwise fill its context at once.
 */

import type { NotificationDetails } from "./types.js";

/** How long an idle parent's notification is held before it is sent. */
export const NOTIFICATION_HOLD_MS = 200;

/** Result text one message may carry, about what pi lets one of its own tool results return (50 KB). */
export const MESSAGE_RESULT_CHARS = 50_000;

/** The length to cut results to so that together they fit `budget`: short ones stay whole and leave their rest to the long ones. */
export function fairShare(lengths: readonly number[], budget: number): number {
  const sorted = [...lengths].sort((a, b) => a - b);
  let left = budget;
  for (let i = 0; i < sorted.length; i++) {
    const share = Math.floor(left / (sorted.length - i));
    if (sorted[i] > share) return share;
    left -= sorted[i];
  }
  return Number.POSITIVE_INFINITY;
}

/** The start of a result, with a note of what is missing and where it is. */
export function cutResult(result: string, limit: number): string {
  if (result.length <= limit) return result;
  const shown = result.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ""); // never half a surrogate pair
  return `${shown}\n...(${shown.length} of ${result.length} characters shown; get_subagent_result returns the full answer)`;
}

/** Pi's saved message is the receipt. A steer can disappear before it reaches history. */
export function savedNotifications(entry: unknown): NotificationDetails[] {
  const e = entry as { type?: string; customType?: string; details?: NotificationDetails } | null;
  if (e?.type !== "custom_message" ||
      (e.customType !== "subagent-notification" && e.customType !== "workflow-result") ||
      typeof e.details?.id !== "string") return [];
  return [e.details, ...(Array.isArray(e.details.others) ? e.details.others.filter(d => typeof d?.id === "string") : [])];
}

export interface OutboxMessage {
  content: string;
  details: NotificationDetails;
}

/**
 * A notification for one or more agents, built when they finished: a resume
 * before the send must not rewrite it. Reading an agent's result cancels its
 * id, and an item left with none is dropped; `build` gets the ids still pending.
 */
export interface OutboxItem {
  ids: string[];
  build(ids: readonly string[]): OutboxMessage | OutboxDraft;
}

/** A message whose results can still be cut: the limit depends on what else goes out with it. */
export interface OutboxDraft {
  resultLengths: number[];
  content(resultLimit: number): string;
  details: NotificationDetails;
}

export class CompletionOutbox {
  private items: OutboxItem[] = [];
  private idToItem = new Map<string, OutboxItem>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    /** Delivers one message as a steer that triggers a turn when the parent is idle. */
    private send: (message: OutboxMessage) => undefined | false,
    /** Whether the parent has a run in flight, so a `turn_end` is coming. */
    private parentRunning: () => boolean,
    private accepted?: (ids: string[]) => void,
  ) {}

  /** A newer completion of the same agent (a resume) replaces its pending one. */
  add(item: OutboxItem): void {
    for (let i = 0; i < item.ids.length; i++) this.cancel(item.ids[i]);
    if (item.ids.length === 0) return;
    this.items.push(item);
    for (let i = 0; i < item.ids.length; i++) {
      this.idToItem.set(item.ids[i], item);
    }
    if (!this.parentRunning()) this.arm();
  }

  /** The parent finished a turn: its tool batch is done, the next model call is not. */
  onTurnEnd(stopReason: string | undefined): void {
    // An aborted turn ends its run; a failed one may be retried. Either way
    // what is held waits for the next boundary or the run's end — sent now,
    // it would sit in a queue pi is about to clear.
    if (this.items.length === 0) return;
    if (stopReason !== "aborted" && stopReason !== "error") this.flush();
  }

  /** Do not let a resume overwrite a completion the parent could not accept. */
  deliverPending(id: string): boolean {
    const item = this.idToItem.get(id);
    if (!item) return true;
    return this.handoff([[item, [id]]], true) !== undefined;
  }

  cancel(id: string): void {
    const item = this.idToItem.get(id);
    if (!item) return;
    this.idToItem.delete(id);
    const idx = item.ids.indexOf(id);
    if (idx !== -1) item.ids.splice(idx, 1);
    if (item.ids.length === 0) {
      const itemIdx = this.items.indexOf(item);
      if (itemIdx !== -1) this.items.splice(itemIdx, 1);
    }
  }

  /**
   * Completions that landed after the run's last `turn_end` would otherwise wait for the next run.
   * Called at `agent_end` and again at `agent_settled`: one can land while the ending run is still open.
   */
  onAgentEnd(): void {
    if (this.items.length > 0) this.arm();
  }

  /** Stop a send already scheduled; what is pending stays (the headless hold takes it itself). */
  disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Ids of everything still waiting to be sent. */
  pendingIds(): string[] {
    return [...this.idToItem.keys()];
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.items = [];
    this.idToItem.clear();
  }

  /** Not reset by later items: the first completion is never pushed back. */
  private arm(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, NOTIFICATION_HOLD_MS);
  }

  /**
   * Everything pending as one message, removed from the outbox without being
   * sent — for a caller that delivers it itself: a headless parent's
   * `agent_before_settle` hold returns it as an entry that continues the run
   * (from upstream pi-subagents 0.26.3, #452).
   */
  take(): OutboxMessage | undefined {
    return this.flush(false);
  }

  private flush(send = true): OutboxMessage | undefined {
    this.disarm();
    if (!this.items.length) return undefined;
    return this.handoff(this.items.map(item => [item, [...item.ids]]), send);
  }

  private handoff(batch: [OutboxItem, string[]][], send: boolean): OutboxMessage | undefined {
    const built = batch.map(([item, ids]) => item.build(ids));
    const limit = fairShare(built.flatMap(m => "resultLengths" in m ? m.resultLengths : []), MESSAGE_RESULT_CHARS);
    const message = combine(built.map(m => "resultLengths" in m ? { content: m.content(limit), details: m.details } : m));
    if (send) {
      try {
        if (this.send(message) === false) return undefined;
      } catch { return undefined; } // Retry at the next boundary, never in a loop.
    }
    // The host can enqueue a newer run synchronously during send.
    const delivered: string[] = [];
    for (const [item, ids] of batch) {
      for (const id of ids) {
        if (this.idToItem.get(id) !== item) continue;
        this.cancel(id);
        delivered.push(id);
      }
    }
    if (delivered.length) this.accepted?.(delivered);
    return message;
  }
}

/** One message stays as it was built; several become one message with every agent's details. */
function combine(messages: OutboxMessage[]): OutboxMessage {
  if (messages.length === 1) return messages[0];
  const [first, ...rest] = messages.flatMap(({ details: { others, ...own } }) => [own, ...(others ?? [])]);
  return {
    content: `${messages.length} background tasks finished.\n\n${messages.map(m => m.content).join("\n\n")}`,
    details: { ...first, others: rest },
  };
}
