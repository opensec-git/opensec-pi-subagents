/**
 * session-recovery.ts — what a session's file says was lost when its process ended, and the texts that give it back.
 *
 * A headless run can be stopped by anything: SIGTERM, SIGKILL, an OOM kill, a full disk. What the parent session's
 * entries hold is all that survives, so each step of an agent's life leaves one there before it matters:
 *
 * - `subagents:launch`: a background agent was asked for (its prompt and options), or a finished one was asked to go
 *   on. Open until the agent's run ends. An agent that never started (queued at the concurrency limit, or still
 *   starting) is started again from it.
 * - `subagents:running` / `subagents:record`: see index.ts. An agent that was running is resumed from its own session.
 * - `subagents:auto-resume`: one attempt to bring an agent back, with the replies it had then. Bounds the attempts
 *   that lead to no new reply.
 * - `subagents:stop-requested`: someone stopped a running agent. Its final record is written when it has wound down,
 *   up to 20 s later; without this a kill in between would bring back an agent a person stopped.
 *
 * They are separate types from `subagents:record`, because readers count each record as one end of a run.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extractText } from "./context.js";
import { isOtherLiveProcess } from "./process-identity.js";
import type { AgentInvocation, IsolationMode, ThinkingLevel } from "./types.js";

export const LAUNCH_ENTRY_TYPE = "subagents:launch";
export const AUTO_RESUME_ENTRY_TYPE = "subagents:auto-resume";
export const STOP_REQUEST_ENTRY_TYPE = "subagents:stop-requested";

/** Attempts to bring one agent back that led to no new reply of it, before that is left to the parent. */
export const MAX_AUTO_RESUMES = 3;

/** A background agent the parent asked for, as its `subagents:launch` entry keeps it. */
export interface AgentLaunch {
  id: string;
  /** `spawn`: a new agent. `resume`: a finished one asked to go on. */
  kind: "spawn" | "resume";
  type: string;
  description: string;
  prompt: string;
  toolCallId?: string;
  maxTurns?: number;
  // The rest is for `spawn`: a resumed agent keeps its own (its resume state).
  handle?: string;
  alias?: string;
  shortId?: string;
  /** `provider/id`. */
  model?: string;
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  isolation?: IsolationMode;
  invocation?: AgentInvocation;
  modelNote?: string;
}

interface CustomEntry {
  type?: unknown;
  customType?: unknown;
  data?: Record<string, unknown>;
}

/** The custom entries with data about one agent or several, in order. */
function* customEntries(entries: readonly unknown[]): Generator<{ customType: unknown; data: Record<string, unknown> }> {
  for (const entry of entries) {
    const e = entry as CustomEntry | null;
    if (e?.type === "custom" && e.data) yield { customType: e.customType, data: e.data };
  }
}

/**
 * The launches of this session (`owner`; a fork's branch also holds its origin's) whose run has not ended: never
 * started, or cut off by the session's end. Closed by a record of any other end, a stop, a failed start
 * (`cancelled`), or the restart notice having named the agent. Not one another live Pi process holds.
 */
export function openLaunchesFromEntries(
  entries: readonly unknown[],
  owner: string | undefined,
  writerAlive: (writer: unknown) => boolean = isOtherLiveProcess,
): Map<string, AgentLaunch> {
  const open = new Map<string, AgentLaunch>();
  if (!owner) return open;
  for (const { customType, data } of customEntries(entries)) {
    if (customType === "subagents:interrupted-notice" && Array.isArray(data.ids)) {
      for (const id of data.ids) open.delete(id as string);
      continue;
    }
    if (typeof data.id !== "string") continue;
    if (customType === LAUNCH_ENTRY_TYPE) {
      const wellFormed = typeof data.prompt === "string" && typeof data.type === "string" && data.owner === owner;
      if (data.cancelled === true || !wellFormed || writerAlive(data.writer)) open.delete(data.id);
      else open.set(data.id, data as unknown as AgentLaunch);
    } else if (customType === "subagents:record") {
      if (!(data.status === "stopped" && data.stopCause === "session-end")) open.delete(data.id);
    } else if (customType === STOP_REQUEST_ENTRY_TYPE) open.delete(data.id);
  }
  return open;
}

