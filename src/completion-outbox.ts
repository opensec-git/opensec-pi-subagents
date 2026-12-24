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
 */

import type { NotificationDetails } from "./types.js";

/** How long an idle parent's notification is held before it is sent. */
export const NOTIFICATION_HOLD_MS = 200;

const BASE_ANSWER_BUDGET = 20_000;
const MAX_ANSWER_BUDGET = 50_000;
const TARGET_PREVIEW_CHARS = 1_000;

/** Keep small answers whole and split the remaining space among large ones. */
export function notificationAnswers(answers: readonly { id: string; text: string }[]): string[] {
  const sizes = answers.map(a => a.text.length).sort((a, b) => a - b);
  // Grow only when the base budget would squeeze previews below the target.
  const demand = sizes.reduce((sum, size) => sum + Math.min(size, TARGET_PREVIEW_CHARS), 0);
  let remaining = Math.min(MAX_ANSWER_BUDGET, Math.max(BASE_ANSWER_BUDGET, demand));
  let limit = Infinity;
  for (const [i, size] of sizes.entries()) {
    const share = Math.floor(remaining / (sizes.length - i));
    if (size > share) {
      limit = share;
      break;
    }
    remaining -= size;
  }
  return answers.map(({ id, text }) => {
    if (text.length <= limit) return text;
    const call = `get_subagent_result({"agent_id":${JSON.stringify(id)}})`;
    const hint = `\n[Middle omitted. Full answer: ${call}]\n`;
    // Even the hint can exceed a tiny share. The header always includes the ID.
    if (hint.length > limit) {
      if (call.length <= limit) return call;
      const marker = "[omitted: get_subagent_result]";
      return marker.length <= limit ? marker : "…".slice(0, limit);
    }
    // Cut after XML escaping. Keep both the opening and the conclusion,
    // without bisecting an escape or a UTF-16 surrogate pair.
    const room = limit - hint.length;
    const head = text.slice(0, Math.ceil(room / 2)).replace(/(?:[\uD800-\uDBFF]|&(?:a|am|l|g|lt|gt|amp)?)$/, "");
    const tail = text.slice(text.length - Math.floor(room / 2)).replace(/^(?:[\uDC00-\uDFFF]|(?:amp|mp|p|lt|gt|t)?;)/, "");
    return head + hint + tail;
  });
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
  build(ids: readonly string[]): OutboxMessage | NotificationBatch;
}

interface NotificationBatch {
  prefix?: string;
  results: { id: string; text: string; before: string; after: string }[];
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
    private onQueued?: () => void,
  ) {}

  /** A newer completion of the same agent (a resume) replaces its pending one. */
  add(item: OutboxItem): void {
    for (let i = 0; i < item.ids.length; i++) this.cancel(item.ids[i]);
    if (item.ids.length === 0) return;
    this.items.push(item);
    for (let i = 0; i < item.ids.length; i++) {
      this.idToItem.set(item.ids[i], item);
    }
    this.onQueued?.();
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
    const message = combine(batch.map(([item, ids]) => item.build(ids)));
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
function combine(batch: (OutboxMessage | NotificationBatch)[]): OutboxMessage {
  const answers = notificationAnswers(batch.flatMap(m => "results" in m ? m.results : []));
  let next = 0;
  const messages = batch.map(m => {
    if ("content" in m) return m;
    const blocks = m.results.map(r => r.before + answers[next++] + r.after);
    return { content: (m.prefix ?? "") + blocks.join("\n\n"), details: m.details };
  });
  if (messages.length === 1) return messages[0];
  const [first, ...rest] = messages.flatMap(({ details: { others, ...own } }) => [own, ...(others ?? [])]);
  return {
    content: `${messages.length} background tasks finished.\n\n${messages.map(m => m.content).join("\n\n")}`,
    details: { ...first, others: rest },
  };
}
