/**
 * journal.ts — the record a workflow run leaves so a later run can skip work.
 *
 * ## What resume actually buys
 *
 * The documented iteration loop is "edit the persisted script and re-run it".
 * Without a journal that re-pays every agent from scratch, which for a 40-agent
 * audit is the entire cost of the run — to change one line of the last stage.
 * With one, the unchanged calls come back from disk and only the edit runs.
 *
 * ## Which calls are reused
 *
 * A resume first plays the recorded answers back in the order they came, and
 * runs agents only after that. A script that did not change then makes the same
 * calls at the same points. So a call gets a recorded answer when its key
 * matches and the script has the same answers it had when the call was
 * recorded, failed agents aside: the same work came before it. A key alone
 * would not do. The same check before and after a fix is two different answers.
 *
 * The playback ends at the first answer whose call the script no longer makes.
 * What was recorded after it may build on it. Calls made by then keep their
 * answers and every later one runs.
 *
 * A failed agent is journaled as a failure and never replayed as one. Resuming
 * a run that died at agent 5 exists to retry agent 5 — the alternative would
 * make a failure permanent. When its call is made again the playback goes on
 * without it, so the rest of its fan-out or pipeline is still reused. What the
 * script calls meanwhile does not wait for that agent, so it does not build on
 * it either.
 *
 * ## Runs that use `agent({ resume })`
 *
 * A replayed agent is text from a file, not a live child of this run. What
 * lets a later `resume` continue it anyway is `ref`: the id of the agent that
 * produced the entry. Its conversation is in its own session file, and the
 * parent session records its resume state, so the host reopens it from there —
 * in the same process or after a restart.
 *
 * Failed follow-ups use the previous successful call's `ref` on retry.
 * Older journals that lack references for both follow-ups and successful
 * calls run live so the script has a child to continue.
 *
 * ## The file
 *
 * JSON Lines, appended as each agent settles and before the script hears of it,
 * so the lines are in answer order and a run that is killed mid-flight still
 * leaves everything it had finished.
 */

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { appendFile as appendFileAsync } from "node:fs/promises";

/** One settled agent call, as replayed. */
export interface WorkflowJournalEntry {
  /** Position in the run — the same counter that names `wf-agent-N`. */
  index: number;
  /** Hash of the call's payload: what a later call must match to reuse the entry. */
  key: string;
  /** How many agents had answered when the script made the call. */
  after?: number;
  /** Whether the agent succeeded. A failure is run again on replay. */
  ok: boolean;
  /** The agent's answer, when it had one. */
  text?: string;
  /**
   * Whether the call continued an earlier child (`agent({ resume })`).
   *
   * A replayed agent leaves no session behind in the run that replays it — the
   * conversation belongs to the run that actually spawned it, and the host's
   * id map is per-run — so a later `resume` would have nothing to continue.
   * Recording it lets the next run decline to replay at all rather than fail
   * partway through, which is why the flag is on the journal and not derived.
   */
  resumed?: true;
  /**
   * Id of the agent record that produced this entry, so a later run can
   * continue it with `agent({ resume })` after replaying it: the host reopens
   * that agent from its session file. Absent in older journals.
   */
  ref?: string;
}

/**
 * The fields that decide what an agent does.
 *
 * Deliberately not the whole payload: `phaseIndex` and `phaseTitle` move the
 * row around in the progress tree without changing a single token the agent
 * sees, so re-grouping phases should not throw away an hour of results.
 */
export interface JournalKeyInput {
  prompt: string;
  label?: string;
  model?: string;
  agentType?: string;
  effort?: string;
  isolation?: string;
  gate?: string;
  resume?: string;
  /** Serialized `agent({ schema })`, when the call asked for one. */
  schema?: string;
}

/** Stable hash of a call's payload. Field order is fixed here, not by the caller. */
export function journalKey(input: JournalKeyInput): string {
  const canonical = JSON.stringify([
    input.prompt,
    input.label ?? null,
    input.model ?? null,
    input.agentType ?? null,
    input.effort ?? null,
    input.isolation ?? null,
    input.gate ?? null,
    input.resume ?? null,
    // Appended only when present, which looks like a hack and is not: adding a
    // ninth slot unconditionally would change the canonical form of every entry
    // and invalidate every journal already on disk. Conditional, a schema-less
    // call keys exactly as it always did, and adding or changing a schema still
    // produces a different key.
    ...(input.schema !== undefined ? [input.schema] : []),
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * Read a journal file, in the order the answers came.
 *
 * Notices can show partial results. On explicit resume, never silently drop
 * a damaged record and repeat work that may have side effects.
 */
export function readJournal(path: string, mode: "display" | "resume" = "display", expectedDone?: number): WorkflowJournalEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    // A run without children never creates a journal.
    if (mode === "resume" && (expectedDone !== 0 || (error as NodeJS.ErrnoException).code !== "ENOENT")) throw error;
    return [];
  }

  const entries: WorkflowJournalEntry[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isEntry(parsed)) throw new Error("Invalid workflow entry");
      entries.push(parsed);
    } catch (error) {
      if (mode === "resume") throw error;
    }
  }
  if (mode === "resume") {
    // Losing a whole line leaves valid JSON. Failed calls are retried, so only count successes.
    if (expectedDone === undefined ? !entries.length : entries.filter(entry => entry.ok).length !== expectedDone) {
      throw new Error("Incomplete workflow journal");
    }
    const legacy = entries[0]?.after === undefined;
    if (entries.some((entry, i) => (entry.after === undefined) !== legacy || (entry.after ?? 0) > i)
      || new Set(entries.map(entry => entry.index)).size !== entries.length) {
      throw new Error("Inconsistent workflow journal");
    }
  }
  return entries;
}

