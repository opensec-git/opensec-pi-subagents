/**
 * types.ts — Type definitions for the subagent system.
 */

import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { LifetimeUsage } from "./usage.js";

export type { ThinkingLevel };

/** Agent type: any string name (built-in defaults or user-defined). */
export type SubagentType = string;

/** Names of the three embedded default agents. */
export const DEFAULT_AGENT_NAMES = ["general-purpose", "Explore", "Plan"] as const;

/** Memory scope for persistent agent memory. */
export type MemoryScope = "user" | "project" | "local";

/**
 * Isolation mode for agent execution.
 *
 * `"off"` exists for the caller's benefit, not the runtime's: models that fill
 * every optional parameter had no legal way to decline a single-value
 * `isolation` field and kept spawning worktrees they had just reasoned their
 * way out of (#231, #184). It is an input spelling only —
 * `resolveAgentInvocationConfig` collapses it to `undefined`, so nothing
 * downstream sees a value other than `"worktree"`. In an agent file it is a
 * genuine veto, since agent config outranks tool-call params.
 */
export type IsolationMode = "worktree" | "off";

/** Unified agent configuration — used for both default and user-defined agents. */
/** Where an isolated agent's work went (see `WorktreeCleanupResult` in worktree.ts). */
export interface WorktreeOutcome {
  hasChanges: boolean;
  branch?: string;
  path?: string;
  /** The worktree was left on disk, for the reasons in `notes`. */
  kept?: boolean;
  notes?: string[];
}

export interface AgentConfig {
  name: string;
  /** UI name. `display_name` wins; Claude Code's `name` is accepted as a fallback. */
  displayName?: string;
  /** Claude Code-compatible name color (named color or #RRGGBB). */
  color?: string;
  description: string;
  /** The built-ins in the agent's `tools:`. Undefined without that line: all of them. */
  builtinToolNames?: string[];
  /** Raw `ext:` selector entries from the `tools:` CSV, e.g. ["ext:foo", "ext:bar/x"].
   * Presence of any entry flips extension tools to an explicit allowlist. */
  extSelectors?: string[];
  /** `mcp__` entries from the `tools:` CSV (exact names or `*` patterns), as in Pi's
   * `--tools`: only the matching MCP tools stay. */
  mcpToolPatterns?: string[];
  /** Tool denylist — these tools are removed even if `builtinToolNames` or extensions include them. */
  disallowedTools?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  extensions: true | string[] | false;
  /** Extension-name denylist applied after the `extensions:` include set. Exclude wins.
   * Plain canonical names only (case-insensitive); no paths, no wildcard. */
  excludeExtensions?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  skills: true | string[] | false;
  model?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  /** Persist this subagent as a normal pi session instead of keeping it in memory only. */
  persistSession?: boolean;
  /** Write the subagent's .output transcript. Defaults to true; false suppresses only that transcript. */
  outputTranscript?: boolean;
  /** Optional session directory used when persistSession is true. Omitted = pi's normal session location. */
  sessionDir?: string;
  /**
   * Nested delegation, off by default: undefined = no nested tools;
   * "all" = any enabled agent; string[] = only those agent types.
   */
  allowedSubagents?: "all" | string[];
  systemPrompt: string;
  promptMode: "replace" | "append";
  /** Default for spawn: fork parent conversation. undefined = caller decides. */
  inheritContext?: boolean;
  /** Default for spawn: run in background. undefined = caller decides. */
  runInBackground?: boolean;
  /** Default for spawn: no extension tools. undefined = caller decides. */
  isolated?: boolean;
  /** Persistent memory scope — agents with memory get a persistent directory and MEMORY.md */
  memory?: MemoryScope;
  /**
   * Isolation mode — "worktree" runs the agent in a temporary git worktree,
   * "off" refuses one even when the caller asks (frontmatter outranks params).
   */
  isolation?: IsolationMode;
  /** true = this is an embedded default agent (informational) */
  isDefault?: boolean;
  /** false = agent is hidden from the registry */
  enabled?: boolean;
  /** Where this agent was loaded from */
  source?: "default" | "project" | "global";
  /** Path of the .md it was loaded from. Unset for embedded defaults. */
  sourcePath?: string;
}

export type JoinMode = 'async' | 'group' | 'smart';

/**
 * Display mode for the persistent above-editor agent widget.
 * - `all`: show every agent (foreground + background).
 * - `background`: hide foreground agents (they already render inline as the
 *   Agent tool result, #118); show background/queued/scheduled/RPC.
 * - `off`: hide the widget entirely.
 */
export type WidgetMode = 'all' | 'background' | 'off';

