import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentConfig, IsolationMode, JoinMode, ThinkingLevel } from "./types.js";

/**
 * The model-facing `isolation` parameter, shared by the `Agent` tool and the
 * nested delegation tool so the two cannot drift.
 *
 * Shape matters more than wording here. As a single-value optional literal,
 * models that fill every optional parameter — the transcript on #231 shows one
 * emitting `resume: ""`, `schedule: ""` and `model: "default"` alongside it —
 * had only `"worktree"` available to fill it with, and kept spawning worktrees
 * across three turns while their own reasoning said to omit the field. Every
 * other optional parameter has an inert filler; this one did not. `"off"` is
 * listed first and described as the default so the harmless value is the
 * obvious one to reach for.
 *
 * The wording tracks Claude Code's own `isolation` parameter, whose phrasing
 * models have the most exposure to: one description on the enum rather than
 * per-value ones, opening "Isolation mode.", then a sentence per value in
 * schema order, each with its caveats in a trailing parenthetical. Two clauses
 * are ours, because our shape is not theirs — `"off"` has no counterpart there
 * (their enum is `worktree | remote`, so both of their values do something),
 * and neither does the uncommitted-work warning, which is the specific trap
 * #231 fell into. Deliberately absent is any "only use a worktree when…"
 * restriction: Claude Code's `Agent` tool states the capability and stops, and
 * a second legal value is what lets a model decline one, not being told to.
 *
 * Serialized as a plain string enum (pi-ai's `StringEnum`), not a union of
 * literals. `Type.Union` of `Type.Literal`s becomes an `anyOf` of `const`
 * branches, which pi's own extension guide flags as not working with Google. In
 * #467 a relay in front of Gemini rejected it with a 400 once a top-level `type`
 * sat beside that `anyOf`; since the tool definition goes out with every
 * request, every turn failed. `{ type: "string", enum }` passed.
 */
const isolationParamShape = {
  isolation: Type.Optional(
    StringEnum(["off", "worktree"] as const, {
      description:
        'Isolation mode. Default "off". "off" runs the agent in the current checkout, the same as omitting the field. "worktree" creates a temporary git worktree so the agent works on an isolated copy of the repo (a copy cannot see uncommitted or staged changes in the main checkout).',
    }),
  ),
};

/**
 * Build the `isolation` parameter for a tool schema, or nothing when the
 * project disabled worktrees (`worktreeIsolation: false`).
 *
 * Dropping the field beats accepting it and quietly downgrading. The setting is
 * for a project whose model passes `"worktree"` on *every* call, so a
 * per-result "isolation was disabled" note would be noise on every result and
 * would keep raising the salience of a capability that isn't there. With no
 * field there is nothing to pass, nothing to drop, and nothing to explain — the
 * same trade `scheduleParam` makes for disabled scheduling, at zero LLM-context
 * cost. The resolver gate and the `agent-manager` check still cover the paths a
 * schema can't reach: agent files, the scheduler, and cross-extension RPC.
 *
 * Like `scheduleParam`, this is read once at tool registration — flipping the
 * setting needs a new pi session for the schema to change.
 */
export function isolationParam(enabled: boolean): Partial<typeof isolationParamShape> {
  return enabled ? isolationParamShape : {};
}

/**
 * Whether a spawn's own `model` / `thinking` (the Agent tool's parameters, the
 * nested tool's, workflow `agent({ model, effort })`, a scheduled job's, a
 * cross-extension RPC spawn's) may choose the subagent's model and thinking
 * level. Off by default: a subagent then runs on the parent's current model at
 * the parent's current thinking level, unless its agent file names a `model:`
 * or `thinking:` — the user's own configuration, which is always honoured.
 *
 * Off by default because the main model reads per-call parameters as an
 * invitation: it picks cheaper models or lower effort for work the user
 * expected to run on the model they chose. With it off, the parameters are not
 * offered in the tool schemas either. Set from `subagents.json`
 * (`allowModelOverride`); the schemas follow it at the next session, the
 * resolution here at once.
 */
let allowModelOverride = false;

export function isModelOverrideAllowed(): boolean { return allowModelOverride; }
export function setModelOverrideAllowed(b: boolean): void { allowModelOverride = b; }

/**
 * Marks a spawn that must run in the background whatever the agent file says.
 * A symbol, so a model's JSON arguments can never carry it. Set only by the
 * mention clone (mention-clone.ts), whose session is discarded right after the
 * call: a foreground result would be returned to it and reach nobody.
 */
export const FORCE_BACKGROUND: unique symbol = Symbol("pi-subagents:force-background");