/** Attempts to bring an agent back since its last new reply. */
export function autoResumesFromEntries(entries: readonly unknown[], id: string, replies: number): number {
  let count = 0;
  for (const { customType, data } of customEntries(entries)) {
    if (customType === AUTO_RESUME_ENTRY_TYPE && data.id === id && data.replies === replies) count++;
  }
  return count;
}

/** A tool call the session's end cut. */
export interface CutCall {
  name: string;
  args: string;
  /** It came back stopped, with what it had printed (a clean end), rather than with nothing (a kill). */
  returned: boolean;
}

/** What an agent's session file says about where it was cut. */
export interface RunTail {
  /** Whole replies of the model. Grows with every turn the agent makes. */
  replies: number;
  /** Every prompt it was given. */
  prompts: string[];
  cutCalls: CutCall[];
}

/**
 * Read where an agent's saved session was cut, or undefined when there is none (it never got its first prompt).
 * Line by line, skipping what does not parse: a kill can leave half a line.
 */
export function readRunTail(path: string | undefined): RunTail | undefined {
  if (!path || !existsSync(path)) return undefined;
  const tail: RunTail = { replies: 0, prompts: [], cutCalls: [] };
  let calls = new Map<string, CutCall>();
  let conversation = false;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.includes('"message"')) continue;
    let message: { role?: string; content?: unknown; stopReason?: string; toolCallId?: string; isError?: boolean } | undefined;
    try {
      message = JSON.parse(line).message;
    } catch { continue; }
    if (!message) continue;
    const content = Array.isArray(message.content) ? message.content as { type?: string; id?: string; name?: string; arguments?: unknown }[] : [];
    if (message.role === "user") {
      conversation = true;
      tail.prompts.push(typeof message.content === "string" ? message.content : extractText(content));
    } else if (message.role === "assistant") {
      conversation = true;
      // A reply that broke off says nothing about the calls before it.
      if (message.stopReason === "error" || message.stopReason === "aborted") continue;
      calls = new Map();
      tail.replies++;
      for (const part of content) {
        if (part.type === "toolCall" && part.id) {
          calls.set(part.id, { name: part.name ?? "tool", args: JSON.stringify(part.arguments ?? {}), returned: false });
        }
      }
    } else if (message.role === "toolResult" && message.toolCallId) {
      const call = calls.get(message.toolCallId);
      if (call && message.isError && /\babort/i.test(extractText(content).slice(-200))) call.returned = true;
      else calls.delete(message.toolCallId);
    }
  }
  tail.cutCalls = [...calls.values()];
  return conversation ? tail : undefined;
}

const CUT_ARGS_CHARS = 300;

/** The prompt that continues an agent its session's end cut off. */
export function cutOffPrompt(tail: RunTail): string {
  const calls = tail.cutCalls.map((c) => {
    const args = c.args.length > CUT_ARGS_CHARS ? `${c.args.slice(0, CUT_ARGS_CHARS)}…` : c.args;
    return `- ${c.name} ${args}: ${c.returned ? "stopped; what it had printed is in its result above" : "returned nothing, and it may have run in part"}`;
  });
  return [
    "The process you run in ended while you were working, and has been started again. Nobody stopped you, and your whole conversation is above.",
    ...(calls.length > 0 ? [`Cut off by that:\n${calls.join("\n")}`] : []),
    "First, before any other work, write down what you have already established and not saved yet (what you proved, found or ruled out, "
      + "with its evidence), where your task says results go. Then check the state the cut left (files half written, processes you had "
      + "started, which may be gone) and continue your task from where you were. If you had already finished it, give your final report again.",
  ].join("\n\n");
}