/**
 * How `@handle message` starts an agent that is not already running.
 * - `model`: inject Claude Code's `agent_mention` reminder and let the main
 *   model spawn it with the `Agent` tool, which is what Claude Code does.
 * - `direct`: spawn it here, immediately, with the typed message as its prompt
 *   and no main-model turn spent.
 * - `off`: `@` means only "attach a file" again.
 *
 * Messaging a running agent and resuming a finished one are direct in every
 * mode — Claude Code only differs from us on the *new* invocation.
 */
export type AgentMentionMode = 'model' | 'direct' | 'off';

/**
 * What survives a record's eviction so the agent can be resumed: by the model
 * (`Agent({ resume: id })`, nested `Agent`, workflow `agent({ resume })`) and,
 * for top-level agents, by `@handle`. The live record (and its in-memory
 * session) is discarded ~10 minutes after it finishes, to bound memory; the pi
 * session it wrote is still on disk, and this is what is needed to reopen it
 * and run it as it ran before: its own model, working directory, worktree,
 * extension isolation and turn limit — not the parent's current ones.
 *
 * Top-level agents also write it into the parent session (`subagents:record`
 * entries), so it is rebuilt after a restart, `/resume`, `/fork` or `/reload`.
 */
export interface AgentResumeState {
  id: string;
  type: SubagentType;
  description: string;
  /** The agent's pi session file. A record without one is never kept. */
  sessionFile: string;
  /** Leaf visible when the parent saved this result, before either branch continued. */
  sessionLeafId?: string;
  /** Interrupted run's last answer, which can precede a steer. Null means it saved no text. */
  interruptedResultId?: string | null;
  completedAt: number;
  /**
   * How its last run ended, for get_subagent_result once the record is gone.
   * Absent in entries written before it was kept.
   */
  status?: AgentRecord["status"];
  /** Why a `stopped` run stopped (see `AgentRecord.stopCause`). */
  stopCause?: StopCause;
  /** Top-level agents only. */
  handle?: string;
  alias?: string;
  /** Parent-facing reference. The internal id remains the storage and RPC key. */
  shortId?: string;
  /** The session it belongs to (see `AgentRecord.ownerSession`): only that session lists or resumes it. */
  ownerSession?: string;
  /** Owner, for nested children: only that parent may resume it. */
  parentAgentId?: string;
  /** Owning workflow run, for a workflow's children. */
  workflowId?: string;
  depth?: number;
  maxSubagentDepth?: number;
  rootSessionId?: string;
  /** `provider/id` of the model the agent's session ran on. */
  model?: string;
  /**
   * Thinking level its session ran at. Informational: a reopened session
   * restores the level saved in its own file.
   */
  thinking?: EffectiveThinkingLevel;
  /** Caller-supplied working directory, if any. */
  cwd?: string;
  /** The directory it ran from; for a worktree agent, the repo. */
  baseCwd?: string;
  /** Ran without extensions. */
  isolated?: boolean;
  /** Turn limit of its runs; 0 = unlimited. Absent = the type's default. */
  maxTurns?: number;
  worktree?: { path: string; branch: string; baseSha: string; workPath: string; stashTop?: string };
  worktreeResult?: WorktreeOutcome;
}

/** A top-level agent's resume state: the one `@handle` can address. */
export interface AgentTombstone extends AgentResumeState {
  handle: string;
}

/**
 * What `@handle` resolved to: an agent still in memory, or the remains of one
 * whose conversation can be reopened from disk.
 */
export type MentionResolution =
  | { kind: "live"; record: AgentRecord }
  | { kind: "tombstone"; entry: AgentTombstone };

/** Why an agent was stopped; see `AgentRecord.stopCause`. */
export type StopCause = "user" | "session-end" | "parent";