interface AgentInvocationParams {
  [FORCE_BACKGROUND]?: boolean;
  /**
   * Untyped like `isolation` below: the tool schemas offer these only under
   * `allowModelOverride`, which erases the inferred type, and RPC payloads
   * arrive unvalidated. Narrowed to strings below.
   */
  model?: unknown;
  thinking?: unknown;
  max_turns?: number;
  run_in_background?: boolean;
  inherit_context?: boolean;
  isolated?: boolean;
  /**
   * Untyped on purpose. Both tool schemas now build this field conditionally
   * and spread it, which erases TypeBox's literal inference to `unknown` (the
   * `schedule` param has the same shape). The resolver below narrows by
   * comparison rather than trusting the declaration, which also makes it safe
   * for the cross-extension RPC path, where options arrive unvalidated.
   */
  isolation?: unknown;
}

interface ResolveOptions {
  /**
   * Whether worktree isolation is permitted at all. False when the project set
   * `worktreeIsolation: false`, which drops a requested worktree rather than
   * failing the call: the fail-loud precedent covers spawns that *cannot* work,
   * while this one is the user opting out, and throwing would break exactly the
   * calls the `"off"` value exists to tolerate. Defaults to allowed.
   */
  worktreeAllowed?: boolean;
  /**
   * What an unqualified spawn means — neither the call nor the agent file said.
   *
   * Top-level callers pass the `backgroundByDefault` setting (default `true`,
   * following Claude Code). Nested calls default to foreground. Background
   * children report to their parent before it finishes. Both callers pass
   * the default explicitly, so the `false` fallback only covers
   * a caller that supplies no options at all, which in-tree means tests.
   */
  defaultRunInBackground?: boolean;
  /**
   * Whether the call's own `model` / `thinking` count. Default: the
   * `allowModelOverride` setting. When false they are ignored as if absent.
   */
  allowModelOverride?: boolean;
}

export function resolveAgentInvocationConfig(
  agentConfig: AgentConfig | undefined,
  rawParams: AgentInvocationParams,
  opts?: ResolveOptions,
): {
  modelInput?: string;
  modelFromParams: boolean;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  inheritContext: boolean;
  runInBackground: boolean;
  isolated: boolean;
  isolation?: IsolationMode;
  /**
   * Caller parameters an agent file's frontmatter outranked, so the surfaces can
   * say "(asked X)" instead of presenting the effective value as the requested
   * one (#182). Populated only where both sides named something and they
   * disagree — a caller who asked for what they got was still honored.
   *
   * `max_turns` is deliberately absent: no surface renders a requested-vs-
   * effective turn limit, so recording one would be dead data.
   */
  overridden?: { thinking?: ThinkingLevel; model?: string };
} {
  // Ignored outright, not merely outranked: with overrides off the parameters
  // are not offered, and one that arrives anyway (a stale schema, a script, a
  // forwarded payload) must not choose the model or disclose an "(asked X)".
  const overridesAllowed = opts?.allowModelOverride ?? allowModelOverride;
  const params = {
    ...rawParams,
    model: overridesAllowed && typeof rawParams.model === "string" ? rawParams.model : undefined,
    thinking: overridesAllowed && typeof rawParams.thinking === "string" ? rawParams.thinking : undefined,
  };

  // Precedence first, collapse second — reversing these loses the veto, since
  // an agent file's "off" only outranks a caller's "worktree" while it is still
  // a value. Everything downstream then sees "worktree" or nothing at all.
  const requested = agentConfig?.isolation ?? params.isolation;
  const isolation = requested === "worktree" && opts?.worktreeAllowed !== false ? "worktree" : undefined;

  const overriddenThinking = agentConfig?.thinking != null && params.thinking != null
    && agentConfig.thinking !== params.thinking
    ? params.thinking as ThinkingLevel
    : undefined;
  const overriddenModel = agentConfig?.model != null && params.model != null
    && agentConfig.model !== params.model
    ? params.model
    : undefined;

  return {
    modelInput: agentConfig?.model ?? params.model,
    modelFromParams: agentConfig?.model == null && params.model != null,
    thinking: (agentConfig?.thinking ?? params.thinking) as ThinkingLevel | undefined,
    maxTurns: agentConfig?.maxTurns ?? params.max_turns,
    inheritContext: agentConfig?.inheritContext ?? params.inherit_context ?? false,
    runInBackground: rawParams[FORCE_BACKGROUND] === true
      || (agentConfig?.runInBackground ?? params.run_in_background ?? opts?.defaultRunInBackground ?? false),
    isolated: agentConfig?.isolated ?? params.isolated ?? false,
    isolation,
    // Undefined rather than an empty object when nothing was overridden: callers
    // spread this into the invocation snapshot, and an always-present key would
    // put `requestedThinking: undefined` on every record.
    overridden: overriddenThinking || overriddenModel
      ? { thinking: overriddenThinking, model: overriddenModel }
      : undefined,
  };
}

export function resolveJoinMode(defaultJoinMode: JoinMode, runInBackground: boolean): JoinMode | undefined {
  return runInBackground ? defaultJoinMode : undefined;
}
