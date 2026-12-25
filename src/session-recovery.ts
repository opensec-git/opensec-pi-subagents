/** Only explicit background Agent launches are eligible for automatic recovery. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isOtherLiveProcess, type ProcessIdentity, selfIdentity } from "./process-identity.js";
import type { interruptedCheckpoints } from "./session-file.js";
import type { AgentInvocation, AgentResumeState, IsolationMode, ThinkingLevel } from "./types.js";

export const LAUNCH_ENTRY_TYPE = "subagents:launch";
export const STOP_REQUEST_ENTRY_TYPE = "subagents:stop-requested";
export const MAX_AUTO_RESUMES = 3;

/**
 * Publish a nonempty directory atomically. A competing rename cannot replace it.
 * Each claimant removes only its own token, so two stale-lock cleaners cannot
 * unlink a successor's claim. Release after persisting the new launch.
 */
export function claimRecovery(owner: string, id: string): (() => void) | undefined {
  const key = createHash("sha256").update(JSON.stringify([owner, id])).digest("hex");
  const path = join(existsSync(owner) ? dirname(owner) : tmpdir(), `.pi-recovery-${key}`);
  const token = randomUUID();
  const staged = `${path}.${token}`;
  function remove(dir: string, name: string) {
    try { unlinkSync(join(dir, name)); } catch { /* already removed */ }
    try { rmdirSync(dir); } catch { /* a successor owns it */ }
  }
  try {
    mkdirSync(staged, { mode: 0o700 });
    writeFileSync(join(staged, token), JSON.stringify(selfIdentity()));
    try {
      renameSync(staged, path);
    } catch {
      const [prior, extra] = readdirSync(path);
      if (extra) return;
      if (prior) {
        const writer = JSON.parse(readFileSync(join(path, prior), "utf8")) as ProcessIdentity;
        const me = selfIdentity();
        if (writer?.host !== me.host || !Number.isSafeInteger(writer.pid) || writer.pid <= 0) return;
        if (writer.start !== null && (!Number.isFinite(writer.start) || writer.start <= 0)) return;
        if (writer.pid === me.pid && (writer.start === null || me.start === null || writer.start === me.start)) return;
        if (isOtherLiveProcess(writer)) return;
        remove(path, prior);
      }
      renameSync(staged, path);
    }
    return () => remove(path, token);
  } catch {
    // An unreadable token or failed atomic claim blocks only this agent.
    return;
  } finally {
    if (existsSync(staged)) remove(staged, token);
  }
}

/** A background agent the parent asked for, as its `subagents:launch` entry keeps it. */
export interface AgentLaunch {
  id: string;
  launchId?: string;
  /** `spawn`: a new agent. `resume`: a finished one asked to go on. */
  kind: "spawn" | "resume";
  type: string;
  description: string;
  prompt: string;
  toolCallId?: string;
  maxTurns?: number;
  attempt?: number;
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

/** One pass over the parent branch. Never infer launch eligibility from a running record alone. */
export interface OpenLaunch {
  launch: AgentLaunch;
  started?: { file: string; leaf?: string; offset: number };
  checkpoint?: ReturnType<typeof interruptedCheckpoints>;
}

export function openLaunchesFromEntries(entries: readonly unknown[], owner?: string, live?: Set<string>): Map<string, OpenLaunch> {
  const open = new Map<string, OpenLaunch>();
  const writers = new Map<string, unknown>();
  live?.clear();
  if (!owner) return open;
  for (const raw of entries) {
    const e = raw as { type?: string; customType?: string; data?: Record<string, unknown> } | null;
    if (e?.type !== "custom" || !e.data) continue;
    const d = e.data;
    if (e.customType === "subagents:interrupted-notice" && Array.isArray(d.ids)) {
      for (const id of d.ids) open.delete(id);
    }
    if (typeof d.id !== "string") continue;
    const id = d.id;
    if (e.customType === "subagents:record" || e.customType === LAUNCH_ENTRY_TYPE) writers.delete(id);
    if ((e.customType === LAUNCH_ENTRY_TYPE || e.customType === "subagents:running") && d.owner === owner) {
      writers.set(id, d.writer);
    }
    if (e.customType === LAUNCH_ENTRY_TYPE) {
      open.delete(id);
      if (d.owner !== owner || (d.kind !== "spawn" && d.kind !== "resume")
        || typeof d.prompt !== "string" || typeof d.type !== "string" || typeof d.description !== "string") continue;
      open.set(id, { launch: d as unknown as AgentLaunch });
    } else if (e.customType === STOP_REQUEST_ENTRY_TYPE || (e.customType === "subagents:record"
      && !(d.status === "stopped" && d.stopCause === "session-end"))) {
      open.delete(id);
    } else if (e.customType === "subagents:running" && open.has(id)) {
      const resume = d.resume as Partial<AgentResumeState> | undefined;
      if (d.owner !== owner || (resume && (resume.id !== id || resume.parentAgentId
        || resume.workflowId || (resume.ownerSession && resume.ownerSession !== owner)))) open.delete(id);
      else if (!d.queued) {
        if (typeof resume?.sessionFile !== "string" || typeof d.sessionOffset !== "number"
          || !Number.isSafeInteger(d.sessionOffset) || d.sessionOffset < 0) open.delete(id);
        else open.get(id)!.started = { file: resume.sessionFile, leaf: resume.sessionLeafId, offset: d.sessionOffset };
      }
    }
  }
  // Only probe unsatisfied writers. On macOS each probe invokes ps.
  for (const [id, writer] of writers) {
    if (!isOtherLiveProcess(writer)) continue;
    live?.add(id);
    open.delete(id);
  }
  return open;
}

export function continuationPrompt(pending: readonly string[]): string {
  const calls = pending.length ? " Interrupted tools: " + pending.join(", ") + "." : "";
  return "The session ended unexpectedly." + calls + " Check what already ran before repeating any work. Continue from the saved state, or give the final answer if done.";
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
  /** Recovery needs a decision from the parent. */
  left: NamedAgent[];
  /** Ownership is uncertain. Leave these attempts eligible for a later restart. */
  blocked?: NamedAgent[];
}

/** The notice a headless parent gets, ahead of its first prompt after a restart: the work goes on already. */
export function formatRecoveryNotice(outcome: RecoveryOutcome): string {
  const list = (agents: readonly NamedAgent[]) =>
    agents.map((a) => `- ${a.shortId ?? a.id} (${a.type}): ${a.description}${a.reason ? ` [${a.reason}]` : ""}`).join("\n");
  const parts: string[] = [];
  if (outcome.resumed.length > 0) {
    parts.push(`ALREADY RESUMED or queued. Do NOT duplicate these agents. Results arrive automatically.\n${list(outcome.resumed)}`);
  }
  if (outcome.launched.length > 0) {
    parts.push(`ALREADY STARTED or queued. Do NOT duplicate these agents.\n${list(outcome.launched)}`);
  }
  if (outcome.left.length > 0) {
    parts.push(`NOT running. Check prior work before resuming with Agent({resume, prompt}) or replacing a missing checkpoint.\n${list(outcome.left)}`);
  }
  if (outcome.blocked?.length) {
    parts.push(`Recovery blocked. Do NOT restart until ownership is verified.\n${list(outcome.blocked)}`);
  }
  return `<interrupted-agents>\n${parts.join("\n\n")}\n</interrupted-agents>`;
}
