/**
 * agent-widget.ts — Persistent widget showing running/completed agents above the editor.
 *
 * Displays a tree of agents with animated spinners, live stats, and activity descriptions.
 * Uses the callback form of setWidget for themed rendering.
 */

import { truncateToWidth } from "@earendil-works/pi-tui";
import { renderAgentName } from "../agent-color.js";
import { type AgentManager, isTopLevelAgent } from "../agent-manager.js";
import { getConfig } from "../agent-types.js";
import type { AgentInvocation, SubagentType, WidgetMode } from "../types.js";
import { type EventedSessionLike, getCachedSessionContextPercent, getLifetimeCost, getLifetimeTotal, type LifetimeUsage } from "../usage.js";
import { RefreshTicker } from "./refresh-ticker.js";
import { sanitizeTerminalLine } from "./terminal-text.js";

// ---- Constants ----

/** Maximum number of rendered lines before overflow collapse kicks in. */
const MAX_WIDGET_LINES = 12;

/** The refresh tick while an agent runs or waits. */
const TICK_MS = 80;

/**
 * How often the spinner and the running clocks move when nothing else on the
 * screen does: every third tick. Each widget redraw is a whole TUI frame,
 * whose cost grows with the length of the main session.
 */
const IDLE_CLOCK_MS = 3 * TICK_MS;

/** Braille spinner frames for animated running indicator. */
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Statuses that indicate an error/non-success outcome (used for linger behavior and icon rendering). */
export const ERROR_STATUSES = new Set(["error", "aborted", "steered", "stopped"]);

/** Tool name → human-readable action for activity descriptions. */
const TOOL_DISPLAY: Record<string, string> = {
  read: "reading",
  bash: "running command",
  edit: "editing",
  write: "writing",
  grep: "searching",
  find: "finding files",
  ls: "listing",
};

// ---- Types ----

export type Theme = {
  fg(color: string, text: string): string;
  bold(text: string): string;
};

