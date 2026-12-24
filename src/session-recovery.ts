/** Only explicit background Agent launches are eligible for automatic recovery. */
import { isOtherLiveProcess } from "./process-identity.js";
import type { interruptedCheckpoints } from "./session-file.js";
import type { AgentInvocation, AgentResumeState, IsolationMode, ThinkingLevel } from "./types.js";

export const LAUNCH_ENTRY_TYPE = "subagents:launch";
export const STOP_REQUEST_ENTRY_TYPE = "subagents:stop-requested";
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

export function openLaunchesFromEntries(entries: readonly unknown[], owner?: string): Map<string, OpenLaunch> {
  const open = new Map<string, OpenLaunch>();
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
    if (e.customType === LAUNCH_ENTRY_TYPE) {
      open.delete(id);
      if (d.owner !== owner || isOtherLiveProcess(d.writer) || (d.kind !== "spawn" && d.kind !== "resume")
        || typeof d.prompt !== "string" || typeof d.type !== "string" || typeof d.description !== "string") continue;
      open.set(id, { launch: d as unknown as AgentLaunch });
    } else if (e.customType === STOP_REQUEST_ENTRY_TYPE || (e.customType === "subagents:record"
      && !(d.status === "stopped" && d.stopCause === "session-end"))) {
      open.delete(id);
    } else if (e.customType === "subagents:running" && open.has(id)) {
      const resume = d.resume as Partial<AgentResumeState> | undefined;
      if (d.owner !== owner || isOtherLiveProcess(d.writer) || (resume && (resume.id !== id || resume.parentAgentId
        || resume.workflowId || (resume.ownerSession && resume.ownerSession !== owner)))) open.delete(id);
      else if (!d.queued) {
        if (typeof resume?.sessionFile !== "string" || typeof d.sessionOffset !== "number"
          || !Number.isSafeInteger(d.sessionOffset) || d.sessionOffset < 0) open.delete(id);
        else open.get(id)!.started = { file: resume.sessionFile, leaf: resume.sessionLeafId, offset: d.sessionOffset };
      }
    }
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
  return `<interrupted-agents>\n${parts.join("\n\n")}\n</interrupted-agents>`;
}