/** An agent the restart notice names. */
export interface NamedAgent {
  id: string;
  /** The id the parent knows it by. */
  shortId?: string;
  type: string;
  description: string;
  /** Why it was not brought back. */
  reason?: string;
}

/** What a headless restart did about the agents its session's end cut off. */
export interface RecoveryOutcome {
  /** Running again (or queued) with their context. */
  resumed: NamedAgent[];
  /** Never started before; started now. */
  launched: NamedAgent[];
  /** Left as they are: the resume filter says their work is closed. */
  closed: NamedAgent[];
  /** Could not be brought back, or were too often: the parent decides. */
  left: NamedAgent[];
}

/** The notice a headless parent gets, ahead of its first prompt after a restart: the work goes on already. */
export function formatRecoveryNotice(outcome: RecoveryOutcome): string {
  const list = (agents: readonly NamedAgent[]) =>
    agents.map((a) => `- ${a.shortId ?? a.id} (${a.type}): ${a.description}${a.reason ? ` [${a.reason}]` : ""}`).join("\n");
  const parts: string[] = [];
  if (outcome.resumed.length > 0) {
    parts.push(`Interrupted when the session last ended, and ALREADY RESUMED with their whole context. Do not resume them again, and do not start replacements; each reports with its own notification when it finishes:\n${list(outcome.resumed)}`);
  }
  if (outcome.launched.length > 0) {
    parts.push(`Asked for before the session last ended but never started, and ALREADY STARTED now, under the same ids. Do not launch them again:\n${list(outcome.launched)}`);
  }
  if (outcome.closed.length > 0) {
    parts.push(`Interrupted too, and not resumed because their work is already closed. Nothing to do:\n${list(outcome.closed)}`);
  }
  if (outcome.left.length > 0) {
    parts.push(`Interrupted too, but NOT running. If the work is still needed, resume the agent with the Agent tool (\`resume: "<id>"\` and a prompt to continue; it keeps its context), or launch a new one when that is refused:\n${list(outcome.left)}`);
  }
  return `<interrupted-agents>\n${parts.join("\n\n")}\n</interrupted-agents>`;
}

/** How long the resume filter may take. Past it every agent is resumed. */
const RESUME_FILTER_TIMEOUT_MS = 30_000;

/**
 * Ask `command` (the `PI_SUBAGENTS_RESUME_FILTER` environment variable) which interrupted agents not to bring back.
 * This extension knows how each agent ended, not whether its work still matters; a workflow that keeps its own books
 * does (a result already merged, a replacement already at work). The command gets the agents as a JSON array on stdin
 * (`id`, `type`, `description`, `sessionFile`) and prints one line for each to leave: its id, then a reason. When it
 * fails or hangs nothing is left out: an agent resumed for nothing costs a turn, one left out costs its work.
 */
export function runResumeFilter(
  command: string | undefined,
  agents: readonly { id: string; type: string; description: string; sessionFile?: string }[],
  cwd: string,
  timeoutMs = RESUME_FILTER_TIMEOUT_MS,
): Promise<Map<string, string>> {
  const closed = new Map<string, string>();
  if (!command?.trim() || agents.length === 0) return Promise.resolve(closed);
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    let done = false;
    const finish = (problem?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      if (problem) process.stderr.write(`[pi-subagents] PI_SUBAGENTS_RESUME_FILTER ${problem}; resuming every interrupted agent\n`);
      else {
        for (const line of out.split("\n")) {
          const [id, ...reason] = line.trim().split(/\s+/);
          if (agents.some((a) => a.id === id)) closed.set(id, reason.join(" ") || "closed");
        }
      }
      resolve(closed);
    };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(`did not answer in ${timeoutMs / 1000} s`); }, timeoutMs);
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stdin.on("error", () => { /* it does not read its input */ });
    child.on("error", (err) => finish(`failed: ${err.message}`));
    child.on("close", (code) => finish(code === 0 ? undefined : `failed with code ${code}`));
    child.stdin.end(JSON.stringify(agents));
  });
}