export type UICtx = {
  setStatus(key: string, text: string | undefined): void;
  setWidget(
    key: string,
    content: undefined | ((tui: any, theme: Theme) => { render(): string[]; invalidate(): void }),
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
};

/** Per-agent live activity state. */
export interface AgentActivity {
  activeTools: Map<string, string>;
  toolUses: number;
  responseText: string;
  session?: EventedSessionLike;
  /** Current turn count. */
  turnCount: number;
  /** Effective max turns for this agent (undefined = unlimited). */
  maxTurns?: number;
}

/** Metadata attached to Agent tool results for custom rendering. */
export interface AgentDetails {
  displayName: string;
  description: string;
  subagentType: string;
  toolUses: number;
  tokens: string;
  durationMs: number;
  status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error" | "background";
  /** Human-readable description of what the agent is currently doing. */
  activity?: string;
  /** Current spinner frame index (for animated running indicator). */
  spinnerFrame?: number;
  /** Show the background-key hint on this running foreground call's row — one row per batch. */
  backgroundHint?: boolean;
  /** Short label for the model the run used, e.g. "haiku 4.5". */
  modelName?: string;
  /** Notable config tags (e.g. ["thinking: high", "isolated"]). */
  tags?: string[];
  /** Current turn count. */
  turnCount?: number;
  /** Effective max turns (undefined = unlimited). */
  maxTurns?: number;
  /** Estimated cost in USD; 0 when the model has no pricing data. */
  cost?: number;
  agentId?: string;
  error?: string;
}

// ---- Formatting helpers ----

const styleStartCache = new WeakMap<Theme, Map<string, string>>();

/** Apply foreground styling while restoring it after nested foreground/full ANSI resets. */
export function fgPreservingNestedStyles(theme: Theme, color: string, text: string): string {
  if (!text.includes("\u001b")) return theme.fg(color, text);
  let byColor = styleStartCache.get(theme);
  if (!byColor) {
    byColor = new Map();
    styleStartCache.set(theme, byColor);
  }
  let styleStart = byColor.get(color);
  if (styleStart === undefined) {
    styleStart = theme.fg(color, "").replace(/\u001b\[(?:0|39)m/g, "");
    byColor.set(color, styleStart);
  }
  return theme.fg(color, text.replace(/\u001b\[(?:0|39)m/g, reset => `${reset}${styleStart}`));
}

/** Format a token count compactly: "33.8k token", "1.2M token". */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
  return `${count} token`;
}

/**
 * Format a cost as `~$0.0042`, or "" when there is nothing to show.
 *
 * The tilde is load-bearing: this is pi's own estimate from the model's listed
 * rates, not a billed figure, and the surfaces that print it sit next to token
 * counts that ARE exact.
 *
 * Nothing is printed for zero, which is also what a model with no pricing data
 * reports: `$0.00` beside a local model's tokens would claim its cost was
 * measured and found to be nothing, rather than never measured at all. For the
 * same reason a real cost too small for four decimals reads `<$0.0001` — it was
 * measured, and rounding it to `~$0.0000` would say the opposite.
 */
export function formatCost(cost: number): string {
  if (!(cost > 0)) return "";                     // also catches NaN
  if (cost < 0.0001) return "<$0.0001";
  if (cost >= 1) return `~$${cost.toFixed(2)}`;
  // Under a dollar: cents at minimum, four decimals at most, nothing trailing.
  // Most single runs land between a tenth of a cent and a dime, where rounding
  // to cents would collapse a 4x difference in spend into the same figure.
  const rounded = Number(cost.toFixed(4));
  const decimals = (String(rounded).split(".")[1] ?? "").length;
  return `~$${rounded.toFixed(Math.max(2, decimals))}`;
}

/**
 * Token count with optional context-fill % and compaction-count annotations.
 * Thresholds for percent: <70% dim, 70–85% warning, ≥85% error.
 * Compaction count rendered as `⇊N` in dim.
 *
 *   "12.3k token"               — no annotations
 *   "12.3k token (45%)"         — percent only
 *   "12.3k token (⇊2)"          — compactions only (e.g. right after compact)
 *   "12.3k token (45% · ⇊2)"    — both
 */
export function formatSessionTokens(
  tokens: number,
  percent: number | null,
  theme: Theme,
  compactions = 0,
): string {
  const tokenStr = formatTokens(tokens);
  const annot: string[] = [];
  if (percent !== null) {
    const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
    annot.push(theme.fg(color, `${Math.round(percent)}%`));
  }
  if (compactions > 0) {
    annot.push(theme.fg("dim", `⇊${compactions}`));
  }
  if (annot.length === 0) return tokenStr;
  return `${tokenStr} (${annot.join(" · ")})`;
}

/** Format turn count with optional max limit: "↻5≤30" or "↻5". */
export function formatTurns(turnCount: number, maxTurns?: number | null): string {
  return maxTurns != null ? `↻${turnCount}≤${maxTurns}` : `↻${turnCount}`;
}

/** Format milliseconds as human-readable duration. */
export function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Format duration from start/completed timestamps. */
export function formatDuration(startedAt: number, completedAt?: number): string {
  if (completedAt) return formatMs(completedAt - startedAt);
  return `${formatMs(Date.now() - startedAt)} (running)`;
}

/** Get display name for any agent type (built-in or custom). */
export function getDisplayName(type: SubagentType): string {
  return getConfig(type).displayName;
}

/** Short label for prompt mode: "twin" for append, nothing for replace (the default). */
export function getPromptModeLabel(type: SubagentType): string | undefined {
  const config = getConfig(type);
  return config.promptMode === "append" ? "twin" : undefined;
}

/**
 * Mode label is not included — callers add it where they want it.
 *
 * Both model forms come back so each surface can pick by width; the
 * "(asked X)" annotation is applied here rather than by callers, so a value the
 * spawn did not honor cannot be rendered as though it had been (#182).
 */
export function buildInvocationTags(
  invocation: AgentInvocation | undefined,
): { modelName?: string; modelId?: string; tags: string[] } {
  const tags: string[] = [];
  if (!invocation) return { tags };
  const asked = (value: string | undefined, requested: string | undefined): string | undefined =>
    value && requested && requested !== value ? `${value} (asked ${requested})` : value;
  const thinking = asked(invocation.thinking, invocation.requestedThinking);
  if (thinking) tags.push(`thinking: ${thinking}`);
  if (invocation.isolated) tags.push("isolated");
  if (invocation.isolation === "worktree") tags.push("worktree");
  if (invocation.inheritContext) tags.push("inherit context");
  if (invocation.runInBackground) tags.push("background");
  if (invocation.maxTurns != null) tags.push(`max turns: ${invocation.maxTurns}`);
  return {
    modelName: asked(invocation.modelName, invocation.requestedModel),
    modelId: asked(invocation.modelId, invocation.requestedModel),
    tags,
  };
}

const FIRST_NON_SPACE = /\S/g;

/**
 * Truncate text to a single line, max `len` chars, reading only about `len`
 * characters past the first non-blank one.
 */
export function truncateLine(text: string, len = 60): string {
  // The first non-whitespace character starts the first non-blank line:
  // everything before it, newlines included, is whitespace.
  FIRST_NON_SPACE.lastIndex = 0;
  const first = FIRST_NON_SPACE.exec(text);
  if (!first) return "";
  const window = text.slice(first.index, first.index + len + 1);
  const newline = window.indexOf("\n");
  if (newline >= 0) return window.slice(0, newline).trim(); // the line ends within len chars
  if (window.length <= len) return window.trim(); // the text ends within len chars
  // The line runs past len. If char len+1 is not whitespace the trimmed line
  // is longer than len, so the cut is the first len chars. Otherwise scan only
  // to the end of this first line (never splitting the rest of the message).
  if (/\S/.test(window[len])) return window.slice(0, len) + "…";
  const lineEnd = text.indexOf("\n", first.index + len);
  const restEnd = lineEnd >= 0 ? lineEnd : text.length;
  for (let i = first.index + len; i < restEnd; i++) {
    const c = text.charCodeAt(i);
    if (c > 32 && c !== 0xa0 && c !== 0xfeff) {
      return window.slice(0, len) + "…";
    }
  }
  return window.slice(0, len).trim();
}

/** Build a human-readable activity string from currently-running tools or response text. */
export function describeActivity(activeTools: Map<string, string>, responseText?: string): string {
  if (activeTools.size === 1) {
    const toolName = activeTools.values().next().value as string;
    return `${TOOL_DISPLAY[toolName] ?? toolName}…`;
  }
  if (activeTools.size > 1) {
    const groups = new Map<string, number>();
    for (const toolName of activeTools.values()) {
      const action = TOOL_DISPLAY[toolName] ?? toolName;
      groups.set(action, (groups.get(action) ?? 0) + 1);
    }

    const parts: string[] = [];
    for (const [action, count] of groups) {
      if (count > 1) {
        parts.push(`${action} ${count} ${action === "searching" ? "patterns" : "files"}`);
      } else {
        parts.push(action);
      }
    }
    return parts.join(", ") + "…";
  }

  // No tools active — show truncated response text if available (never .trim() the whole rope)
  if (responseText) {
    // Cleaned after the cut, so only the preview is scanned, never the whole reply.
    const preview = sanitizeTerminalLine(truncateLine(responseText));
    if (preview) return preview;
  }

  return "thinking…";
}

// ---- Widget manager ----

export class AgentWidget {
  private uiCtx: UICtx | undefined;
  private widgetFrame = 0;
  /** Tracks how many turns each finished agent has survived. Key: agent ID, Value: turns since finished. */
  private finishedTurnAge = new Map<string, number>();
  /** How many extra turns errors/aborted agents linger (completed agents clear after 1 turn). */
  private static readonly ERROR_LINGER_TURNS = 2;
  /**
   * How long a finished row lingers when the parent makes no tool call. Turns
   * only advance on the parent's tool calls, so without this a completion the
   * model answers in plain text stays on screen until some later tool call.
   * Errors linger twice as long, mirroring the turn rule.
   */
  private static readonly FINISHED_LINGER_MS = 30_000;
  private static readonly ERROR_LINGER_MS = 60_000;
  /** One-shot timer that re-runs update() when the next finished row expires. */
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;

  /** Whether the widget callback is currently registered with the TUI. */
  private widgetRegistered = false;
  /** When true (RPC mode), publish only the lightweight status bar count and skip widget/ticker work. */
  private statusOnly = false;
  /** Cached TUI reference from widget factory callback, used for requestRender(). */
  private tui: any | undefined;
  /** Last status bar text, used to avoid redundant setStatus calls. */
  private lastStatusText: string | undefined;
  /** The last frame, reused until update() or a width/theme change. */
  private frameCache: { width: number; theme: Theme; lines: string[] } | undefined;
  /** Theme from the widget factory, to build a frame before the TUI asks for one. */
  private theme: Theme | undefined;
  /** The lines last handed to the TUI: returned by render(), or built for a requested frame. */
  private lastSent: string[] | undefined;
  /**
   * The time the running rows' elapsed counters show. It moves with the
   * spinner (see advanceClock()), so a tick that moves neither changes no text.
   */
  private clockAt = 0;
  /** A frame this widget requested has not been rendered yet. */
  private ownFramePending = false;
  /** Renders since the last tick that this widget did not request: the TUI is drawing anyway. */
  private foreignRenders = 0;

  constructor(
    private manager: AgentManager,
    private agentActivity: Map<string, AgentActivity>,
    /**
     * Read live at render time. Selects which agents the widget shows — see
     * `WidgetMode`. Defaults to `"all"` when a caller supplies no policy; the
     * extension supplies one defaulting to `"background"`.
     */
    private mode: () => WidgetMode = () => "all",
    /**
     * Read live at render time, like `mode`. Whether running agents show an
     * estimated cost beside their token count. Defaults to off — the extension
     * supplies the user's `showCost` setting.
     */
    private showCost: () => boolean = () => false,
    /**
     * Read live at render time, like `mode`. Whether running agents name the
     * model driving them and the thinking level it is running at. Defaults to
     * off — the extension supplies the user's `showModel` setting — because the
     * row is already dense and the same pair is on the tool result and in the
     * conversation viewer unconditionally.
     */
    private showModel: () => boolean = () => false,
    /**
     * The clock the 80 ms refresh runs on. The extension shares one with the
     * fleet list and the inline foreground spinners, so their redraws land on
     * the same frame. Defaults to a private one.
     */
    private ticker: RefreshTicker = new RefreshTicker(),
  ) {}

  /**
   * Agents eligible for the widget, per the current `WidgetMode`:
   *   - `off`: none (the widget's existing empty-state path hides it entirely).
   *   - `background`: drop only agents *known* to be foreground
   *     (`isBackground === false`); keep everything else — background, queued,
   *     scheduled, or RPC-spawned (`undefined`). Keying off the `isBackground`
   *     record flag rather than the UI-only `invocation` snapshot (which only the
   *     Agent-tool path sets), and excluding rather than allow-listing, means
   *     only proven-foreground runs drop out — nothing else silently vanishes.
   *   - `all`: every agent.
   */
  private widgetAgents() {
    const mode = this.mode();
    if (mode === "off") return [];
    type ListedAgent = ReturnType<AgentManager["listAgents"]>[number];
    const list = (this.manager as { listAgentsReadonly?: () => readonly ListedAgent[] }).listAgentsReadonly?.() ?? this.manager.listAgents();
    const out: ListedAgent[] = [];
    const backgroundOnly = mode === "background";
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!isTopLevelAgent(a)) continue;
      if (backgroundOnly && a.isBackground === false) continue;
      out.push(a);
    }
    return out;
  }

  /** Set the UI context (grabbed from first tool execution). */
  /** Read agents from this manager from now on: one adopted across a session switch (session-handoff.ts). */
  setManager(manager: AgentManager): void {
    this.manager = manager;
    this.update();
  }

  setUICtx(ctx: UICtx, options?: { statusOnly?: boolean }) {
    const nextStatusOnly = options?.statusOnly === true;
    if (ctx !== this.uiCtx) {
      // UICtx changed — the widget registered on the old context is gone.
      // Force re-registration on next update().
      this.uiCtx = ctx;
      this.statusOnly = nextStatusOnly;
      this.frameCache = undefined;
      this.widgetRegistered = false;
      this.tui = undefined;
      this.theme = undefined;
      this.lastSent = undefined;
      this.lastStatusText = undefined;
      if (this.statusOnly) {
        this.ticker.delete(this);
        this.clearExpiryTimer();
      }
    } else if (nextStatusOnly !== this.statusOnly) {
      this.statusOnly = nextStatusOnly;
      if (this.statusOnly) {
        this.ticker.delete(this);
        this.clearExpiryTimer();
        if (this.widgetRegistered) {
          this.uiCtx.setWidget("agents", undefined);
          this.widgetRegistered = false;
          this.tui = undefined;
          this.theme = undefined;
        }
      }
    }
  }

  /**
   * Called on each new turn (tool_execution_start).
   * Ages finished agents and clears those that have lingered long enough.
   */
  onTurnStart() {
    if (this.finishedTurnAge.size === 0 && !this.widgetRegistered) return;
    // Age all finished agents
    for (const [id, age] of this.finishedTurnAge) {
      this.finishedTurnAge.set(id, age + 1);
    }
    // Trigger a widget refresh (will filter out expired agents)
    this.update();
  }

  /** Ensure the widget update timer is running. */
  ensureTimer() {
    if (!this.ticker.has(this)) this.ticker.set(this, TICK_MS, () => this.tick());
  }

  /**
   * The refresh tick. It builds the lines as every update() does, but asks the
   * TUI for a frame only when they differ from the ones it shows.
   *
   * If the TUI drew a frame of its own since the last tick (the main agent
   * streaming, Pi's working indicator, a key press), the spinner and the
   * elapsed counters move as on every tick before, and no frame is requested:
   * the TUI's next frame shows them, or the next tick asks for one if it did
   * not come. Otherwise they move every IDLE_CLOCK_MS, and any other change
   * (activity, counts, rows) is drawn on the next tick.
   */
  private tick() {
    const drawing = this.foreignRenders > 0;
    this.foreignRenders = 0;
    this.update(drawing || Date.now() - this.clockAt + TICK_MS / 2 >= IDLE_CLOCK_MS, !drawing);
  }

  /** Move the spinner one frame and the elapsed counters to now. */
  private advanceClock() {
    this.widgetFrame++;
    this.clockAt = Date.now();
  }

  /** When a finished agent's row expires by time. */
  private static finishedExpiry(status: string, completedAt: number): number {
    return completedAt + (ERROR_STATUSES.has(status) ? AgentWidget.ERROR_LINGER_MS : AgentWidget.FINISHED_LINGER_MS);
  }

  /** Check if a finished agent should still be shown in the widget. */
  private shouldShowFinished(agentId: string, status: string, completedAt: number, now = Date.now()): boolean {
    const age = this.finishedTurnAge.get(agentId) ?? 0;
    const maxAge = ERROR_STATUSES.has(status) ? AgentWidget.ERROR_LINGER_TURNS : 1;
    return age < maxAge && now < AgentWidget.finishedExpiry(status, completedAt);
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer) { clearTimeout(this.expiryTimer); this.expiryTimer = undefined; }
  }

  /** Record an agent as finished (call when agent completes). */
  markFinished(agentId: string) {
    this.frameCache = undefined;
    if (!this.finishedTurnAge.has(agentId)) {
      this.finishedTurnAge.set(agentId, 0);
    }
  }

  /**
   * Drop an agent's finished-age (call when a settled agent starts running
   * again, i.e. a background resume). markFinished only seeds an age it has not
   * seen before, so a resumed agent would otherwise keep the age from its
   * previous run — already past the linger limit, hiding the new run's
   * completion line entirely.
   */
  markRunning(agentId: string) {
    this.frameCache = undefined;
    this.finishedTurnAge.delete(agentId);
  }

  /** Render a finished agent line. */
  private renderFinishedLine(a: { id: string; type: SubagentType; status: string; description: string; toolUses: number; startedAt: number; completedAt?: number; error?: string; lifetimeUsage?: LifetimeUsage }, theme: Theme): string {
    const modeLabel = getPromptModeLabel(a.type);
    const duration = formatMs((a.completedAt ?? Date.now()) - a.startedAt);

    let icon: string;
    let statusText: string;
    if (a.status === "completed") {
      icon = theme.fg("success", "✓");
      statusText = "";
    } else if (a.status === "steered") {
      icon = theme.fg("warning", "✓");
      statusText = theme.fg("warning", " (turn limit)");
    } else if (a.status === "stopped") {
      icon = theme.fg("dim", "■");
      statusText = theme.fg("dim", " stopped");
    } else if (a.status === "error") {
      icon = theme.fg("error", "✗");
      const errMsg = a.error ? `: ${sanitizeTerminalLine(a.error).slice(0, 60)}` : "";
      statusText = theme.fg("error", ` error${errMsg}`);
    } else {
      // aborted
      icon = theme.fg("error", "✗");
      statusText = theme.fg("warning", " aborted");
    }

    const parts: string[] = [];
    const activity = this.agentActivity.get(a.id);
    if (activity) parts.push(formatTurns(activity.turnCount, activity.maxTurns));
    if (a.toolUses > 0) parts.push(`${a.toolUses} tool use${a.toolUses === 1 ? "" : "s"}`);
    // From the record, not the activity tracker: that entry is deleted the
    // moment an agent finishes, and "what did it cost" is a question asked
    // about finished agents.
    const costText = this.showCost() ? formatCost(getLifetimeCost(a.lifetimeUsage)) : "";
    if (costText) parts.push(costText);
    parts.push(duration);

    const modeTag = modeLabel ? ` ${theme.fg("dim", `(${modeLabel})`)}` : "";
    return `${icon} ${renderAgentName(a.type, theme, { fallbackColor: "dim" })}${modeTag}  ${theme.fg("dim", sanitizeTerminalLine(a.description))} ${theme.fg("dim", "·")} ${theme.fg("dim", parts.join(" · "))}${statusText}`;
  }

  /** Format one running agent as its two lines: header and activity. */
  private renderRunningLines(a: ReturnType<AgentWidget["widgetAgents"]>[number], theme: Theme, frame: string, truncate: (line: string) => string): [string, string] {
    const modeLabel = getPromptModeLabel(a.type);
    const modeTag = modeLabel ? ` ${theme.fg("dim", `(${modeLabel})`)}` : "";
    const elapsed = formatMs(Math.max(0, this.clockAt - a.startedAt));

    const bg = this.agentActivity.get(a.id);
    const toolUses = bg?.toolUses ?? a.toolUses;
    // Spend comes from the record, never from the activity tracker: the record
    // is the one that survives the agent finishing, and the one nested-tools
    // folds a hidden child's spend into. Reading the tracker while an agent
    // runs and the record once it stops made the figure jump at completion.
    const tokens = getLifetimeTotal(a.lifetimeUsage);
    const tokenText = tokens > 0
      ? formatSessionTokens(tokens, getCachedSessionContextPercent(bg?.session), theme, a.compactionCount)
      : "";
    const costText = this.showCost() ? formatCost(getLifetimeCost(a.lifetimeUsage)) : "";

    const parts: string[] = [];
    if (this.showModel()) {
      // Leading, and paired: a thinking level means nothing without the model
      // it applies to. The tag is taken from buildInvocationTags rather than
      // rebuilt so the "(asked X)" annotation survives.
      const { modelName, tags } = buildInvocationTags(a.invocation);
      if (modelName) parts.push(modelName);
      const thinkingTag = tags.find(tag => tag.startsWith("thinking: "));
      if (thinkingTag) parts.push(thinkingTag);
    }
    if (bg) parts.push(formatTurns(bg.turnCount, bg.maxTurns));
    if (toolUses > 0) parts.push(`${toolUses} tool use${toolUses === 1 ? "" : "s"}`);
    if (tokenText) parts.push(tokenText);
    if (costText) parts.push(costText);
    parts.push(elapsed);
    const statsText = parts.join(" · ");

    const activity = bg ? describeActivity(bg.activeTools, bg.responseText) : "thinking…";

    return [
      truncate(theme.fg("dim", "├─") + ` ${theme.fg("accent", frame)} ${renderAgentName(a.type, theme, { bold: true })}${modeTag}  ${theme.fg("muted", sanitizeTerminalLine(a.description))} ${theme.fg("dim", "·")} ${fgPreservingNestedStyles(theme, "dim", statsText)}`),
      truncate(theme.fg("dim", "│  ") + theme.fg("dim", `  ⎿  ${activity}`)),
    ];
  }

  /**
   * Render the widget content. Called from the registered widget's render() callback,
   * reading live state each time instead of capturing it in a closure.
   *
   * The frame is cached until the next update() (the 80 ms tick, or a status
   * change), a width change, or a new theme: pi renders on every keystroke and
   * every streamed token of the parent, and between ticks nothing here moves.
   */
  private renderWidget(tui: any, theme: Theme): string[] {
    if (this.ownFramePending) this.ownFramePending = false;
    else this.foreignRenders++;
    const lines = this.cachedLines(tui.terminal.columns, theme);
    this.lastSent = lines;
    return lines.slice();
  }

  private cachedLines(w: number, theme: Theme, precomputedAgents?: ReturnType<AgentWidget["widgetAgents"]>): string[] {
    const cached = this.frameCache;
    if (cached && cached.width === w && cached.theme === theme) return cached.lines;
    const lines = this.buildWidgetLines(w, theme, precomputedAgents);
    this.frameCache = { width: w, theme, lines };
    return lines;
  }

  /** Rebuild the lines and, if `request`, ask for a frame when they differ from the ones the TUI has. */
  private refresh(advance: boolean, request: boolean, precomputedAgents?: ReturnType<AgentWidget["widgetAgents"]>) {
    const tui = this.tui;
    const theme = this.theme;
    if (!tui || !theme) return;
    if (advance) this.advanceClock();
    // When the TUI is already drawing on its own (`!request`), defer line
    // formatting until `renderWidget()` is actually called by the TUI.
    if (!request) return;
    const lines = this.cachedLines(tui.terminal.columns, theme, precomputedAgents);
    if (sameLines(lines, this.lastSent)) return;
    this.lastSent = lines;
    this.ownFramePending = true;
    tui.requestRender();
  }

  private buildWidgetLines(w: number, theme: Theme, precomputedAgents?: ReturnType<AgentWidget["widgetAgents"]>): string[] {
    const allAgents = precomputedAgents ?? this.widgetAgents();
    const running = allAgents.filter(a => a.status === "running");
    const queuedCount = allAgents.reduce((n, a) => a.status === "queued" ? n + 1 : n, 0);
    const finished = allAgents.filter(a =>
      a.status !== "running" && a.status !== "queued" && a.completedAt
      && this.shouldShowFinished(a.id, a.status, a.completedAt),
    );

    const hasActive = running.length > 0 || queuedCount > 0;
    const hasFinished = finished.length > 0;

    // Nothing to show — return empty (widget will be unregistered by update())
    if (!hasActive && !hasFinished) return [];

    const truncate = (line: string) => truncateToWidth(line, w);
    const headingColor = hasActive ? "accent" : "dim";
    const headingIcon = hasActive ? "●" : "○";
    const frame = SPINNER[this.widgetFrame % SPINNER.length];

    // Each running agent = 2 lines (header + activity), finished = 1 line, queued = 1 line.
    // The layout is decided from the counts first, so only the rows that are
    // shown get formatted — with 100 running agents, 5 of them.
    const finishedLine = (a: (typeof finished)[number]) =>
      truncate(theme.fg("dim", "├─") + " " + this.renderFinishedLine(a, theme));
    const queuedLine = () =>
      truncate(theme.fg("dim", "├─") + ` ${theme.fg("muted", "◦")} ${theme.fg("dim", `${queuedCount} queued`)}`);

    // Assemble with overflow cap (heading + overflow indicator = 2 reserved lines).
    const maxBody = MAX_WIDGET_LINES - 1; // heading takes 1 line
    const hasQueued = queuedCount > 0;
    const totalBody = finished.length + running.length * 2 + (hasQueued ? 1 : 0);

    const lines: string[] = [truncate(theme.fg(headingColor, headingIcon) + " " + theme.fg(headingColor, "Agents"))];

    if (totalBody <= maxBody) {
      // Everything fits — add all lines and fix up connectors for the last item.
      for (const a of finished) lines.push(finishedLine(a));
      for (const a of running) lines.push(...this.renderRunningLines(a, theme, frame, truncate));
      if (hasQueued) lines.push(queuedLine());

      // Fix last connector: swap ├─ → └─ and │ → space for activity lines.
      if (lines.length > 1) {
        const last = lines.length - 1;
        lines[last] = lines[last].replace("├─", "└─");
        // If last item is a running agent activity line, fix indent of that line
        // and fix the header line above it.
        if (running.length > 0 && !hasQueued) {
          // The last two lines are the last running agent's header + activity.
          if (last >= 2) {
            lines[last - 1] = lines[last - 1].replace("├─", "└─");
            lines[last] = lines[last].replace("│  ", "   ");
          }
        }
      }
    } else {
      // Overflow — prioritize: running > queued > finished.
      // Reserve 1 line for overflow indicator.
      let budget = maxBody - 1;

      // Reserve the queued line's row up front. It is a single summary of N
      // waiting agents, so it cannot be folded into the "+N more" count (which
      // is denominated in agents) without either under-reporting it as 1 or
      // inflating the total with agents that were never getting their own rows.
      // Reserving costs at most one running agent — which IS counted below —
      // and makes the drop unreachable. It matters most exactly when it used to
      // vanish: the pool is saturated and the queue is what the user needs to see.
      if (hasQueued) budget--;

      // 1. Running agents (2 lines each)
      const shownRunning = Math.min(running.length, Math.floor(budget / 2));
      for (let i = 0; i < shownRunning; i++) lines.push(...this.renderRunningLines(running[i], theme, frame, truncate));
      budget -= shownRunning * 2;
      const hiddenRunning = running.length - shownRunning;

      // 2. Queued line (always fits — its row was reserved above)
      if (hasQueued) lines.push(queuedLine());

      // 3. Finished agents
      const shownFinished = Math.min(finished.length, budget);
      for (let i = 0; i < shownFinished; i++) lines.push(finishedLine(finished[i]));
      const hiddenFinished = finished.length - shownFinished;

      // Overflow summary
      const overflowParts: string[] = [];
      if (hiddenRunning > 0) overflowParts.push(`${hiddenRunning} running`);
      if (hiddenFinished > 0) overflowParts.push(`${hiddenFinished} finished`);
      const overflowText = overflowParts.join(", ");
      lines.push(truncate(theme.fg("dim", "└─") + ` ${theme.fg("dim", `+${hiddenRunning + hiddenFinished} more (${overflowText})`)}`)
      );
    }

    return lines;
  }

  /**
   * Refresh the widget after a change. From the tick, `advance` false keeps the
   * spinner and the elapsed counters where they are, and `request` false leaves
   * the frame to the TUI.
   */
  update(advance = true, request = true) {
    this.frameCache = undefined;
    if (!this.uiCtx) return;
    if (this.statusOnly) {
      let runningCount = 0;
      let queuedCount = 0;
      for (const a of this.widgetAgents()) {
        if (a.status === "running") runningCount++;
        else if (a.status === "queued") queuedCount++;
      }
      let newStatusText: string | undefined;
      if (runningCount > 0 || queuedCount > 0) {
        const statusParts: string[] = [];
        if (runningCount > 0) statusParts.push(`${runningCount} running`);
        if (queuedCount > 0) statusParts.push(`${queuedCount} queued`);
        const total = runningCount + queuedCount;
        newStatusText = `${statusParts.join(", ")} agent${total === 1 ? "" : "s"}`;
      }
      if (newStatusText !== this.lastStatusText) {
        this.uiCtx.setStatus("subagents", newStatusText);
        this.lastStatusText = newStatusText;
      }
      return;
    }
    const allAgents = this.widgetAgents();

    // Lightweight existence checks — full categorization happens in renderWidget()
    const now = Date.now();
    let runningCount = 0;
    let queuedCount = 0;
    let hasFinished = false;
    let nextExpiry = Infinity;
    for (const a of allAgents) {
      if (a.status === "running") { runningCount++; }
      else if (a.status === "queued") { queuedCount++; }
      else if (a.completedAt && this.shouldShowFinished(a.id, a.status, a.completedAt, now)) {
        hasFinished = true;
        nextExpiry = Math.min(nextExpiry, AgentWidget.finishedExpiry(a.status, a.completedAt));
      }
    }
    const hasActive = runningCount > 0 || queuedCount > 0;

    // The 80 ms tick exists for the spinner and the running clocks. Finished
    // rows are static, so with nothing running or queued the timer stops and
    // the only scheduled work is dropping the next row when it expires.
    this.clearExpiryTimer();
    if (hasActive) {
      this.ensureTimer();
    } else {
      this.ticker.delete(this);
      if (hasFinished) {
        this.expiryTimer = setTimeout(() => { this.expiryTimer = undefined; this.update(); }, Math.max(0, nextExpiry - now));
        this.expiryTimer.unref?.();
      }
    }

    // Nothing to show — clear widget
    if (!hasActive && !hasFinished) {
      if (this.widgetRegistered) {
        this.uiCtx.setWidget("agents", undefined);
        this.widgetRegistered = false;
        this.tui = undefined;
      }
      if (this.lastStatusText !== undefined) {
        this.uiCtx.setStatus("subagents", undefined);
        this.lastStatusText = undefined;
      }
      // Clean up stale entries
      for (const [id] of this.finishedTurnAge) {
        if (!allAgents.some(a => a.id === id)) this.finishedTurnAge.delete(id);
      }
      return;
    }

    // Status bar — only call setStatus when the text actually changes
    let newStatusText: string | undefined;
    if (hasActive) {
      const statusParts: string[] = [];
      if (runningCount > 0) statusParts.push(`${runningCount} running`);
      if (queuedCount > 0) statusParts.push(`${queuedCount} queued`);
      const total = runningCount + queuedCount;
      newStatusText = `${statusParts.join(", ")} agent${total === 1 ? "" : "s"}`;
    }
    if (newStatusText !== this.lastStatusText) {
      this.uiCtx.setStatus("subagents", newStatusText);
      this.lastStatusText = newStatusText;
    }

    // Register widget callback once; subsequent updates use requestRender()
    // which re-invokes render() without replacing the component (avoids layout thrashing).
    if (!this.widgetRegistered) {
      this.advanceClock();
      this.lastSent = undefined;
      this.ownFramePending = true; // pi draws a new widget at once
      this.uiCtx.setWidget("agents", (tui, theme) => {
        this.tui = tui;
        this.theme = theme;
        return {
          render: () => this.renderWidget(tui, theme),
          invalidate: () => {
            // Theme changed — force re-registration so factory captures fresh theme.
            this.widgetRegistered = false;
            this.tui = undefined;
            this.theme = undefined;
          },
        };
      }, { placement: "aboveEditor" });
      this.widgetRegistered = true;
    } else {
      // Widget already registered — re-render the existing component if its lines changed.
      this.refresh(advance, request, allAgents);
    }
    if (this.finishedTurnAge.size > allAgents.length + 16) {
      const liveIds = new Set(allAgents.map(a => a.id));
      for (const id of this.finishedTurnAge.keys()) {
        if (!liveIds.has(id)) this.finishedTurnAge.delete(id);
      }
    }
  }

  dispose() {
    this.ticker.delete(this);
    this.clearExpiryTimer();
    if (this.uiCtx) {
      if (this.widgetRegistered) this.uiCtx.setWidget("agents", undefined);
      if (this.lastStatusText !== undefined) this.uiCtx.setStatus("subagents", undefined);
    }
    this.widgetRegistered = false;
    this.tui = undefined;
    this.theme = undefined;
    this.lastSent = undefined;
    this.lastStatusText = undefined;
  }
}

function sameLines(a: readonly string[], b: readonly string[] | undefined): boolean {
  if (!b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