export interface AgentRecord {
  id: string;
  type: SubagentType;
  /**
   * Typeable name for the `@handle message` prompt mention, derived from the
   * agent type and numbered when siblings collide (`explore`, `explore-2`).
   * Top-level agents only — nested children are hidden from every top-level
   * surface, so nothing can address them.
   */
  handle?: string;
  /**
   * A second, memorable handle from the spawner's `name` (`@auth-audit`), drawn
   * from the same namespace as `handle` so the two can never collide. Purely
   * additive: `handle` is assigned regardless, so a named agent stays reachable
   * by its type and `@explore` never comes to mean "start another one".
   */
  alias?: string;
  /** Parent-facing reference. The internal id remains the storage and RPC key. */
  shortId?: string;
  description: string;
  status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error";
  /**
   * Why a `stopped` agent stopped: `session-end` when the parent session ended
   * under it (quit, `pi -p` exiting, SIGTERM, a session switch), so it was
   * interrupted. `parent` identifies stop_subagent. Undefined for a user's stop.
   * Cleared when the agent is resumed.
   */
  stopCause?: StopCause;
  result?: string;
  error?: string;
  toolUses: number;
  startedAt: number;
  completedAt?: number;
  session?: AgentSession;
  abortController?: AbortController;
  promise?: Promise<string>;
  /**
   * A caller is awaiting this agent inline (`spawnAndWait`) — what
   * `maxConcurrentForeground` bounds. Distinct from `isBackground === false`,
   * which says only that the agent has an inline result surface: a detached
   * cross-extension RPC spawn is foreground by that measure and yet blocks
   * nobody, so it takes no slot.
   *
   * Cleared when the inline caller stops waiting: by `sendToBackground`, or
   * when the run settles.
   */
  blocking?: boolean;
  /**
   * Removes the listener that stops this run when its caller's signal aborts.
   * At most one is armed at a time — queueing arms one, starting replaces it,
   * and `sendToBackground` takes it off.
   */
  detachParentAbort?: () => void;
  /**
   * Present only while the record is "queued": resolves when it leaves the
   * queue, started or aborted. `spawnAndWait` waits on this because a queued
   * record has no `promise` yet. Always resolves, never rejects — a rejection
   * would escape into the caller's tool `execute` and take down pi's whole
   * Promise.all tool batch.
   */
  startGate?: Promise<void>;
  /** Schedule responsible for this execution, if any. */
  scheduleJobId?: string;
  groupId?: string;
  joinMode?: JoinMode;
  /** Set when result was already consumed via get_subagent_result — suppresses completion notification. */
  resultConsumed?: boolean;
  /** Steering messages queued before the session was ready. */
  pendingSteers?: string[];
  /** Ran without extensions (`isolated`), so a reopened session does too. */
  isolated?: boolean;
  /** Caller-supplied working directory (`SpawnOptions.cwd`), if any. */
  cwd?: string;
  /**
   * The directory the agent was started from: `cwd`, else the parent session's.
   * For a worktree agent, the repo its worktree and branch belong to.
   */
  baseCwd?: string;
  /** Worktree info if the agent is running in an isolated worktree. */
  worktree?: { path: string; branch: string; baseSha: string; workPath: string; stashTop?: string };
  /** Worktree cleanup result after agent completion. */
  worktreeResult?: WorktreeOutcome;
  /** The tool_use_id from the original Agent tool call. */
  toolCallId?: string;
  /** Path to the streaming output transcript file. */
  outputFile?: string;
  /**
   * The agent's pi session file, when it was persisted (`persist_session`, or
   * the `rememberAgents` default). Captured so a mention can reopen the
   * conversation after the record itself has been evicted; undefined for an
   * in-memory session, which leaves nothing to reopen.
   */
  sessionFile?: string;
  /** Original checkpoint until a reopen acquires its session, including a canceled queue entry. */
  pendingReopen?: AgentResumeState;
  /** Cleanup function for the output file stream subscription. */
  outputCleanup?: () => void;
  /**
   * Lifetime usage breakdown, accumulated via `message_end` events. Survives
   * compaction. Total = input + output + cacheWrite (cacheRead deliberately
   * excluded — see issue #38). Initialized to zeros at spawn.
   */
  lifetimeUsage: LifetimeUsage;
  /** Number of times this agent's session has compacted. Initialized to 0 at spawn. */
  compactionCount: number;
  /**
   * Whether this agent runs in the background. Tri-state, initialized at spawn
   * from `SpawnOptions.isBackground` and flipped `false` → `true` (once, never
   * back) by `sendToBackground`: `true` = background, `false` =
   * foreground (has an inline Agent tool-result surface), `undefined` = the
   * caller never declared it (e.g. a cross-extension RPC spawn, which is detached
   * and has no inline surface). The widget's background-only filter keys off this
   * — and excludes only explicit `false`, so `undefined` agents stay visible.
   * Reliable across ALL spawn paths, unlike the UI-only `invocation` snapshot,
   * which only the Agent-tool path populates.
   */
  isBackground?: boolean;
  /**
   * Resolved spawn params, captured for UI display. Fixed at spawn time, except
   * the model and thinking level: those are rewritten from the session at the
   * start of every run, so they name what the latest run actually ran with.
   */
  invocation?: AgentInvocation;
  /**
   * Set when the model the agent file names did not resolve (missing, or
   * ambiguous) and the run used another: says what was asked for, why it was
   * not used, and what ran instead. Shown wherever the result is.
   */
  modelNote?: string;
  /**
   * The turn limit the first run enforced (undefined = unlimited). A resumed
   * run gets the same limit, counted afresh, unless its caller passes one.
   */
  maxTurns?: number;
  /** Nesting depth: top-level subagent = 1. */
  depth?: number;
  /**
   * The validated `StructuredOutput` payload, as canonical JSON.
   *
   * Set only when the spawn asked for a schema. Separate from `result` because
   * `result` is prose for a reader — previewed in the widget, written to the
   * transcript, and appended to with the worktree branch note — and JSON that
   * has been appended to no longer parses.
   */
  structuredJson?: string;
  /** Whether the child needed the extra structured-output prompt. */
  structuredRetried?: boolean;
  /** Parent agent ID for ownership-scoped nested controls. */
  parentAgentId?: string;
  /**
   * The workflow run that owns this child, when a workflow spawned it.
   *
   * Owned the same way a nested child is owned by its parent: filtered out of
   * every top-level surface, and outside the `maxConcurrent` pool. See
   * `isTopLevelAgent`.
   */
  workflowId?: string;
  /** Effective inherited nesting cap for this branch. */
  maxSubagentDepth?: number;
  /**
   * Session id of the root (main) session this branch descends from. Nested
   * spawns inherit it so their transcripts file under the same session
   * directory as their ancestors' instead of the child session's own id.
   */
  rootSessionId?: string;
  /**
   * The session this agent belongs to: the parent session's file when it was
   * spawned (undefined for a session kept only in memory). Owned children
   * inherit their root's. A background agent keeps running when the user
   * switches sessions, and its results go to this session, not the open one.
   */
  ownerSession?: string;
}