/** Append one settled call. Failure to write is not failure to run. */
export function appendJournal(path: string, entry: WorkflowJournalEntry): void {
  try {
    appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
  } catch {
    // A journal that cannot be written costs a future resume, nothing more.
  }
}

/**
 * Buffered async journal writer: coalesces rapid bursts (e.g. 200-1000 replayed
 * entries or simultaneous agent completions) into single async writes off the
 * main TUI thread while preserving append order via a serialized write chain.
 */
export interface JournalWriter {
  append(entry: WorkflowJournalEntry): void;
  flush(): Promise<void>;
}

export function createJournalWriter(path: string): JournalWriter {
  let pendingLines: string[] = [];
  let scheduled = false;
  let chain: Promise<void> = Promise.resolve();

  const drain = (): Promise<void> => {
    scheduled = false;
    if (pendingLines.length === 0) return chain;
    const payload = pendingLines.join("");
    pendingLines = [];
    chain = chain.then(() => appendFileAsync(path, payload, "utf-8").catch(() => {}));
    return chain;
  };

  return {
    append(entry) {
      try {
        pendingLines.push(`${JSON.stringify(entry)}\n`);
      } catch {
        return;
      }
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(() => { void drain(); });
      }
    },
    async flush() {
      await drain();
      await chain;
    },
  };
}

function isEntry(value: unknown): value is WorkflowJournalEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    Number.isInteger(entry.index) &&
    (entry.index as number) >= 0 &&
    typeof entry.key === "string" &&
    (entry.after === undefined || (Number.isSafeInteger(entry.after) && (entry.after as number) >= 0)) &&
    typeof entry.ok === "boolean" &&
    (typeof entry.text === "string" || (!entry.ok && entry.text === undefined)) &&
    (entry.resumed === undefined || entry.resumed === true) &&
    (entry.ref === undefined || typeof entry.ref === "string")
  );
}

/** An entry of the journal being played back. */
interface RecordedCall {
  entry: WorkflowJournalEntry;
  /** Whether the script has made the call again. */
  made?: boolean;
  /** Hands the recorded answer to that call. Unset when the agent has to run again. */
  give?: (entry: WorkflowJournalEntry) => void;
}

/** Plays a journal back to a resumed script. See the header for the rule. */
export class JournalReplay {
  /** The record, in the order the agents answered. */
  private readonly answers: readonly RecordedCall[];
  /** The same in call order, which tells identical calls apart. */
  private readonly calls: readonly RecordedCall[];
  /** Calls made together in response to the same set of answers. */
  private readonly pending: Array<{
    index: number;
    key: string;
    usable: (entry: WorkflowJournalEntry) => boolean;
    resolve: (entry: WorkflowJournalEntry | undefined) => void;
  }> = [];
  /** Calls that need an agent, waiting for the playback to end. */
  private readonly toRun: Array<(entry: undefined) => void> = [];
  /** How many of the answers have had their turn. */
  private played = 0;
  // Older journals record call order but not which answers the script had seen.
  private readonly legacy: boolean;
  /** Whether the playback has ended: from then on every call runs. */
  over: boolean;

  constructor(entries: readonly WorkflowJournalEntry[]) {
    // A failed follow-up has no ref of its own. Retry it against the earlier
    // success unless the journal also lacks the refs needed to reopen children.
    const stranded = entries.some(entry => entry.resumed && entry.ref === undefined)
      && entries.some(entry => entry.ok && entry.ref === undefined);
    this.answers = stranded ? [] : entries.map(entry => ({ entry }));
    this.calls = [...this.answers].sort((a, b) => a.entry.index - b.entry.index);
    this.legacy = entries[0]?.after === undefined;
    this.over = this.answers.length === 0;
  }

  /**
   * The recorded answer for a call the script just made, once its turn comes.
   * A call without one gets undefined when the playback is over.
   */
  take(index: number, key: string, usable: (entry: WorkflowJournalEntry) => boolean): Promise<WorkflowJournalEntry | undefined> {
    if (this.legacy) {
      const entry = this.calls[this.played]?.entry;
      const hit = entry?.index === this.played && entry.key === key && entry.ok && usable(entry);
      if (hit) this.played++;
      this.over = !hit || this.played === this.calls.length;
      return Promise.resolve(hit ? entry : undefined);
    }
    return new Promise(resolve => this.pending.push({ index, key, usable, resolve }));
  }

  /**
   * Play the next answer, or end. Called once the script has made every call it
   * makes on hearing the last one, so a call still missing is not coming.
   */
  next(): void {
    if (this.legacy) return;
    // An interrupted fan-out can have holes. Reserve exact matches before
    // matching moved calls so a missing sibling cannot take a later one's
    // answer. Complete journals keep matching equal calls in launch order.
    const reserved = this.calls.at(-1)?.entry.index === this.calls.length - 1
      ? undefined : new Map(this.pending.map(({ index, key }) => [index, key]));
    for (const { index, key, usable, resolve } of this.pending) {
      const call = this.calls.find(({ entry, made }) =>
        !made && entry.after === this.played && entry.key === key &&
        (entry.index === index || reserved?.get(entry.index) !== key));
      if (call !== undefined) call.made = true;
      if (call?.entry.ok && usable(call.entry)) call.give = resolve;
      else this.toRun.push(resolve);
    }
    this.pending.length = 0;
    while (this.answers[this.played]?.made) {
      const { entry, give } = this.answers[this.played++];
      if (give !== undefined) {
        give(entry);
        return;
      }
      // An agent that has to run again answers later: its turn passes.
    }
    this.over = true;
    for (const { give, entry } of this.answers.slice(this.played)) give?.(entry);
    for (const run of this.toRun) run(undefined);
  }
}