/**
 * What a session reports as its level: pi's `ThinkingLevel` plus the `"off"` a
 * model with thinking disabled reports. Display-only — spawning still takes a
 * `ThinkingLevel`, so this widening cannot leak into an invocation.
 */
export type EffectiveThinkingLevel = ThinkingLevel | "off";

export interface AgentInvocation {
  /** Short display name for tight rows, e.g. "haiku 4.5". Always set once known. */
  modelName?: string;
  /** Canonical `provider/id`, for surfaces with room to disambiguate providers. */
  modelId?: string;
  /** The level actually in effect, once a session exists to report one. */
  thinking?: EffectiveThinkingLevel;
  /**
   * What the caller asked for, kept only when they did not get it — pi clamped
   * the level to the model's capabilities, or an agent file's frontmatter
   * outranked the parameter (#182). The snapshot exists to answer "did the spawn
   * honor my instructions?" (#62), which it cannot do if the request is lost, so
   * neither `requested*` field is overwritten once set.
   */
  requestedThinking?: EffectiveThinkingLevel;
  /** The caller's `model` parameter, as written, when an agent file's pin won. */
  requestedModel?: string;
  maxTurns?: number;
  isolated?: boolean;
  inheritContext?: boolean;
  runInBackground?: boolean;
  isolation?: IsolationMode;
}

/** Details attached to custom notification messages for visual rendering. */
export interface NotificationDetails {
  id: string;
  /** Identifies this run when a resumed agent reuses its ID. */
  startedAt?: number;
  description: string;
  status: string;
  toolUses: number;
  turnCount: number;
  maxTurns?: number;
  totalTokens: number;
  /**
   * Estimated cost in USD, from pi's per-message `usage.cost.total`. Always
   * populated (0 when the model has no pricing); the renderer decides whether
   * to show it, per the `showCost` setting.
   */
  totalCost?: number;
  durationMs: number;
  outputFile?: string;
  error?: string;
  resultPreview: string;
  /** Additional agents in a group notification. */
  others?: NotificationDetails[];
}

export interface EnvInfo {
  isGitRepo: boolean;
  branch: string;
  platform: string;
}

/**
 * A subagent spawn registered to fire on a schedule.
 *
 * Stored at `<cwd>/.pi/subagent-schedules/<sessionId>.json`. Session-scoped:
 * survives `/resume` but resets on `/new`, mirroring pi-chonky-tasks.
 */
export interface ScheduledSubagent {
  id: string;
  /** Unique within store. Defaults to `description`. */
  name: string;
  description: string;
  /** Raw user input — cron expr | "+10m" | ISO | "5m". */
  schedule: string;
  scheduleType: "cron" | "once" | "interval";
  /** Computed at create time for interval/once. */
  intervalMs?: number;

  // spawn params (subset of Agent tool params; no inherit_context, no resume)
  subagent_type: SubagentType;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  isolated?: boolean;
  isolation?: IsolationMode;

  // state
  enabled: boolean;
  /** ISO timestamp. */
  createdAt: string;
  /** Last fire and its agent survive a scheduler replacement during /reload. */
  lastFiredAt?: string;
  lastAgentId?: string;
  lastRun?: string;
  lastStatus?: "success" | "error" | "running";
  /** Refreshed on every fire and on store load. */
  nextRun?: string;
  runCount: number;
}

export interface ScheduleStoreData {
  /** For future migrations. */
  version: 1;
  jobs: ScheduledSubagent[];
}
