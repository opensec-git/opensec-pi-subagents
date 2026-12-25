/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, LoadExtensionsResult, ResourceLoader } from "@earendil-works/pi-coding-agent";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createCodemodeExtension,
  createEventBus,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type EventBus,
  type ExtensionAPI,
  getAgentDir,
  type InlineExtension,
  parseArgs,
  SessionManager,
  SettingsManager,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType, POWERSHELL_TOOL_NAME } from "./agent-types.js";
import { runInChildSessionContext } from "./child-context.js";
import { boundCodemodeTimeout, CODEMODE_TOOL_NAME, codemodeDeadlineSeconds, createCodemodeAudit, getCodemodeTimeoutSeconds } from "./codemode-guard.js";
import { buildParentContext, extractText } from "./context.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { createDiscoveryCache } from "./discovery-cache.js";
import { detectEnv } from "./env.js";
import { runClock } from "./headless-hold.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { unresolvedModelNote } from "./model-resolver.js";
import { createNestedSubagentTools, formatChildCompletions, getMaxSubagentDepth, type NestedAgentManager } from "./nested-tools.js";
import { getWatchdogExemptTools, type PromptTool, stripToolLines } from "./orchestration.js";
import { isProjectCodeTrusted, isProjectTrustedBy } from "./project-trust.js";
import { buildAgentPrompt, type PromptExtras } from "./prompts.js";
import { CONTINUATION_ENTRY } from "./session-file.js";
import { preloadSkills } from "./skill-loader.js";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.js";
import type { AgentConfig, SubagentType, ThinkingLevel } from "./types.js";
import type { LifetimeUsage } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";

/**
 * Tool names registered by THIS extension. Single source of truth so the
 * registration sites (index.ts) and the subagent exclusion list below can't
 * drift apart. These are our own tools, not pi built-ins, so they can't be
 * derived from pi — but they only need defining once.
 */
export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  WORKFLOW: "SubagentWorkflow",
  GET_RESULT: "get_subagent_result",
  STEER: "steer_subagent",
  STOP: "stop_subagent",
  LIST: "list_subagents",
  WORKFLOW_STOP: "workflow_stop",
} as const;

/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
  const base = basename(extPath);
  const name = base === "index.ts" || base === "index.js"
    ? basename(dirname(extPath))
    : base.replace(/\.(ts|js)$/, "");
  return name.toLowerCase();
}

/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest actually
 * lists this entry. That "declares this entry" check is deliberate: our own test
 * fixtures live under this repo, whose root manifest declares `./src/index.ts`
 * as `@tintinweb/pi-subagents`, so a looser rule would misattribute every
 * co-located file to `pi-subagents`.
 */
const MAX_EXT_PKG_NAME_CACHE = 512;
const extPkgNameCache = new Map<string, string | undefined>();

function extensionPackageName(extPath: string): string | undefined {
  // `builtin:<name>` names no file; climbing from it would read the process cwd's manifest.
  if (extPath.startsWith("builtin:")) return undefined;
  const entry = resolve(extPath);
  if (extPkgNameCache.has(entry)) return extPkgNameCache.get(entry);
  let dir = dirname(extPath);
  let resolved: string | undefined;
  for (;;) {
    // Climbing into node_modules means we've left the owning package's tree.
    if (basename(dir) === "node_modules") break;
    let pkg: { name?: unknown; pi?: { extensions?: unknown } };
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break; // walked to the filesystem root
      dir = parent;
      continue;
    }
    // First package.json wins — it's the package root; decide here.
    const entries = pkg.pi?.extensions;
    if (
      typeof pkg.name === "string" &&
      Array.isArray(entries) &&
      entries.some((e) => {
        if (typeof e !== "string") return false;
        // A declaration may name a directory (`"./dist"`) that pi resolves to
        // `dist/index.js`, so an entry under it belongs to this package too. The
        // separator keeps `dist-v2` from matching `"./dist"`.
        const declared = resolve(dir, e);
        return declared === entry || entry.startsWith(`${declared}${sep}`);
      })
    ) {
      const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
      resolved = short.toLowerCase();
    }
    break;
  }
  if (extPkgNameCache.size >= MAX_EXT_PKG_NAME_CACHE) {
    const oldest = extPkgNameCache.keys().next().value;
    if (oldest !== undefined) extPkgNameCache.delete(oldest);
  }
  extPkgNameCache.set(entry, resolved);
  return resolved;
}

/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath: string): string[] {
  const canonical = extensionCanonicalName(extPath);
  // Inline extensions (`<inline:name>`) have no file, so no owning package.
  if (extPath.startsWith("<inline:")) return [canonical];
  const pkg = extensionPackageName(extPath);
  return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/** Whether an `extensions:` entry names a file to load rather than an extension by name. */
function isExtensionPathEntry(entry: string): boolean {
  return entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
}

/**
 * Pi's built-in extensions, as its CLI hands them to the loader it builds. A
 * subagent's loader is built here and would otherwise start with none, so a
 * `builtin:<name>` entry matched nothing. Forwarded as `builtin:` resources they
 * load as in the main session: default-on, disabled by `-builtin:<name>` in Pi's
 * `extensions` setting, and filtered by the agent's `extensions:` like any other
 * extension. Fresh factories per spawn: MCP state lives in the closure. Pi's
 * `llama.cpp` built-in is CLI-only (not exported).
 */
const BUILTIN_EXTENSION_PATHS = new Set(["builtin:codemode", "builtin:tool-search", "builtin:mcp"]);

function builtinExtensionFactories(): InlineExtension[] {
  return [
    { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
    { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
    { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
  ];
}

/**
 * Cooperative launch pacer for parallel subagent bursts (e.g. N=20-100 spawning in one turn).
 * Zero overhead for 1-4 launches; spreads large bursts across macrotasks so RPC/TUI/SSE I/O stays responsive.
 */
const MAX_LAUNCHES_PER_TICK = 4;
const MAX_LAUNCH_SLICE_MS = 4;
let launchSliceCount = 0;
let launchSliceStart = 0;
let launchTickScheduled = false;
const launchWaiters: Array<() => void> = [];
const scheduleMacrotask = typeof setImmediate === "function" ? setImmediate : (fn: () => void) => setTimeout(fn, 0);

function flushLaunchWaiters(): void {
  launchTickScheduled = false;
  launchSliceCount = 0;
  launchSliceStart = performance.now();
  const count = Math.min(MAX_LAUNCHES_PER_TICK, launchWaiters.length);
  for (let i = 0; i < count; i++) {
    launchSliceCount++;
    launchWaiters.shift()!();
  }
  if (launchWaiters.length > 0 && !launchTickScheduled) {
    launchTickScheduled = true;
    scheduleMacrotask(flushLaunchWaiters);
  }
}

function paceAgentLaunch(signal?: AbortSignal): Promise<void> | undefined {
  if (signal?.aborted) return undefined;
  const now = performance.now();
  if (launchWaiters.length === 0 && (launchSliceCount === 0 || now - launchSliceStart < MAX_LAUNCH_SLICE_MS) && launchSliceCount < MAX_LAUNCHES_PER_TICK) {
    if (launchSliceCount === 0) launchSliceStart = now;
    launchSliceCount++;
    if (!launchTickScheduled) {
      launchTickScheduled = true;
      scheduleMacrotask(flushLaunchWaiters);
    }
    return undefined;
  }
  return new Promise<void>((resolve) => {
    launchWaiters.push(resolve);
    if (!launchTickScheduled) {
      launchTickScheduled = true;
      scheduleMacrotask(flushLaunchWaiters);
    }
  });
}

const MAX_PROMPT_MEMO = 16;
const stripToolLinesMemo = new Map<string, string>();

// Pi renders the child's own skills, model (since 1.9.1) and cwd. Anchor on
// the parent's exact cwd so custom prompts and trailing policy sections survive.
function inheritedInstructions(prompt: string, cwd: string): string {
  const marker = `\n\n<cwd>\n${cwd.replace(/\\/g, "/")}\n</cwd>`;
  const at = prompt.lastIndexOf(marker);
  if (at < 0) return prompt;
  let head = prompt.slice(0, at);
  for (const name of ["model", "skills"]) {
    if (!head.endsWith(`\n</${name}>`)) continue;
    const start = head.lastIndexOf(`\n\n<${name}>\n`);
    if (start >= 0) head = head.slice(0, start);
  }
  return head + prompt.slice(at + marker.length);
}

function memoizedStripToolLines(parentPrompt: string, lacked: readonly PromptTool[]): string {
  if (lacked.length === 0) return parentPrompt;
  const toolSig = lacked.map((t) => `${t.name}:${t.promptGuidelines?.join("\x1f") ?? ""}`).join("\x1e");
  const key = `${parentPrompt.length}\0${createHash("sha256").update(parentPrompt).digest("hex")}\0${toolSig}`;
  const cached = stripToolLinesMemo.get(key);
  if (cached !== undefined) return cached;
  const result = stripToolLines(parentPrompt, lacked);
  if (stripToolLinesMemo.size >= MAX_PROMPT_MEMO) {
    const oldest = stripToolLinesMemo.keys().next().value;
    if (oldest !== undefined) stripToolLinesMemo.delete(oldest);
  }
  stripToolLinesMemo.set(key, result);
  return result;
}

/**
 * Built-ins a subagent must not load, whatever the settings say.
 *
 * Pi's MCP is off for subagents unless the agent asks for it by naming
 * `builtin:mcp` in `extensions:`: with it on, every subagent would start its own
 * set of `mcp.json` servers, one process tree per running child. Pi's CLI flags
 * apply as in the main session: `--no-mcp` keeps MCP out even when asked for,
 * and `--no-extensions` keeps all three out.
 */
export function disabledBuiltinExtensions(mcpRequested: boolean, argv: readonly string[] = process.argv): string[] | undefined {
  if (argv.some((a) => a === "--no-extensions" || a === "-ne")) return ["codemode", "tool-search", "mcp"];
  return mcpRequested && !argv.includes("--no-mcp") ? undefined : ["mcp"];
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
  entries: string[],
  cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
  const names = new Set<string>();
  const paths: string[] = [];
  let wildcard = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "*") {
      wildcard = true;
      continue;
    }
    if (!isExtensionPathEntry(entry)) {
      names.add(entry.toLowerCase());
      continue;
    }
    let p = entry;
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
      p = homedir() + p.slice(1);
    }
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    paths.push(abs);
    names.add(extensionCanonicalName(abs));
  }
  return { names, paths, wildcard };
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
} {
  const extNames = new Set<string>();
  const narrowing = new Map<string, Set<string>>();
  for (const raw of entries) {
    if (!raw) continue;
    const body = raw.slice("ext:".length);
    const slash = body.indexOf("/");
    // Extension name matches case-insensitively (matches the loader-side canonical
    // name). Tool names are case-preserved — they're matched against pi-mono's
    // registered identifiers, which are case-sensitive.
    const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
    if (!name) continue;
    extNames.add(name);
    if (slash === -1) continue;
    const tool = body.slice(slash + 1).trim();
    if (!tool) continue;
    let set = narrowing.get(name);
    if (!set) {
      set = new Set();
      narrowing.set(name, set);
    }
    set.add(tool);
  }
  return { extNames, narrowing };
}

/** Pi's MCP resource tools, which it counts as MCP tools alongside `mcp__<server>__<tool>`. */
const MCP_RESOURCE_TOOL_NAMES = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** The tools that reach `codemode`/`deferred` MCP tools, which are not declared to the model. */
const MCP_BRIDGE_TOOL_NAMES = new Set([CODEMODE_TOOL_NAME, "tool_search"]);

const isMcpToolName = (name: string) => name.startsWith("mcp__") || MCP_RESOURCE_TOOL_NAMES.has(name);

/** Whether `name` matches one of the entries: an exact name or a `*` pattern, as in Pi's tool flags. */
function matchesToolPattern(name: string, patterns: readonly string[]): boolean {
  return patterns.some((p) =>
    p.includes("*")
      ? new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name)
      : p === name,
  );
}

/** Name of the inline extension that enforces a subagent's tool scope. */
const TOOL_SCOPE_GUARD_NAME = "subagent-tool-scope";
/** The loader path pi gives that inline extension. */
export const TOOL_SCOPE_GUARD_PATH = `<inline:${TOOL_SCOPE_GUARD_NAME}>`;

export interface ToolScopeGuard {
  /** Passed to the child loader's `extensionFactories`. */
  extension: { name: string; hidden: boolean; factory: (pi: ExtensionAPI) => void };
  /** Bind the scope check once it can be derived (after the loader reloads). */
  setScope(inScope: () => Set<string>): void;
}

/**
 * A `tool_call` handler that blocks out-of-scope tools for every call path, and
 * gives in-scope `bash` calls the tool timeout (see `toolTimeoutSeconds`).
 *
 * Replacing `session.agent.beforeToolCall` only covers calls the model makes
 * directly. Pi 1.0 also lets tools call tools (`ctx.executeTool()`, used by
 * codemode and `deferred` tools), and those calls go straight to the session's
 * `tool_call` handlers against every registered codemode/deferred tool, active
 * or not — so an `ext:`-narrowed subagent could still reach a tool it was
 * never given. Extension `tool_call` handlers run on both paths.
 */
export function createToolScopeGuard(): ToolScopeGuard {
  let inScope: (() => Set<string>) | undefined;
  return {
    extension: {
      name: TOOL_SCOPE_GUARD_NAME,
      hidden: true,
      factory: (pi) => {
        (pi as { registerCapabilities?: (c: { messagesReadOnly: boolean }) => void }).registerCapabilities?.({ messagesReadOnly: true });
        const audit = createCodemodeAudit();
        pi.on("tool_call", (event, ctx) => {
          if (inScope && !inScope().has(event.toolName)) {
            return { block: true, reason: `Tool "${event.toolName}" is not available to this subagent.` };
          }
          // Pi executes the same input object, so this bounds the running call,
          // including calls another tool makes (codemode, ctx.executeTool), which
          // never pass through session.agent.beforeToolCall.
          if (event.toolName === "bash") boundBashTimeout(event.input, toolTimeoutSeconds, true);
          if (event.toolName === CODEMODE_TOOL_NAME) boundCodemodeTimeout(event.input, getCodemodeTimeoutSeconds());
          audit.recordCall(event, ctx);
          return undefined;
        });
        // Keeps the raw output of every call a codemode script makes; see codemode-guard.ts.
        pi.on("tool_result", (event) => audit.onToolResult(event));
      },
    },
    setScope(fn) {
      inScope = fn;
    },
  };
}

/**
 * Keep a subagent's tool scope correct as extensions register tools over time.
 *
 * Extensions may call `registerTool` long after load — pi-mcp from `session_start`,
 * context-mode from `before_agent_start` — so scope has to be re-derived rather than
 * snapshotted. `registerTool` writes into the very `extension.tools` maps this reads,
 * so `inScope()` sees late arrivals on the next call.
 *
 * Two enforcement points, because neither covers the whole picture:
 *
 *   - `turn_end` re-narrows the ACTIVE set. pi emits `turn_end` immediately before
 *     `prepareNextTurn` re-snapshots `agent.state.tools`, and session listeners run
 *     synchronously, so the narrow lands in time for turns 2..N.
 *   - `beforeToolCall` blocks out-of-scope calls. Turn 1 cannot be narrowed at all:
 *     `before_agent_start` fires INSIDE `prompt()` and may widen the tool set, but
 *     `createContextSnapshot()` freezes that turn's tools immediately after — there
 *     is no hook in between. A call-time check is the only correct guard there.
 *
 * Both are installed on the session and deliberately NOT unsubscribed: they must
 * outlive the `runAgent` call so resumed/steered turns stay scoped. pi's `dispose()`
 * clears `_eventListeners`, so they die with the session rather than leaking.
 *
 * Only meaningful when extensions are loaded — under `noExtensions`/`isolated` the
 * static `allowedToolNames` allowlist already gates the registry itself.
 */
export function installExtensionToolScope(
  session: AgentSession,
  ctx: {
    loader: DefaultResourceLoader;
    toolNames: string[];
    disallowedSet: Set<string> | undefined;
    extNames: Set<string>;
    narrowing: Map<string, Set<string>>;
    /** `mcp__` entries from `tools:`; undefined leaves MCP tools to the rules above. */
    mcpToolPatterns?: string[];
    /** Tools the child's extensions turned off at `session_start`; not switched back on here. */
    turnedOff?: ReadonlySet<string>;
    /**
     * Injected `customTools` to keep active regardless of the built-in list.
     *
     * Two kinds arrive here and they are blocked for different reasons: opt-in
     * nested-delegation tools share EXCLUDED_TOOL_NAMES' names, and
     * StructuredOutput is simply not a built-in, so neither survives a `keep`
     * seeded from `toolNames`.
     */
    readmitToolNames: Set<string>;
    /** The child's inline `tool_call` guard, bound to the same scope. */
    guard?: ToolScopeGuard;
  },
): void {
  const { loader, toolNames, disallowedSet, extNames, narrowing, mcpToolPatterns, turnedOff, readmitToolNames, guard } = ctx;
  // A loaded extension's manifest is fixed for the session; read each once, not per tool call.
  const canonsByPath = new Map<string, string[]>();
  let cachedScope: Set<string> | undefined;
  let cachedExtCount = -1;
  let cachedToolCount = -1;

  // The names allowed right now. Mirrors the `ext:` opt-in flip: when any `ext:`
  // selector is present, extension tools become an explicit allowlist — a loaded
  // extension not named by a selector contributes nothing (its handlers still ran),
  // and `ext:foo/bar` narrows `foo` to just `bar`.
  const inScope = (): Set<string> => {
    const loadedExts = loader.getExtensions().extensions;
    let totalTools = 0;
    for (let i = 0; i < loadedExts.length; i++) totalTools += loadedExts[i].tools.size;
    if (cachedScope !== undefined && cachedExtCount === loadedExts.length && cachedToolCount === totalTools) {
      return cachedScope;
    }
    const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
    const optInActive = extNames.size > 0;
    for (const extension of loadedExts) {
      if (extension.path === TOOL_SCOPE_GUARD_PATH) continue;
      const canons = canonsByPath.get(extension.path) ?? extensionCanonicalNames(extension.path);
      canonsByPath.set(extension.path, canons);
      if (optInActive && !canons.some((c) => extNames.has(c))) continue;
      // First alias that carries a narrowing set — a user won't narrow one
      // extension under two different names, so first-match is correct.
      const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
      for (const name of extension.tools.keys()) {
        if (narrowed && !narrowed.has(name)) continue;
        if (disallowedSet?.has(name)) continue;
        keep.add(name);
      }
    }
    // `mcp__` entries, as in Pi's `--tools`: only matching MCP tools stay, from whichever
    // extension serves them, even one the `ext:` opt-in left out, and so do the bridges
    // that reach them.
    if (mcpToolPatterns) {
      for (const name of keep) {
        if (isMcpToolName(name) && !matchesToolPattern(name, mcpToolPatterns)) keep.delete(name);
      }
      for (const extension of loadedExts) {
        for (const name of extension.tools.keys()) {
          if (disallowedSet?.has(name)) continue;
          if (MCP_BRIDGE_TOOL_NAMES.has(name) || matchesToolPattern(name, mcpToolPatterns)) keep.add(name);
        }
      }
    }
    for (const name of EXCLUDED_TOOL_NAMES) keep.delete(name);
    // Injected tools are legitimately active for this agent — re-admit them so
    // the renarrow keeps them in the active set and beforeToolCall doesn't
    // block them. Already vetted against `disallowed_tools` by the caller,
    // which is the only place that knows which kind may be taken back.
    for (const name of readmitToolNames) keep.add(name);
    cachedScope = keep;
    cachedExtCount = loadedExts.length;
    cachedToolCount = totalTools;
    return keep;
  };

  // Names this agent selects explicitly: its built-ins, injected tools,
  // `ext:foo/bar` narrowings and exact `mcp__` entries. Pi activates a named tool
  // even when it is `defaultActive: false`, as `--tools` does.
  const named = new Set([
    ...toolNames,
    ...readmitToolNames,
    ...[...narrowing.values()].flatMap((s) => [...s]),
    ...(mcpToolPatterns ?? []).filter((p) => !p.includes("*")),
  ]);

  // Activate what Pi itself would: only tools declared to the model (`direct`/
  // `model-only` exposure), and of those only named ones or ones not opted out
  // with `defaultActive: false`. `codemode`/`deferred` tools (Pi's MCP tools by
  // default) stay undeclared until their extension or `tool_search` activates
  // them — so an already-active in-scope tool is kept, or turn_end would undo that.
  let lastAllowed: Set<string> | undefined;
  let lastActive: string[] | undefined;
  const renarrow = () => {
    const allowed = inScope();
    const current = session.getActiveToolNames();
    // Steady-state fast path: when neither the allowed set nor active tool list
    // changed since the previous turn, skip `session.getAllTools()` (which copies
    // and shallow-clones annotations for every registered tool).
    if (
      allowed === lastAllowed
      && lastActive !== undefined
      && current.length === lastActive.length
    ) {
      let same = true;
      for (let i = 0; i < current.length; i++) {
        if (current[i] !== lastActive[i]) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    const active = new Set(current);
    const allTools = session.getAllTools();
    const next: string[] = [];
    for (let i = 0; i < allTools.length; i++) {
      const { name, exposure = "direct" } = allTools[i];
      if (!allowed.has(name)) continue;
      if (active.has(name)) {
        next.push(name);
        continue;
      }
      if (exposure !== "direct" && exposure !== "model-only") continue;
      if (turnedOff?.has(name)) continue;
      if (named.has(name) || session.getToolDefinition(name)?.defaultActive !== false) {
        next.push(name);
      }
    }
    // setActiveToolsByName unconditionally rebuilds the system prompt, so skip
    // the no-op that steady-state turns would otherwise pay for every turn.
    if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
      session.setActiveToolsByName(next);
      lastActive = next;
    } else {
      lastActive = current;
    }
    lastAllowed = allowed;
  };

  // Activate what registered during session_start (eager MCP servers); pi would
  // otherwise leave only its four default built-ins active at turn 1.
  renarrow();

  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") renarrow();
  });

  guard?.setScope(inScope);

  const priorBeforeToolCall = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    if (!inScope().has(context.toolCall.name)) {
      return {
        block: true,
        reason: `Tool "${context.toolCall.name}" is not available to this subagent.`,
      };
    }
    return priorBeforeToolCall?.(context, signal);
  };
}

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void { defaultMaxTurns = normalizeMaxTurns(n); }

/**
 * The turn limit a run of `type` will actually enforce: an explicit value if the
 * caller supplied one, else the agent's own `max_turns`, else the project
 * default. `undefined` = unlimited.
 *
 * Exported because the widget's turn counter (`↻3≤20`) has to predict this
 * before the run starts, and a second copy of the expression would drift from
 * the one below that enforces it.
 */
export function resolveEffectiveMaxTurns(type: string, explicit?: number, own?: AgentConfig): number | undefined {
  return normalizeMaxTurns(explicit ?? (own ?? getAgentConfig(type))?.maxTurns ?? defaultMaxTurns);
}

/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 * On by default: a persisted session is what lets `@handle` reopen an agent's
 * conversation after its record has been evicted, which is the whole point of
 * addressing an agent by a name that outlives one run. Per-agent frontmatter
 * still overrides it in both directions.
 */
let rememberAgents = true;

/** Whether subagent sessions are persisted by default. */
export function getRememberAgents(): boolean { return rememberAgents; }
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b: boolean): void { rememberAgents = b; }

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;

/** Get the grace turns value. */
export function getGraceTurns(): number { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void { graceTurns = Math.max(1, n); }

/**
 * Longest a single tool call may run, in seconds. 0 = no limit.
 *
 * Turn limits only count finished turns, and a turn whose tool never returns
 * never finishes: a `find /` or a server that never closes would hold the agent
 * forever. So a subagent's `bash` calls that set no timeout get this one (pi kills the
 * whole process tree and reports the timeout to the model, which carries on),
 * and a watchdog stops any other tool that overruns it and tells the agent to
 * continue another way.
 */
let toolTimeoutSeconds = 1200;
export const TOOL_TIMEOUT_CEILING = 86_400;

/** Get the per-tool-call time limit in seconds (0 = no limit). */
export function getToolTimeoutSeconds(): number { return toolTimeoutSeconds; }
/** Set the per-tool-call time limit in seconds (0 = no limit). */
export function setToolTimeoutSeconds(n: number): void {
  toolTimeoutSeconds = Math.min(TOOL_TIMEOUT_CEILING, Math.max(0, Math.floor(n)));
}

/**
 * Watchdog timing. `slackMs`: how long past the limit it waits, so a timing-out
 * `bash` reports its own timeout first. `escalateMs`: how long after its abort a
 * run may stay stuck before the watchdog stops waiting for it — pi awaits a
 * running tool unconditionally, so one that ignores its AbortSignal would
 * otherwise hold the run forever.
 */
const watchdogTiming = { slackMs: 60_000, intervalMs: 5_000, escalateMs: 30_000 };

/** Override the watchdog timing (tests only; production uses the defaults above). */
export function setWatchdogTiming(timing: Partial<typeof watchdogTiming>): void {
  Object.assign(watchdogTiming, timing);
}
/** Times one run is resumed after a stuck tool before it is left stopped. */
export const MAX_TOOL_RECOVERIES = 3;
const WATCHDOG_EXEMPT_TOOLS: ReadonlySet<string> = new Set(EXCLUDED_TOOL_NAMES);
/** Nested agents and workflows, plus the `watchdogExemptTools` setting (tools with their own deadline). */
const isWatchdogExempt = (name: string): boolean => WATCHDOG_EXEMPT_TOOLS.has(name) || getWatchdogExemptTools().has(name);

export interface HungTool {
  toolName: string;
  seconds: number;
  /** What the call had streamed before it was stopped, when its own result does not hold it. */
  output?: string;
  /** The stopped call's result, which the agent already has, carries what it printed. */
  outputInResult?: boolean;
}

/** How much of a stopped call's streamed output the resume prompt quotes: the end, where the latest results are. */
const HUNG_OUTPUT_CHARS = 4_000;

function formatDuration(seconds: number): string {
  if (seconds < 120) return `${seconds} seconds`;
  return `${Math.round(seconds / 60)} minutes`;
}

/** The prompt that resumes an agent whose tool call the watchdog stopped. */
export function hungToolPrompt(hung: HungTool): string {
  const output = hung.outputInResult
    ? "What it printed up to then is in its result above: use it."
    : hung.output
      ? `What it printed up to then${hung.output.length > HUNG_OUTPUT_CHARS ? " (the end of it)" : ""}:\n\n${hung.output.slice(-HUNG_OUTPUT_CHARS)}\n\n`
      : "It had returned no output.";
  return `Your ${hung.toolName} call ran for ${formatDuration(hung.seconds)} without finishing, so it was stopped. ${output}`
    + `${output.endsWith("\n") ? "" : " "}Continue the task without repeating that call: split the work into smaller, bounded steps `
    + "(search specific folders rather than the whole filesystem, limit depth and output, add timeouts).";
}

/** The text of a tool result (or of a partial one a tool streams). */
function toolResultText(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  return Array.isArray(content) ? extractText(content) : "";
}

/**
 * Give a `bash` call's arguments the limit as their timeout when they set none —
 * and, with `fixInvalid`, when they set one that is not a positive number. A
 * valid timeout the call sets is kept, longer than the limit or not: a build or
 * fuzz run that asks for 1800 s must not be killed at 1200 s. Pi mutates the
 * same object it then executes with, so this changes the running call.
 */
export function boundBashTimeout(args: unknown, limitSeconds: number, fixInvalid: boolean): void {
  if (limitSeconds <= 0 || !args || typeof args !== "object") return;
  const call = args as { timeout?: unknown };
  if (call.timeout == null) call.timeout = limitSeconds;
  else if (fixInvalid && (typeof call.timeout !== "number" || !(call.timeout > 0))) call.timeout = limitSeconds;
}

/**
 * How long the watchdog lets one tool call run, in seconds (before its slack):
 * a `bash` call's own timeout, a codemode script's deadline (its `timeout_ms`,
 * else `codemodeTimeoutSeconds`), and `limitSeconds` for everything else.
 */
export function callLimitSeconds(toolName: string, args: unknown, limitSeconds: number): number {
  if (toolName === "bash") {
    const timeout = args && typeof args === "object" ? (args as { timeout?: unknown }).timeout : undefined;
    if (typeof timeout === "number" && timeout > 0) return timeout;
  }
  if (toolName === CODEMODE_TOOL_NAME) return codemodeDeadlineSeconds(args) ?? limitSeconds;
  return limitSeconds;
}

/**
 * Sessions whose `bash` calls are already bounded by the inline `tool_call`
 * guard. Those must not also get the `beforeToolCall` patch: the guard covers
 * nested calls too, and pi's own `beforeToolCall` is what runs the guard.
 */
const toolCallBoundSessions = new WeakSet<object>();

/**
 * Bound a subagent session's tool calls (see `toolTimeoutSeconds`).
 *
 * `bash` calls without a valid timeout get the limit (one they set is kept): through
 * the inline `tool_call` guard when the session loaded extensions (every call
 * path), otherwise by wrapping `session.agent.beforeToolCall` (a session without
 * extensions loads no built-ins either, so no tool calls tools). The
 * watchdog covers every tool: past the call's own limit (`callLimitSeconds`,
 * plus slack) it stops that call and lets parallel siblings finish. `takeHung()` reports
 * the call so the caller can resume the agent with `hungToolPrompt()`. When the
 * abort does not end the run (the tool ignores its signal), it escalates:
 * after `escalateMs` it resolves `stuck`, and the caller stops waiting.
 */
const sharedWatchdogTimers = new Map<number, {
  timer: ReturnType<typeof setInterval>;
  checks: Set<(now: number) => void>;
  clock: ReturnType<typeof runClock>;
}>();

/**
 * Run `check` at each tick of the shared timer. `now` is the time this process ran, not wall time: a container frozen
 * for a pause (docker pause, SIGSTOP, a suspended laptop) must not count against a call that could not make progress.
 * A frozen stretch counts as two ticks at most.
 */
function registerWatchdogCheck(intervalMs: number, check: (now: number) => void): { now(): number; unregister(): void } {
  let group = sharedWatchdogTimers.get(intervalMs);
  if (!group) {
    const checks = new Set<(now: number) => void>();
    const clock = runClock(intervalMs, intervalMs);
    const timer = setInterval(() => {
      const now = clock.tick();
      for (const fn of checks) fn(now);
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
    group = { timer, checks, clock };
    sharedWatchdogTimers.set(intervalMs, group);
  }
  group.checks.add(check);
  const { clock } = group;
  const unregister = () => {
    const g = sharedWatchdogTimers.get(intervalMs);
    if (!g) return;
    g.checks.delete(check);
    if (g.checks.size === 0) {
      clearInterval(g.timer);
      sharedWatchdogTimers.delete(intervalMs);
    }
  };
  return { now: () => clock.tick(), unregister };
}

export function installToolTimeouts(session: AgentSession, limitSeconds = toolTimeoutSeconds): {
  takeHung(): HungTool | undefined;
  /** Resolves when an aborted run is still stuck after the escalation delay. */
  stuck: Promise<void>;
  dispose(): void;
} {
  if (limitSeconds <= 0) return { takeHung: () => undefined, stuck: new Promise<void>(() => {}), dispose: () => {} };
  let resolveStuck!: () => void;
  const stuck = new Promise<void>(resolve => { resolveStuck = resolve; });

  const patchBeforeToolCall = !toolCallBoundSessions.has(session);
  const priorBeforeToolCall = session.agent.beforeToolCall;
  if (patchBeforeToolCall) {
    session.agent.beforeToolCall = async (context, signal) => {
      if (context.toolCall.name === "bash") boundBashTimeout(context.args, limitSeconds, true);
      return priorBeforeToolCall?.(context, signal);
    };
  }

  const running = new Map<string, {
    toolName: string; started: number; limitMs: number; output?: string;
    controller?: AbortController; stoppedAt?: number;
  }>();
  type Tool = AgentSession["agent"]["state"]["tools"][number];
  const wrapped = new Map<Tool, Tool["execute"]>();
  let hung: HungTool | undefined;
  let hungId: string | undefined;
  // Pi waits for all tool results before finishTurn. Stop there for recovery
  // without cancelling the other calls or starting another provider request.
  const priorFinishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, signal) => {
    const decision = await priorFinishTurn?.(turn, signal);
    return hung ? { action: "end" as const } : decision ?? undefined;
  };
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // Nested agents and workflows wait on child runs with their own limits.
    if (event.type === "tool_execution_start" && !isWatchdogExempt(event.toolName)) {
      const limitMs = callLimitSeconds(event.toolName, event.args, limitSeconds) * 1000;
      running.set(event.toolCallId, { toolName: event.toolName, started: watchdog.now(), limitMs });
      // Pi snapshots the tools by reference, then emits start before execute.
      // Wrap each tool once, including tools registered after the run began.
      const tool = session.agent.state?.tools?.find(t => t.name === event.toolName);
      if (tool && !wrapped.has(tool)) {
        const execute = tool.execute;
        wrapped.set(tool, execute);
        tool.execute = (id, args, signal, update) => {
          const call = running.get(id);
          if (!call) return execute.call(tool, id, args, signal, update);
          call.controller = new AbortController();
          const local = call.controller.signal;
          return execute.call(tool, id, args, signal ? AbortSignal.any([signal, local]) : local, update);
        };
      }
    }
    if (event.type === "tool_execution_update") {
      const call = running.get(event.toolCallId);
      if (call) call.output = toolResultText(event.partialResult).slice(-HUNG_OUTPUT_CHARS - 1) || call.output;
    }
    if (event.type === "tool_execution_end") {
      running.delete(event.toolCallId);
      // The stopped call came back: `bash` returns what it had printed, other tools usually only that they were aborted.
      if (hung?.output && event.toolCallId === hungId) {
        hung.outputInResult = toolResultText(event.result).includes(hung.output.trim().slice(-200));
      }
    }
    if (event.type === "agent_end") running.clear();
  });
  const check = (now: number) => {
    for (const [id, call] of running) {
      // Escalate only while the timed-out call itself is still running.
      if (call.stoppedAt !== undefined) {
        if (now - call.stoppedAt >= watchdogTiming.escalateMs) {
          watchdog.unregister();
          resolveStuck();
          return;
        }
        continue;
      }
      if (now - call.started < call.limitMs + watchdogTiming.slackMs) continue;
      if (!hung) {
        hung = { toolName: call.toolName, seconds: Math.round((now - call.started) / 1000), output: call.output };
        hungId = id;
      }
      call.stoppedAt = now;
      if (call.controller) call.controller.abort();
      else {
        // A tool still in preparation has no execution signal yet.
        void session.abort().catch(() => {});
        return;
      }
    }
  };
  const watchdog = registerWatchdogCheck(watchdogTiming.intervalMs, check);

  return {
    takeHung() {
      const out = hung;
      hung = undefined;
      return out;
    },
    stuck,
    dispose() {
      watchdog.unregister();
      unsubscribe();
      for (const [tool, execute] of wrapped) tool.execute = execute;
      session.agent.finishTurn = priorFinishTurn;
      if (patchBeforeToolCall) session.agent.beforeToolCall = priorBeforeToolCall;
    },
  };
}

/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
 */
export function resolveDefaultModel(
  parentModel: Model<any> | undefined,
  registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[]; hasConfiguredAuth?(model: Model<any>): boolean },
  configModel?: string,
): Model<any> | undefined {
  if (configModel) {
    const slashIdx = configModel.indexOf("/");
    if (slashIdx !== -1) {
      const provider = configModel.slice(0, slashIdx);
      const modelId = configModel.slice(slashIdx + 1);
      const found = registry.find(provider, modelId);
      if (found) {
        if (typeof registry.hasConfiguredAuth === "function") {
          if (registry.hasConfiguredAuth(found)) return found;
        } else {
          const available = registry.getAvailable?.();
          if (!available || available.some((m: any) => m.provider === provider && m.id === modelId)) {
            return found;
          }
        }
      }
    }
  }

  return parentModel;
}

/** Info about a tool event in the subagent. */
export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
}

export interface RunOptions {
  /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
  pi: ExtensionAPI;
  /** Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `Explore#a1b2c3d4`). */
  agentId?: string;
  model?: Model<any>;
  maxTurns?: number;
  signal?: AbortSignal;
  /** Applies only when the agent file leaves `isolated:` unset — frontmatter is authoritative. */
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  /**
   * Reopen this pi session file rather than starting an empty conversation.
   * `createAgentSession` seeds itself from whatever its SessionManager holds,
   * so pointing it at an existing file rehydrates that agent's history and the
   * prompt continues it. Everything else — tools, model, system prompt, turn
   * caps — is still resolved from the agent type, so the continuation runs
   * under the type's *current* definition, not the one the original run used.
   */
  resumeSessionFile?: string;
  resumeLeafId?: string;
  /**
   * True when another agent spawned this one. Its session is persisted under
   * `rememberAgents` like a top-level one: the owning parent can resume it by
   * id long after its record is evicted, which needs the session file.
   */
  nested?: boolean;
  /**
   * True when a workflow run spawned this agent. Its final text is the value
   * `agent()` resolves to rather than a report a person reads, and the prompt
   * says so — but only when `structuredOutput` is unset, since that child
   * already has a `StructuredOutput` tool to answer through and two competing
   * "this is how you return your answer" instructions is worse than one.
   */
  workflow?: boolean;
  /** Override working directory (e.g. for worktree isolation). */
  cwd?: string;
  /**
   * Directory the worktree copy was created from. Set only when `cwd` points
   * into a worktree — the prompt then tells the agent to stay in the copy
   * instead of following the inherited parent prompt back to the main tree.
   */
  worktreeBase?: string;
  /**
   * Where .pi config is discovered (project extensions, skills, pi settings,
   * agent memory). Default: same as the working directory. The manager sets
   * this to the parent session's cwd when `SpawnOptions.cwd` points the
   * working directory elsewhere — the agent works *there* but carries the
   * parent project's config (the target's `.pi` extensions never execute).
   *
   * WARNING for future callers: if you pass `cwd` pointing at a directory the
   * user didn't open, you almost certainly must pass `configCwd` too —
   * omitting it makes the target's `.pi` extensions execute in this process.
   * (Worktree isolation is the one intentional exception: its copy IS the
   * parent's repo, so config resolving inside it is correct.)
   */
  configCwd?: string;
  /** Called on tool start/end with activity info. */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  onSessionCreated?: (session: AgentSession) => void;
  onDetachedPrompt?: DriveOptions["onDetachedPrompt"];
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /**
   * Called once per assistant message_end with that message's usage delta.
   * Lets callers maintain a lifetime accumulator that survives compaction
   * (which replaces session.state.messages and resets stats-derived sums).
   *
   * `cost` is pi's own `usage.cost.total` for that message — priced from the
   * model's rates, so it is 0 (not missing) for a model pi has no pricing for.
   * We never price anything ourselves; every dollar figure this extension shows
   * or reports traces back to this field.
   */
  onAssistantUsage?: (usage: LifetimeUsage) => void;
  /**
   * Called when the session successfully compacts. `tokensBefore` is upstream's
   * pre-compaction context size estimate. Aborted compactions don't fire.
   */
  onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
  /**
   * Make this child report through a `StructuredOutput` tool built from this
   * schema, and put the validated payload on {@link RunResult.structuredJson}.
   *
   * Already compiled by the caller, so a schema this runtime cannot validate
   * fails at the call that wrote it rather than inside the child.
   */
  structuredOutput?: CompiledSchema;
  /**
   * The agent's definition, when the caller resolved `type` in its own registry
   * (nested delegation reads agent files at each call). Without it `type` is
   * looked up in the session's registry.
   */
  agentConfig?: AgentConfig;
  /** Runtime bridge for opt-in child-safe nested delegation. */
  nestedRuntime?: {
    manager: NestedAgentManager;
    parentAgentId: string;
    depth: number;
    maxSubagentDepth?: number;
  };
}

export interface RunResult {
  responseText: string;
  session: AgentSession;
  /** True if the agent was hard-aborted (max_turns + grace exceeded). */
  aborted: boolean;
  /** True if the agent was steered to wrap up (hit soft turn limit) but finished in time. */
  steered: boolean;
  /**
   * A failure message for the run's FINAL assistant turn, when that turn failed:
   * a provider error (stopReason "error"), or a "length" stop that produced no
   * text (a silent max-token death). pi resolves an exhausted-retries failure
   * normally instead of rejecting, so without this the manager would report such
   * a run as completed — with an empty result, or worse, an earlier turn's text
   * presented as the answer (#144). Undefined for a clean stop, or a "length"
   * stop that produced text (a legitimate truncated answer).
   */
  failure?: string;
  /**
   * The validated `StructuredOutput` payload as canonical JSON, when the caller
   * asked for a schema and the child produced one.
   *
   * Deliberately not folded into {@link responseText}: `record.result` picks up
   * a worktree branch note on the way out, which would leave the caller with
   * unparseable JSON, and merging the two would make "produced structured
   * output" indistinguishable from "happened to answer in JSON".
   */
  structuredJson?: string;
  /** Whether the extra structured-output prompt had to be sent. */
  structuredRetried?: boolean;
  /** The turn limit this run enforced (undefined = unlimited), for later resumes. */
  maxTurns?: number;
  /**
   * Set when the agent file's `model:` could not be used and the run fell back
   * to the parent's model: the visible note for the record (`modelNote`).
   */
  modelNote?: string;
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 * `startIndex` is the message count captured before the prompt, so the walk-back
 * never crosses into a previous turn: on a resume whose new turn failed empty,
 * this returns "" instead of the prior turn's answer (#144). Defaults to 0 (a
 * fresh spawn, where the whole history belongs to this run).
 */
function getLastAssistantText(session: AgentSession, startIndex = 0): string {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/** The last assistant message at or after `startIndex`: how this invocation's final turn ended. */
function finalAssistant(session: AgentSession, startIndex: number): AssistantMessage | undefined {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role === "assistant") return msg;
  }
  return undefined;
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Failure shapes keyed off how the final turn stopped:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "aborted": the run was cut short, e.g. an extension inside the
 *     child called `ctx.abort()`. This also covers a child that died right
 *     after a tool call: pi leaves a call without a result only on an aborted
 *     or failed turn. Aborts this extension causes still settle as "stopped"
 *     (parent/user stop) or "aborted" (turn limit): the manager ranks both
 *     above a failure.
 *   - a reply that never arrived whole (`unfinishedReply`), still so after
 *     `MAX_REPLY_RETRIES` continuations: empty, or cut at the output limit. It
 *     would otherwise land as a "completed" run with nothing (the #144
 *     symptom), or with the first line of its answer.
 * An internal "aborted" is a failure unless the manager already stopped the run.
 * Bounded by `startIndex` (like the text fallback) so a resume that produced no
 * assistant message of its own never inherits a PRIOR turn's stop reason.
 */
function finalTurnError(msg: AssistantMessage | undefined, unfinished: UnfinishedReply | undefined): string | undefined {
  const broken = brokenTurnError(msg);
  if (broken) return broken;
  switch (unfinished) {
    case "empty":
      return "the model's final reply was empty";
    case "cut":
      return extractText(msg?.content ?? []).trim()
        ? "the final reply was cut off at the output token limit"
        : "run hit the output token limit before producing any text";
    default:
      return undefined;
  }
}

/** The part of `finalTurnError` that asking the agent to go on would not help: a provider failure or an abort. */
function brokenTurnError(msg: AssistantMessage | undefined): string | undefined {
  if (msg?.stopReason === "error") return msg.errorMessage?.trim() || "provider error with no output";
  if (msg?.stopReason === "aborted") return msg.errorMessage?.trim() || "run was aborted";
  return undefined;
}

/** Times one run is asked to go on after an empty or cut-off final reply before it is reported as failed. */
export const MAX_REPLY_RETRIES = 2;
export const EMPTY_REPLY_PROMPT = "Your last reply arrived empty (no text and no tool call), so your task is not reported as finished. "
  + "Continue where you were. If the task is done, reply with your final report.";
export const CUT_REPLY_PROMPT = "Your last reply was cut off at the output token limit. Continue exactly where it stopped, without "
  + "repeating what you already wrote. If a file is that long, write it in several smaller tool calls.";

/**
 * What to say after a cut reply. Pi drops a reply cut below the model's own
 * limit from the context (it takes it for context pressure, and tries to
 * compact), so the agent may not see its own words any more: then they are quoted.
 */
function cutReplyPrompt(session: AgentSession, reply: AssistantMessage): string {
  const text = extractText(reply.content);
  const seen = session.messages.some((m) => m.role === "assistant" && m.stopReason === reply.stopReason && m.timestamp === reply.timestamp);
  if (seen || !text.trim()) return CUT_REPLY_PROMPT;
  return `${CUT_REPLY_PROMPT}\n\nIt is no longer in your context. This is all of it that arrived:\n\n${text}`;
}

type UnfinishedReply = "empty" | "cut";

/**
 * Whether the run ended on a reply that never arrived whole: "empty" (a clean
 * stop with neither text nor a tool call; a reasoning-only reply is one) or
 * "cut" (stopped at the output token limit). A provider hiccup produces the
 * first and a long report the second, and pi ends the run normally on both.
 * Any text at all, however short, and a final tool call (one that ends the
 * run, like `StructuredOutput`) are finished replies.
 */
function unfinishedReply(msg: AssistantMessage | undefined): UnfinishedReply | undefined {
  if (msg?.stopReason === "length") return "cut";
  if (msg?.stopReason !== "stop") return undefined;
  if (msg.content.some((part) => part.type === "toolCall")) return undefined;
  return extractText(msg.content).trim() ? undefined : "empty";
}

/** Whether a turn ended the agent's work by itself: no tool call, no failure, no abort. */
function isAnswer(msg: AssistantMessage): boolean {
  return msg.stopReason !== "error" && msg.stopReason !== "aborted" && !msg.content.some((c) => c.type === "toolCall");
}

type ChildExtension = LoadExtensionsResult["extensions"][number];
const childExtensions = new WeakMap<AgentSession, { bus: EventBus; jobs?: ChildExtension; closing?: Promise<void> }>();

// A stopped session can be resumed. Close only the job owner, leaving the
// other extensions and the conversation attached to the child.
async function jobLifecycle(session: AgentSession, jobs: ChildExtension, type: "session_shutdown" | "session_start"): Promise<void> {
  const event = type === "session_shutdown" ? { type, reason: "quit" } : { type, reason: "resume" };
  const ctx = session.extensionRunner.createContext();
  for (const handler of jobs.handlers.get(type) ?? []) await handler(event, ctx);
}

/**
 * Stop a child. Pi gives an `agent_before_settle` handler no abort signal, so an extension waiting there for its own
 * work (a background shell job) would keep a stopped child running until that work ends. The event ends such a wait;
 * the abort comes first, so that Pi settles the run as aborted when the handler returns.
 */
function abortChild(session: AgentSession): void {
  void session.abort();
  const child = childExtensions.get(session);
  if (!child) return;
  child.bus.emit("subagents:notice-queued", { sessionId: session.sessionManager.getSessionId() });
  // A wake-up alone misses a wait that hasn't started yet and lets the job
  // queue a late follow-up. Its owner can stop the whole process group.
  if (child.jobs) child.closing ??= jobLifecycle(session, child.jobs, "session_shutdown").catch(() => {});
}

function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  // An abort that landed before the session existed (a stop during startup,
  // or a parent interrupt before a queued spawn started) fires no event now.
  if (signal.aborted) {
    abortChild(session);
    return () => {};
  }
  const onAbort = () => abortChild(session);
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * Open an agent's saved session to continue it, or a copy of it when the
 * session belongs to another parent.
 *
 * pi's `/fork` and `/clone` copy the parent's entries, saved agent records
 * included, so two parent sessions can each resume the same agent. Appending
 * both continuations to one file would interleave two histories in it. The
 * child's header names the parent that spawned it; a resume from any other
 * parent forks the child, and the copy is that parent's from then on. A header
 * with no parent gives nothing to compare. Even the owner needs a copy
 * if the checkpoint is no longer the tip.
 */
function reopenSession(file: string, parentSessionFile: string | undefined, sessionDir: string | undefined, leafId?: string): SessionManager {
  const opened = SessionManager.open(file, sessionDir);
  const owner = opened.getHeader()?.parentSession;
  if ((owner === undefined || owner === parentSessionFile) && (!leafId || leafId === opened.getLeafId())) return opened;
  // The original may already have advanced. Only copy the branch that
  // existed when the parent recorded this result. Legacy records lack a leaf.
  if (leafId && !opened.getEntry(leafId)) throw new Error("The saved agent checkpoint is missing.");
  const entries = opened.getBranch(leafId);
  const forked = SessionManager.create(opened.getCwd(), sessionDir, { parentSession: parentSessionFile });
  const copy = forked.getSessionFile();
  const header = forked.getHeader();
  if (!copy || !header) throw new Error("Cannot create a separate session for the resumed agent.");
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, [header, ...entries].map(entry => JSON.stringify(entry)).join("\n") + "\n", { flag: "wx" });
  return SessionManager.open(copy, sessionDir);
}

function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

/**
 * The parent's tools a subagent will not have, with their prompt guidelines, so
 * an inherited (append-mode) system prompt can drop their lines: the
 * orchestration tools (never given to subagents), tools its agent file denies,
 * built-ins it was not given, and tools of extensions it does not load. Tools of
 * inline extensions (no file path) are kept: they cannot be matched to the
 * child's extension list. Reads the parent's registry, so this is a best effort:
 * on any failure nothing is stripped.
 */
export function toolsChildLacks(
  pi: Pick<ExtensionAPI, "getAllTools"> | undefined,
  child: {
    toolNames: readonly string[];
    disallowed?: readonly string[];
    extensions: true | string[] | false;
    excludeExtensions?: readonly string[];
  },
): PromptTool[] {
  let all: ToolInfo[];
  try {
    all = pi?.getAllTools?.() ?? [];
  } catch {
    return [];
  }
  const builtins = new Set<string>([...BUILTIN_TOOL_NAMES, POWERSHELL_TOOL_NAME]);
  const own = new Set(child.toolNames);
  const denied = new Set(child.disallowed ?? []);
  const excluded = new Set((child.excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const listed = Array.isArray(child.extensions) ? new Set(child.extensions.map((n) => n.toLowerCase())) : undefined;
  const lacks = (tool: ToolInfo): boolean => {
    if (EXCLUDED_TOOL_NAMES.includes(tool.name) || denied.has(tool.name)) return true;
    const path = tool.sourceInfo?.path ?? "";
    if (builtins.has(tool.name) && (path === "" || path.startsWith("builtin:"))) return !own.has(tool.name);
    if (child.extensions === false) return true;
    if (path === "" || path.startsWith("<inline:")) return false;
    const canons = extensionCanonicalNames(path);
    if (canons.some((n) => excluded.has(n))) return true;
    return listed !== undefined && !listed.has("*") && !canons.some((n) => listed.has(n));
  };
  return all.filter(lacks).map((tool) => ({ name: tool.name, promptGuidelines: tool.promptGuidelines }));
}

/** The parent's active tools, or undefined when it cannot say (a stale or partial `pi`). */
function parentActiveTools(pi: Partial<Pick<ExtensionAPI, "getActiveTools">> | undefined): string[] | undefined {
  try {
    return pi?.getActiveTools?.();
  } catch {
    return undefined;
  }
}

/**
 * What the user turned off for the session, as tool names and `*` patterns. A
 * subagent must not bring it back:
 *
 *   - what `--exclude-tools` names;
 *   - built-ins missing from the parent's registry (`--tools`);
 *   - what `-name` in `--tools` or the `defaultTools` setting leaves out, unless
 *     the agent file lists its tools: those are defaults, and a list overrides
 *     them.
 *
 * A tool that is only inactive in the parent is not turned off: a parent that
 * delegates everything still gives its agents tools. A parent with no built-in
 * at all is the same case. `--tools` naming none of `grep`, `find` and `ls` says
 * nothing about them while `read` is there: they are off by default in Pi.
 *
 * The flags are read from the command line, as Pi does not hand them to
 * extensions.
 */
function toolsTurnedOff(
  pi: Partial<Pick<ExtensionAPI, "getAllTools" | "getActiveTools">> | undefined,
  settings: SettingsManager,
  agentConfig: AgentConfig | undefined,
): string[] {
  const flags = parseArgs(process.argv.slice(2));
  const off = [...(flags.excludeTools ?? [])];
  const addMissing = (names: readonly string[], present: ReadonlySet<string>): void => {
    if (names.some((n) => present.has(n))) off.push(...names.filter((n) => !present.has(n)));
  };
  let registered: ToolInfo[] = [];
  try {
    registered = pi?.getAllTools?.() ?? [];
  } catch { /* stale pi: nothing known to be off */ }
  const names = new Set(registered.map((t) => t.name));
  const searchUnnamed = names.has("read") && !["grep", "find", "ls"].some((n) => names.has(n));
  addMissing(searchUnnamed ? DEFAULT_ACTIVE_TOOLS : BUILTIN_TOOL_NAMES, names);

  const listed = agentConfig?.isDefault !== true && agentConfig?.builtinToolNames !== undefined;
  if (!listed) {
    // Pi applies them in order: a later `+name` brings the tool back.
    const dropped = (flags.tools ?? [])
      .filter((t, i, all) => t.startsWith("-") && all.lastIndexOf(`+${t.slice(1)}`) < i)
      .map((t) => t.slice(1));
    const defaults = (settings.getDefaultTools?.() ?? DEFAULT_ACTIVE_TOOLS).filter((n) => !dropped.includes(n));
    addMissing(DEFAULT_ACTIVE_TOOLS, new Set([...defaults, ...(parentActiveTools(pi) ?? [])]));
    off.push(...dropped.filter((n) => !DEFAULT_ACTIVE_TOOLS.includes(n)));
  }
  return off;
}

/** The built-ins Pi switches on when `defaultTools` does not change them. */
const DEFAULT_ACTIVE_TOOLS = ["read", "bash", "edit", "write"];

const readRawSettingsFile = createDiscoveryCache<string>(
  (path) => readFileSync(path, "utf-8"),
  64,
);

function readCachedSettingsText(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return readRawSettingsFile(path);
  } catch {
    return undefined;
  }
}

/**
 * Lock-free, stat-cached SettingsStorage for child sessions. Avoids 4x
 * `proper-lockfile` lock/read/unlock cycles (and up to 200 ms synchronous
 * spin-waits under concurrency) per spawn, while staying fresh on edits and
 * keeping any child writes isolated in memory.
 */
function createCachedChildSettingsManager(
  configCwd: string,
  agentDir: string,
  projectTrusted: boolean,
): SettingsManager {
  if (typeof SettingsManager.fromStorage !== "function") {
    return SettingsManager.create(configCwd, agentDir, { projectTrusted });
  }
  const globalPath = join(agentDir, "settings.json");
  const projectPath = join(configCwd, ".pi", "settings.json");
  let localGlobal: string | undefined;
  let localProject: string | undefined;
  const storage: Parameters<typeof SettingsManager.fromStorage>[0] = {
    withLock(scope, fn) {
      const targetPath = scope === "global" ? globalPath : projectPath;
      const current = scope === "global"
        ? (localGlobal ?? readCachedSettingsText(globalPath))
        : (localProject ?? readCachedSettingsText(projectPath));
      const next = fn(current);
      if (next !== undefined) {
        if (scope === "global") localGlobal = next;
        else localProject = next;
        mkdirSync(dirname(targetPath), { recursive: true });
        writeFileSync(targetPath, next, "utf-8");
      }
    },
  };
  return SettingsManager.fromStorage(storage, { projectTrusted });
}

/**
 * Safely resolve optional `createExtensionRuntime` export (may be omitted in
 * partial unit-test `vi.mock("@earendil-works/pi-coding-agent")` proxies).
 */
function getCreateExtensionRuntime(): (() => LoadExtensionsResult["runtime"]) | undefined {
  try {
    const fn = (piCodingAgent as { createExtensionRuntime?: () => LoadExtensionsResult["runtime"] }).createExtensionRuntime;
    return typeof fn === "function" ? fn : undefined;
  } catch {
    return undefined;
  }
}

/** Zero-I/O ResourceLoader for `noExtensions` subagents (Explore, Plan, isolated), optionally carrying cached skills. */
type SkillsResult = ReturnType<ResourceLoader["getSkills"]>;
const EMPTY_SKILLS_RESULT: SkillsResult = { skills: [], diagnostics: [] };
const STATIC_SKILLS_TTL_MS = 5_000;
const staticSkillsCache = new Map<string, { value: SkillsResult; at: number }>();
const staticSkillsInFlight = new Map<string, Promise<SkillsResult>>();

async function getCachedStaticSkills(
  loaderCwd: string,
  agentDir: string,
  settingsManager: SettingsManager,
  projectTrusted: boolean,
): Promise<SkillsResult> {
  const key = `${loaderCwd}\0${agentDir}\0${projectTrusted ? 1 : 0}`;
  const now = Date.now();
  const cached = staticSkillsCache.get(key);
  if (cached && now - cached.at < STATIC_SKILLS_TTL_MS) return cached.value;
  const inFlight = staticSkillsInFlight.get(key);
  if (inFlight) return inFlight;
  const load = (async (): Promise<SkillsResult> => {
    const probe = new DefaultResourceLoader({
      cwd: loaderCwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: false,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await runInChildSessionContext(() => probe.reload());
    const value = probe.getSkills();
    if (staticSkillsCache.size >= 32) {
      const oldest = staticSkillsCache.keys().next().value;
      if (oldest !== undefined) staticSkillsCache.delete(oldest);
    }
    staticSkillsCache.set(key, { value, at: Date.now() });
    return value;
  })().finally(() => {
    if (staticSkillsInFlight.get(key) === load) staticSkillsInFlight.delete(key);
  });
  staticSkillsInFlight.set(key, load);
  return load;
}

function createStaticResourceLoader(
  systemPrompt: string,
  createRuntime: () => LoadExtensionsResult["runtime"],
  skillsResult: SkillsResult = EMPTY_SKILLS_RESULT,
): ResourceLoader {
  const extensionsResult: LoadExtensionsResult = {
    extensions: [],
    errors: [],
    runtime: createRuntime(),
  };
  const emptyPrompts = { prompts: [], diagnostics: [] };
  const emptyThemes = { themes: [], diagnostics: [] };
  const emptyAgentsFiles = { agentsFiles: [] };
  const emptyAppend: string[] = [];
  const emptyAppendSources: Array<{ path: string }> = [];
  return {
    getExtensions: () => extensionsResult,
    getSkills: () => skillsResult,
    getPrompts: () => emptyPrompts,
    getThemes: () => emptyThemes,
    getAgentsFiles: () => emptyAgentsFiles,
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => emptyAppend,
    getAppendSystemPromptSources: () => emptyAppendSources,
    extendResources: () => {},
    reload: async () => {},
  };
}

// Factories queue registrations before extensionsOverride filters the child.
// Pi flushes those queues into the shared runtime when creating the session.
// A duplicate would replace a live parent router with the child's closures.
function filterChildRegistrations({ extensions, runtime }: LoadExtensionsResult, registry: ExtensionContext["modelRegistry"]): void {
  if (!runtime.pendingProviderRegistrations?.length && !runtime.pendingNativeProviderRegistrations?.length
    && !runtime.pendingVirtualModelRegistrations?.length) return;
  const enabled = new Set(extensions.map(e => e.path));
  const existing = new Set(registry.getRegisteredProviderIds());
  runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter(
    r => enabled.has(r.extensionPath) && !existing.has(r.name),
  );
  runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter(
    r => enabled.has(r.extensionPath) && !existing.has(r.provider.id),
  );
  runtime.pendingVirtualModelRegistrations = runtime.pendingVirtualModelRegistrations.filter(
    r => enabled.has(r.extensionPath) && !registry.find(r.definition.provider, r.definition.id),
  );
}

export async function runAgent(
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
): Promise<RunResult> {
  const agentConfig = options.agentConfig ?? getAgentConfig(type);
  const config = getConfig(type, options.agentConfig);
  const needsInheritedPrompt = (agentConfig?.promptMode ?? config.promptMode) === "append";

  // Everything this run needs from the parent's context, read before the first
  // await: a background agent keeps running across a session switch, and Pi
  // invalidates the old session's ctx then (every read throws). The values are
  // the parent's as of the spawn — its current model and thinking level.
  const parent = {
    cwd: ctx.cwd,
    projectTrusted: isProjectTrustedBy(ctx),
    systemPrompt: needsInheritedPrompt ? ctx.getSystemPrompt() : undefined,
    model: ctx.model,
    modelRegistry: ctx.modelRegistry,
    thinkingLevel: ctx.thinkingLevel,
    sessionFile: ctx.sessionManager?.getSessionFile?.(),
    sessionId: ctx.sessionManager?.getSessionId?.(),
    conversation: options.inheritContext ? buildParentContext(ctx) : "",
  };

  // Resolve working directory: worktree override > parent cwd
  const effectiveCwd = options.cwd ?? parent.cwd;
  // Filesystem work happens in effectiveCwd; config discovery in configCwd.
  // They differ only for SpawnOptions.cwd spawns (config stays with the parent).
  const configCwd = options.configCwd ?? effectiveCwd;

  const env = await detectEnv(options.pi, effectiveCwd);
  const pace1 = paceAgentLaunch(options.signal);
  if (pace1) await pace1;
  const projectTrusted = parent.projectTrusted;

  // Get parent system prompt for append-mode agents
  const parentSystemPrompt = parent.systemPrompt;

  // Build prompt extras (memory, skill preloading)
  const extras: PromptExtras = {};
  if (options.worktreeBase) extras.worktreeBase = options.worktreeBase;
  if (options.workflow && !options.structuredOutput) extras.workflowChild = true;

  // Resolved here, not by each caller: mention and RPC spawns pass no `isolated`,
  // and the agent file's value must hold on every path.
  const isolated = agentConfig?.isolated ?? options.isolated;
  // Resolve extensions/skills: isolated overrides to false
  const extensions = isolated ? false : config.extensions;
  // Nulling excludes under isolated also suppresses the orphaned-exclude warning —
  // isolation is an intentional override, not a misconfiguration.
  const excludeExtensions = isolated ? undefined : config.excludeExtensions;
  const skills = isolated ? false : config.skills;

  // Skill preloading: when skills is string[], preload their content into prompt
  if (Array.isArray(skills)) {
    const loaded = preloadSkills(skills, configCwd, { project: projectTrusted });
    if (loaded.length > 0) {
      extras.skillBlocks = loaded;
    }
  }

  const agentDir = getAgentDir();
  // The parent's trust decision, not a fresh default of "trusted": a child must
  // not load the project extensions, settings (`shellCommandPrefix`, packages)
  // or skills its parent refused. One manager, shared by the loader and the
  // session, so both read the project through the same decision.
  const settingsManager = createCachedChildSettingsManager(configCwd, agentDir, projectTrusted);

  const turnedOff = toolsTurnedOff(options.pi, settingsManager, agentConfig);
  const withoutTurnedOff = (names: string[]) => names.filter((n) => !matchesToolPattern(n, turnedOff));
  let toolNames = withoutTurnedOff(getToolNamesForType(type, options.agentConfig));
  // The parent's shell is `powershell`: an agent that may run commands gets that one.
  if (
    agentConfig?.disallowedTools?.includes("bash") !== true
    && getToolNamesForType(type, options.agentConfig).includes("bash")
    && !toolNames.includes(POWERSHELL_TOOL_NAME)
    && parentActiveTools(options.pi)?.includes(POWERSHELL_TOOL_NAME)
  ) {
    toolNames = [...toolNames, POWERSHELL_TOOL_NAME];
  }

  // Persistent memory: detect write capability and branch accordingly.
  // Account for disallowedTools — a tool in the base set but on the denylist is not truly available.
  // Project and local memory live in the real project, not in a worktree copy:
  // the copy is deleted when the agent finishes, and its memory with it.
  const memoryCwd = options.configCwd ?? options.worktreeBase ?? configCwd;
  // Project and local memory are project files, used only where the project's
  // agent files would be (see isProjectCodeTrusted).
  const memoryAllowed = agentConfig?.memory === "user"
    || (agentConfig?.memory !== undefined && isProjectCodeTrusted(projectTrusted, memoryCwd));
  if (agentConfig?.memory && !memoryAllowed) {
    options.onToolActivity?.({
      type: "end",
      toolName: `memory-error:${agentConfig.memory} memory of agent "${type}" was not loaded — the project is not trusted (trust it with /trust)`,
    });
  }
  if (agentConfig?.memory && memoryAllowed) {
    const existingNames = new Set(toolNames);
    const denied = agentConfig.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;
    const effectivelyHas = (name: string) => existingNames.has(name) && !denied?.has(name);
    const hasWriteTools = effectivelyHas("write") || effectivelyHas("edit");

    if (hasWriteTools) {
      // Read-write memory: add any missing memory tool names (read/write/edit)
      const extraNames = withoutTurnedOff(getMemoryToolNames(existingNames));
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildMemoryBlock(agentConfig.name, agentConfig.memory, memoryCwd);
    } else {
      // Read-only memory: only add read tool name, use read-only prompt
      const extraNames = withoutTurnedOff(getReadOnlyMemoryToolNames(existingNames));
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, memoryCwd);
    }
  }

  // The parent's prompt lists the parent's tools and their guidelines; an
  // append-mode child inherits it, so drop the lines of tools it will not have.
  const inheritedPrompt = needsInheritedPrompt && parentSystemPrompt
    ? memoizedStripToolLines(
        inheritedInstructions(parentSystemPrompt, parent.cwd),
        toolsChildLacks(options.pi, {
          toolNames,
          disallowed: agentConfig?.disallowedTools,
          extensions,
          excludeExtensions,
        }),
      ) || undefined
    : parentSystemPrompt;

  // Build system prompt from agent config (memoized inside buildAgentPrompt)
  let systemPrompt: string;
  if (agentConfig) {
    systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, inheritedPrompt, extras);
  } else {
    // Unknown type fallback: spread the canonical general-purpose config (defensive —
    // unreachable in practice since index.ts resolves unknown types before calling runAgent).
    const fallback = DEFAULT_AGENTS.get("general-purpose");
    if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
    systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, inheritedPrompt, extras);
  }

  // When skills is string[], we've already preloaded them into the prompt.
  // Still pass noSkills: true since we don't need the skill loader to load them again.
  const noSkills = skills === false || Array.isArray(skills);

  // Extension loading:
  // - true  → all default-discovered extensions
  // - false → none (noExtensions)
  // - string[] → loader-level allowlist. Bare names keep the matching
  //   default-discovered extension; path entries load that extension fresh;
  //   "*" keeps all default-discovered extensions. Excluded extensions never
  //   bind handlers or register tools (their factory still runs once).
  //
  // Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
  // buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
  // would defeat prompt_mode: replace and isolated: true. Parent context, if
  // wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
  // is embedded in systemPromptOverride) or inherit_context (conversation).
  // `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
  // the LLM. They do NOT control loading — `extensions:` is the sole authority for
  // which extensions load. `ext:foo` against an extension that `extensions:` excluded
  // is an orphan and warns after reload. `isolated` means no extension tools at all.
  const { extNames, narrowing } = parseExtSelectors(
    isolated ? [] : (agentConfig?.extSelectors ?? []),
  );
  const noExtensions = extensions === false;

  // A path entry loads that file as code, even where Pi itself would load no
  // project extension. From a project agent file it is therefore honoured only
  // when the project is trusted to run its own code; otherwise it is dropped
  // with a warning and the agent runs without it.
  let extensionEntries = Array.isArray(extensions) ? extensions : undefined;
  if (extensionEntries && agentConfig?.source === "project" && extensionEntries.some(isExtensionPathEntry)) {
    const projectRoot = agentConfig.sourcePath ? dirname(dirname(dirname(agentConfig.sourcePath))) : configCwd;
    if (!isProjectCodeTrusted(projectTrusted, projectRoot)) {
      for (const entry of extensionEntries.filter(isExtensionPathEntry)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:extension path "${entry}" in project agent "${type}" was not loaded — the project is not trusted to run its own code (trust it with /trust)`,
        });
      }
      extensionEntries = extensionEntries.filter((entry) => !isExtensionPathEntry(entry));
    }
  }
  const extensionsSpec = extensionEntries ? parseExtensionsSpec(extensionEntries, configCwd) : undefined;
  const keepNames = extensionsSpec?.names ?? new Set<string>();
  // `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
  // Plain canonical names only (case-insensitive). Note: excluded extensions'
  // factories still run once during reload() (see comment above) — exclusion
  // suppresses handler binding and tool registration; it is not a sandbox.
  const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const hasExcludes = excludeNames.size > 0;
  // The override filters loaded extensions down to `keepNames` minus `excludeNames`.
  // It's only needed when we're neither loading everything without excludes
  // (`extensions: true` or a `"*"` wildcard) nor nothing (`noExtensions`).
  const loadAll = extensions === true || extensionsSpec?.wildcard === true;
  const additionalExtensionPaths = extensionsSpec?.paths.length ? extensionsSpec.paths : undefined;
  // Pre-filter discovered set, captured by the override — the exclude-typo warning
  // must compare against this, not the surviving set (absence from survivors is
  // an exclude *succeeding*).
  let discoveredNames: Set<string> | undefined;
  const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
    noExtensions || (loadAll && !hasExcludes)
      ? undefined
      : (base) => {
          discoveredNames = new Set(
            base.extensions.filter((e) => e.path !== TOOL_SCOPE_GUARD_PATH).flatMap((e) => extensionCanonicalNames(e.path)),
          );
          return {
            ...base,
            extensions: base.extensions.filter((e) => {
              if (e.path === TOOL_SCOPE_GUARD_PATH) return true; // ours, not a user extension
              const canons = extensionCanonicalNames(e.path);
              if (canons.some((n) => excludeNames.has(n))) return false; // exclude wins
              return loadAll || canons.some((n) => keepNames.has(n));
            }),
          };
        };

  // Only with extensions loaded: under `noExtensions` the static allowlist
  // already gates the registry itself (see installExtensionToolScope).
  const toolScopeGuard = noExtensions ? undefined : createToolScopeGuard();
  const createRuntimeFn = getCreateExtensionRuntime();
  // Anchor worktree loader cwd to `worktreeBase` when no worktree-local `.pi/extensions`
  // overrides exist, preventing Pi's global jiti `extensionCache` from clearing on every
  // worktree spawn.
  const loaderCwd =
    options.worktreeBase
    && !options.configCwd
    && createRuntimeFn !== undefined
    && !existsSync(join(configCwd, ".pi", "extensions"))
      ? options.worktreeBase
      : configCwd;
  let loader: ResourceLoader;
  let eventBus: EventBus | undefined;
  if (noExtensions && createRuntimeFn !== undefined) {
    const skillsResult = noSkills
      ? EMPTY_SKILLS_RESULT
      : await getCachedStaticSkills(loaderCwd, agentDir, settingsManager, projectTrusted);
    loader = createStaticResourceLoader(systemPrompt, createRuntimeFn, skillsResult);
  } else {
    const disabledBuiltins = disabledBuiltinExtensions(keepNames.has("builtin:mcp"));
    eventBus = createEventBus();
    loader = new DefaultResourceLoader({
      cwd: loaderCwd,
      agentDir,
      settingsManager,
      eventBus,
      noExtensions,
      additionalExtensionPaths,
      extensionFactories: [
        ...builtinExtensionFactories(),
        ...(toolScopeGuard ? [toolScopeGuard.extension] : []),
      ],
      disabledBuiltinExtensions: disabledBuiltins,
      extensionsOverride,
      noSkills,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => systemPrompt,
      appendSystemPromptOverride: () => [],
    });
    await runInChildSessionContext(() => loader.reload());
  }

  // Plain entries in `tools:` are expected to be built-in names (extension tools
  // go through `ext:`), so an unknown name there is unambiguously a typo. Previously
  // this produced a silently broken agent (#75) — pi-mono accepted the bogus name
  // into the allowlist, then dropped it at registration with no signal back.
  if (agentConfig?.builtinToolNames?.length) {
    const knownBuiltins = new Set([...BUILTIN_TOOL_NAMES, POWERSHELL_TOOL_NAME]);
    for (const name of agentConfig.builtinToolNames) {
      if (!knownBuiltins.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
        });
      }
    }
  }

  // MCP tools come from extensions, so with none loaded these entries cannot match.
  if (agentConfig?.mcpToolPatterns && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `tools-error:${agentConfig.mcpToolPatterns.join(", ")} requested by agent "${type}" need extensions, but it loads none`,
    });
  }

  // A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
  // than aborts. Two distinct misconfigurations to catch:
  //   - `extensions: [foo]` but no extension named foo was discovered (typo or
  //     path that failed to load — path entries fold their canonical name into
  //     `keepNames`, so this covers them too).
  //   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
  //     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
  //     loading is `extensions:`-authoritative.
  // An exclude_extensions: alongside extensions: false is contradictory — nothing
  // loads, so there is nothing to exclude.
  if (hasExcludes && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
    });
  }
  // Exclude typo check: compares against the PRE-filter discovered set (an excluded
  // name absent from the surviving set is the exclude working as intended). Also
  // flags path-like and "*" entries — excludes are plain names only.
  if (hasExcludes && discoveredNames) {
    for (const name of excludeNames) {
      // A disabled built-in (MCP, by default) is never discovered, and excluding it is still valid.
      if (!discoveredNames.has(name) && !BUILTIN_EXTENSION_PATHS.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
        });
      }
    }
  }
  if (keepNames.size > 0 || extNames.size > 0) {
    const survivingNames = new Set(
      loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)),
    );
    for (const name of keepNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: excludeNames.has(name)
            ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
            : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
        });
      }
    }
    for (const name of extNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
        });
      }
    }
  }

  // Resolve model: explicit option > config.model > parent model
  const model = options.model ?? resolveDefaultModel(
    parent.model, parent.modelRegistry, agentConfig?.model,
  );
  // Spawns that pass no model (mentions, RPC, the scheduler) resolve the agent
  // file's here, by exact provider/id only. A pin that falls back to the parent
  // still runs, but says so rather than passing the parent's model off as it.
  const configModel = agentConfig?.model;
  const configModelUnused = options.model === undefined && configModel !== undefined && model === parent.model
    && !(model && `${model.provider}/${model.id}`.toLowerCase() === configModel.toLowerCase());
  const modelNote = configModelUnused
    ? unresolvedModelNote(configModel, "did not match an available model's exact provider/id", model ?? "the session's default model")
    : undefined;

  // Omitting this SDK option uses saved settings, not the live parent's effort.
  // A reopened session keeps the level it ran with — saved in its file —
  // unless explicitly overridden: neither the parent's current level nor the
  // type's frontmatter (which may have changed since) replaces it.
  const thinkingLevel = options.thinkingLevel
    ?? (options.resumeSessionFile ? undefined : agentConfig?.thinking ?? parent.thinkingLevel);

  const disallowedSet = agentConfig?.disallowedTools
    ? new Set(agentConfig.disallowedTools)
    : undefined;

  // Nested delegation tools (opt-in, ownership-scoped). Empty unless the agent
  // set `allowed_subagents` and a nestedRuntime was provided — and never when
  // isolated. Their names collide with EXCLUDED_TOOL_NAMES by design, so the
  // scoping below re-admits them explicitly (registry deny + active-set narrow).
  const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
  // At (or past) the cap this agent can never spawn, so it can never own a child
  // to fetch from or steer either — inject nothing rather than three tools whose
  // every call is an error. This is also what makes `maxSubagentDepth` 0/1 mean
  // "nesting off" instead of "nesting always fails".
  const nestedRuntime = options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth
    ? options.nestedRuntime
    : undefined;
  const nestedTools = agentConfig?.allowedSubagents && nestedRuntime && !isolated
    ? createNestedSubagentTools({
        manager: nestedRuntime.manager,
        pi: options.pi,
        parentAgentId: nestedRuntime.parentAgentId,
        depth: nestedRuntime.depth,
        maxSubagentDepth: effectiveMaxDepth,
        allowedSubagents: agentConfig.allowedSubagents,
        configCwd,
        // The project's agent files need the user's agreement, as at the top level.
        projectTrusted: isProjectCodeTrusted(projectTrusted, parent.cwd),
      })
    : [];
  const nestedToolNames = new Set(nestedTools.map(tool => tool.name));

  // The `agent({ schema })` contract: this child reports its answer by calling
  // StructuredOutput, and `structuredJson` below is what the caller reads. The
  // schema was already compiled by whoever asked for it, so a bad one failed
  // before any of this ran.
  const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
  const structuredTools = options.structuredOutput && structuredCapture
    ? [createStructuredOutputTool(options.structuredOutput, structuredCapture)]
    : [];
  const structuredToolNames = new Set(structuredTools.map(tool => tool.name));
  // Re-admitted together at every gate below. Kept as one set so a new injected
  // tool cannot be added to some of the three gates and forgotten at the rest.
  //
  // `disallowed_tools` is applied HERE rather than at the gates, because the two
  // kinds answer to it differently: a nested delegation tool is an opt-in the
  // agent's own frontmatter can take back, while StructuredOutput exists only
  // because this call asked for a schema — removing it would make the request
  // unsatisfiable by construction rather than merely restricted.
  const readmitToolNames = new Set([
    ...[...nestedToolNames].filter(name => !disallowedSet?.has(name)),
    ...structuredToolNames,
  ]);

  // ─── Tool scoping ───────────────────────────────────────────────────────
  //
  // Some extensions register their tools ASYNCHRONOUSLY, long after the
  // `loader.reload()` above: pi-mcp calls registerTool from `session_start`
  // (once its MCP servers connect), context-mode from `before_agent_start`.
  // That is deliberate on their part — eagerly spawning an MCP bridge during
  // extension discovery orphans child processes on pi's non-agent code paths
  // (--help, config, trust probing).
  //
  // So the tool set cannot be snapshotted here. pi's `allowedToolNames` gates
  // tool *registration* (`_refreshToolRegistry`'s `isAllowedTool`), not merely
  // the active set, and is frozen at construction — a name absent from the
  // snapshot is dropped forever, even once the tool actually registers (#125).
  //
  // Whenever extensions are in play we therefore:
  //   - leave `allowedToolNames` unset, so pi's live gate admits tools whenever
  //     they register;
  //   - express the name-stable, permanent part of the scope (our own
  //     orchestration tools, built-ins the agent didn't ask for, what the user
  //     turned off and `disallowedTools`) as `excludeTools`, which pi re-applies
  //     on every registry refresh;
  //   - enforce `ext:` narrowing on the ACTIVE set via the live `inScope()`
  //     predicate installed after bind — the active set is what the LLM sees,
  //     so a registry tool that is never activated is invisible and uncallable.
  //
  // `noExtensions`/`isolated` keeps the historical static allowlist: nothing
  // async can appear there, and a hard registry gate is the correct boundary.
  const builtinToolNameSet = new Set(toolNames);

  let sessionTools: string[] | undefined;
  let sessionExcludeTools = turnedOff;
  if (noExtensions) {
    // Strict allowlist: built-ins the agent asked for, plus any opt-in nested
    // tools (whose names would otherwise be dropped as EXCLUDED_TOOL_NAMES).
    sessionTools = [
      ...toolNames.filter(
        (t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t),
      ),
      ...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
      // Not filtered through `disallowedSet`, unlike the nested tools above:
      // the caller asked for a schema, and removing the only tool that can
      // satisfy it would make the request unsatisfiable by construction rather
      // than merely restricted.
      ...structuredToolNames,
    ];
  } else {
    // Deny the orchestration tools EXCEPT the nested ones this agent opted into —
    // those are injected as customTools and must survive the registry gate.
    const denyTools = new Set<string>(
      EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t)),
    );
    // Keep only the built-ins the agent asked for — deny the rest.
    for (const name of [...BUILTIN_TOOL_NAMES, POWERSHELL_TOOL_NAME]) {
      if (!builtinToolNameSet.has(name)) denyTools.add(name);
    }
    if (disallowedSet) {
      // disallowed_tools wins even over an opt-in nested tool of the same name.
      // Not over StructuredOutput, though — see the allowlist branch above.
      for (const name of disallowedSet) {
        if (!structuredToolNames.has(name)) denyTools.add(name);
      }
    }
    sessionExcludeTools = [...denyTools, ...turnedOff];
  }

  const configuredSessionDir = resolveConfiguredSessionDir(agentConfig?.sessionDir, effectiveCwd);
  const defaultSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
  // Frontmatter wins when it says anything; otherwise the project default,
  // which `rememberAgents` supplies for top-level agents only. Same precedence
  // as `outputTranscript`.
  const persistSession = agentConfig?.persistSession ?? rememberAgents;
  // A folder named after the spawning session, beside its file. pi reads a
  // sessions folder one level deep, so `pi --continue`, `/resume` and
  // `pi --session <id>` never pick a subagent's conversation. A parent with no
  // file (`--no-session`, a bare ctx) has nowhere to nest it.
  // `PI_SUBAGENT_SESSION_DIR` puts them all in one folder instead, for a host
  // whose tools read every session of a run from one place.
  const childSessionDir = configuredSessionDir
    ?? resolveConfiguredSessionDir(process.env.PI_SUBAGENT_SESSION_DIR || undefined, parent.cwd)
    ?? (parent.sessionFile && parent.sessionId ? join(dirname(parent.sessionFile), parent.sessionId) : defaultSessionDir);
  const sessionManager = options.resumeSessionFile
    // Reopening an existing conversation: the file already carries its own
    // header (cwd, parent) and history, so none of the create-time options
    // apply. `sessionDir` decides where the copy goes when another parent
    // resumes it, and a later /new or /branch off it.
    ? reopenSession(options.resumeSessionFile, parent.sessionFile, childSessionDir, options.resumeLeafId)
    : persistSession
      ? SessionManager.create(effectiveCwd, childSessionDir, {
          // Optional metadata: a resume compares it to tell whose child this
          // is (reopenSession). Until `rememberAgents` this ran solely for the rare
          // `persist_session: true` agent; now it runs for every spawn, so a
          // context without a session manager (a bare programmatic ctx) must
          // still persist rather than take the whole spawn down.
          parentSession: parent.sessionFile,
        })
      : SessionManager.inMemory(effectiveCwd);

  // Pi 0.80.8 replaced createAgentSession's modelRegistry option with
  // modelRuntime, but ExtensionContext still exposes only the registry facade.
  // Pass both so the full supported Pi range retains the parent's providers.
  const parentModelRuntime = (parent.modelRegistry as unknown as { runtime?: unknown }).runtime;
  const sessionOpts: Parameters<typeof createAgentSession>[0] & {
    modelRegistry: ExtensionContext["modelRegistry"];
    modelRuntime?: unknown;
  } = {
    cwd: effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager,
    modelRegistry: parent.modelRegistry,
    // `as never` is what keeps this assignable across the supported Pi range:
    // pre-0.80.8 the field exists only via the `modelRuntime?: unknown` shim
    // above, while newer Pi types it as `ModelRuntime` — a shape an opaque
    // `unknown` read off the private facade field can never satisfy.
    ...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime as never }),
    model,
    tools: sessionTools,
    customTools: [...nestedTools, ...structuredTools],
    resourceLoader: loader,
  };
  if (sessionExcludeTools.length > 0) {
    sessionOpts.excludeTools = sessionExcludeTools;
  }
  if (thinkingLevel) {
    sessionOpts.thinkingLevel = thinkingLevel;
  }

  if (!noExtensions) filterChildRegistrations(loader.getExtensions(), parent.modelRegistry);
  const { session } = await runInChildSessionContext(() => createAgentSession(sessionOpts));
  if (toolScopeGuard) toolCallBoundSessions.add(session);

  const baseSessionName = agentConfig?.name ?? type;
  session.setSessionName(
    options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName,
  );

  // Bind extensions so that session_start fires and extensions can initialize
  // (e.g. loading credentials, setting up state). Tool gating already happened
  // at session construction via the `tools:` allowlist above — no separate
  // post-bind filter is needed. All ExtensionBindings fields are optional.
  const activeBeforeBind = noExtensions ? [] : session.getActiveToolNames();
  await session.bindExtensions({
    onError: (err) => {
      options.onToolActivity?.({
        type: "end",
        toolName: `extension-error:${err.extensionPath}`,
      });
    },
  });

  // With `allowedToolNames` unset, the registry is scoped by `excludeTools` but
  // the ACTIVE set still needs managing: pi activates only its four default
  // built-ins at turn 1, and `ext:` narrowing has no registry-level expression
  // (we can't deny the name of a tool that hasn't registered yet). Both are
  // handled below by re-deriving scope from the loader's live extension maps —
  // `registerTool` writes into those same maps, so late arrivals are judged too.
  if (!noExtensions) {
    const activeAfterBind = new Set(session.getActiveToolNames());
    installExtensionToolScope(session, {
      loader: loader as DefaultResourceLoader,
      toolNames,
      disallowedSet,
      extNames,
      narrowing,
      mcpToolPatterns: agentConfig?.mcpToolPatterns,
      turnedOff: new Set(activeBeforeBind.filter((name) => !activeAfterBind.has(name))),
      readmitToolNames,
      guard: toolScopeGuard,
    });
  }

  if (eventBus && !noExtensions) {
    const jobs = loader.getExtensions().extensions.find(e =>
      e.tools.has("bg_run") && e.tools.has("bg_wait") && e.tools.has("bg_stop") &&
      e.handlers.has("session_shutdown") && e.handlers.has("session_start"));
    childExtensions.set(session, { bus: eventBus, jobs });
  }
  options.onSessionCreated?.(session);

  // Build the effective prompt: optionally prepend parent context
  let effectivePrompt = prompt;
  if (options.inheritContext && parent.conversation) {
    effectivePrompt = parent.conversation + prompt;
  }

  const pace2 = paceAgentLaunch(options.signal);
  if (pace2) await pace2;
  let structuredRetried = false;
  const maxTurns = resolveEffectiveMaxTurns(type, options.maxTurns, agentConfig);
  const run = await driveSession(session, effectivePrompt, {
    children: nestedTools.length > 0 ? nestedRuntime : undefined,
    onDetachedPrompt: options.onDetachedPrompt,
    maxTurns,
    signal: options.signal,
    onTurnEnd: options.onTurnEnd,
    onTextDelta: options.onTextDelta,
    onToolActivity: options.onToolActivity,
    onAssistantUsage: options.onAssistantUsage,
    onCompaction: options.onCompaction,
    // One more prompt when a schema was asked for and nothing usable came back
    // — the model answered in prose, or only ever called the tool invalidly.
    // Sent inside driveSession, so the turn tracking, the text collector and
    // above all the abort forwarding are still live: torn down first, a retry
    // would be unkillable.
    followUp: () => {
      if (structuredCapture === undefined || structuredCapture.json !== undefined) return undefined;
      structuredRetried = true;
      return structuredRetryPrompt(structuredCapture);
    },
    answered: () => structuredCapture?.json !== undefined,
  });

  // A child asked for structured output that never gave any has failed, however
  // articulate its prose was. Reported through `failure` so it travels the same
  // path as a provider error rather than arriving as a successful empty answer.
  const structuredFailure = structuredCapture !== undefined && structuredCapture.json === undefined
    ? structuredCapture.lastError !== undefined
      ? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
      : "The agent did not report its answer through StructuredOutput."
    : undefined;
  return {
    responseText: run.responseText,
    session,
    aborted: run.aborted,
    steered: run.steered,
    failure: run.failure ?? structuredFailure,
    maxTurns,
    ...(modelNote !== undefined ? { modelNote } : {}),
    ...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
    ...(structuredRetried ? { structuredRetried } : {}),
  };
}

/** Callbacks and limits for one run of prompts on a session (first run or resume). */
export interface DriveOptions {
  /** A watchdog may end the run before the underlying tool stops writing. */
  onDetachedPrompt?: (pending: Promise<unknown>) => void;
  children?: { manager: NestedAgentManager; parentAgentId: string };
  /** Turn limit for this run. undefined = unlimited. */
  maxTurns?: number;
  signal?: AbortSignal;
  onTurnEnd?: (turnCount: number) => void;
  onTextDelta?: (delta: string, fullText: string) => void;
  onToolActivity?: (activity: ToolActivity) => void;
  onAssistantUsage?: (usage: LifetimeUsage) => void;
  onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
  /**
   * An extra prompt to send once the main prompt (and any stuck-tool recovery)
   * has finished, unless the run was aborted. Returns undefined for none.
   */
  followUp?: () => string | undefined;
  /** The answer has arrived another way (a `StructuredOutput` call): an empty final reply is then no failure. */
  answered?: () => boolean;
}

export interface DriveResult {
  responseText: string;
  /** Hard-aborted: max_turns + grace turns exceeded, or stuck tools past the recovery limit. */
  aborted: boolean;
  /** Steered to wrap up at the soft turn limit. */
  steered: boolean;
  failure?: string;
}

/**
 * Send a prompt to a session and enforce the run's limits: the soft turn limit
 * (steer), the grace turns (hard abort), the per-tool timeout and its watchdog
 * recovery. Shared by a first run and a resume, so a resumed agent is bounded
 * exactly like a fresh one. The turn count starts at zero for every run.
 */
export async function driveSession(session: AgentSession, prompt: string, options: DriveOptions): Promise<DriveResult> {
  const child = childExtensions.get(session);
  if (child?.closing && child.jobs) {
    await child.closing;
    await jobLifecycle(session, child.jobs, "session_start");
    child.closing = undefined;
  }
  const toolTimeouts = installToolTimeouts(session);

  let turnCount = 0;
  const maxTurns = options.maxTurns;
  let softLimitReached = false;
  let aborted = false;

  let collectedText = "";
  // This run's turns as they finish. Compaction can shrink `session.messages`
  // below the count taken before the prompt, so an index into it cannot say
  // which messages are this run's; the events can.
  let lastAssistant: AssistantMessage | undefined;
  let lastAssistantText = "";
  // Every answer the run gave: the text of each turn that ended without a tool
  // call. A steer or a nested agent's result can prompt the agent again after
  // its report, and the reply to that must not replace the report.
  const answers: string[] = [];
  let sawPrompt = false;
  // A cut report stays open across empty turns and late steers. A tool call
  // means the cut text was narration instead. Pi may also retry the entire
  // last turn after compaction, replacing just that turn's contribution.
  let continuing = false;
  let beforeCut: string | undefined;
  const onTextDelta = options.onTextDelta;
  const unsubTurns = session.subscribe((event: AgentSessionEvent) => {
    switch (event.type) {
      case "message_update":
        if (event.assistantMessageEvent.type === "text_delta") {
          const delta = event.assistantMessageEvent.delta;
          collectedText += delta;
          if (onTextDelta) {
            onTextDelta(delta, collectedText);
          }
        }
        break;
      case "message_start":
        // Pi stores steering as another user message. Mark it in the child
        // file only, so crash recovery can distinguish it from a new run.
        if (event.message.role === "user") {
          if (sawPrompt && session.sessionManager?.getSessionFile?.()) {
            try { session.sessionManager.appendCustomEntry(CONTINUATION_ENTRY); } catch { /* best effort */ }
          }
          sawPrompt = true;
        }
        if (event.message.role === "assistant") {
          collectedText = "";
        }
        break;
      case "tool_execution_start":
        if (continuing) answers.pop();
        continuing = false;
        options.onToolActivity?.({ type: "start", toolName: event.toolName });
        break;
      case "tool_execution_end":
        options.onToolActivity?.({ type: "end", toolName: event.toolName });
        break;
      case "turn_end":
        turnCount++;
        options.onTurnEnd?.(turnCount);
        // A turn without tool calls is an answer: nothing is left to wrap up or cut off.
        if (maxTurns != null && event.toolResults.length > 0) {
          if (!softLimitReached && turnCount >= maxTurns) {
            softLimitReached = true;
            session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
          } else if (softLimitReached && turnCount >= maxTurns + graceTurns) {
            aborted = true;
            session.abort();
          }
        }
        break;
      case "message_end":
        if (event.message.role === "assistant") {
          lastAssistant = event.message;
          const raw = extractText(event.message.content);
          const text = raw.trim();
          lastAssistantText = text || lastAssistantText;
          if (event.message.stopReason === "length") beforeCut = continuing ? answers.at(-1) : undefined;
          if (text && isAnswer(event.message)) {
            const whole = event.message.stopReason === "length" ? raw : raw.trimEnd();
            if (continuing) answers[answers.length - 1] += whole;
            else answers.push(whole.trimStart());
            continuing = event.message.stopReason === "length";
          }
          const u = (event.message as any).usage;
          if (u) options.onAssistantUsage?.({
            input: u.input ?? 0,
            output: u.output ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            cacheRead: u.cacheRead ?? 0,
            cost: u.cost?.total ?? 0,
          });
        }
        break;
      case "compaction_end":
        if (!event.aborted && event.result) {
          if (event.willRetry && lastAssistant?.stopReason === "length" && isAnswer(lastAssistant)
            && extractText(lastAssistant.content).trim()) {
            answers.pop();
            continuing = beforeCut !== undefined;
            if (beforeCut !== undefined) answers.push(beforeCut);
          }
          options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
        }
        break;
    }
  });

  const cleanupAbort = forwardAbortSignal(session, options.signal);

  // Boundary for the history fallback, used only when no assistant event
  // arrived: only assistant messages from here on are this run's. A resumed
  // session already holds prior turns, and a failed resume must not surface
  // the previous answer (#144).
  const startLen = session.messages.length;
  const final = () => lastAssistant ?? finalAssistant(session, startLen);
  /** How the run's last reply fell short, unless the answer is there already: given before it, or through a tool. */
  const unfinished = (): UnfinishedReply | undefined => {
    const how = unfinishedReply(final());
    if (options.answered?.() || (how === "empty" && answers.length > 0 && !continuing)) return undefined;
    return how;
  };
  const answerText = (): string => {
    const last = final();
    const streamed = collectedText.trim();
    // Cut off mid-turn (stopped, failed, out of turns): the partial text follows whatever was already answered.
    if (last === undefined || !isAnswer(last)) {
      const partial = streamed || (lastAssistant ? lastAssistantText : getLastAssistantText(session, startLen));
      return [...answers, ...(partial && partial !== answers.at(-1) ? [partial] : [])].join("\n\n").trim();
    }
    if (answers.length > 0) return answers.join("\n\n").trim();
    const earlier = streamed || lastAssistantText || getLastAssistantText(session, startLen);
    if (!earlier || extractText(last.content).trim()) return earlier;
    return `(The agent's final message was empty. Its last text before that:)\n${earlier}`;
  };
  // One prompt, raced against the watchdog's escalation. False when the run is
  // stuck in a tool that ignored the abort: the prompt is left behind (its
  // eventual settle is swallowed) and the run ends here as aborted.
  const children = options.children;
  // A resumed turn must not replay unread children of a previous, interrupted run.
  const startedAt = Date.now();
  const send = async (text: string, expanded = false): Promise<boolean> => {
    const sent = expanded ? session.prompt(text, { expandPromptTemplates: false }) : session.prompt(text);
    const outcome = await Promise.race([sent.then(() => "done" as const), toolTimeouts.stuck.then(() => "stuck" as const)]);
    if (outcome === "done") return true;
    sent.catch(() => {});
    options.onDetachedPrompt?.(sent);
    aborted = true;
    return false;
  };
  try {
    // Stopped before the session was ready: nothing was asked yet, so ask
    // nothing — prompting now would run the whole task for nobody.
    if (options.signal?.aborted) {
      return { responseText: "", aborted: true, steered: false };
    }
    let recoveries = 0;
    /** `send`, and again for each tool call the watchdog stopped. */
    const converse = async (text: string, expanded = false): Promise<boolean> => {
      let live = await send(text, expanded);
      while (live) {
        const hung = toolTimeouts.takeHung();
        if (!hung) break;
        if (aborted || options.signal?.aborted || recoveries >= MAX_TOOL_RECOVERIES) {
          aborted = true;
          break;
        }
        recoveries++;
        live = await send(hungToolPrompt(hung));
      }
      return live;
    };
    let live = await converse(prompt);
    // Upstream #476. Drain within the same drive so turn limits, cancellation,
    // tool timeouts and the structured retry also cover these extra turns.
    let checkedOutput = false;
    let replyRetries = 0;
    while (live && !aborted && !options.signal?.aborted && !brokenTurnError(final())) {
      // Pi can receive a steer after its last queue read, including during
      // agent_settled. It has already expanded these prompts. clearQueue()
      // drains both queues, so restore any unrelated follow-ups.
      if (session.getSteeringMessages?.().length) {
        const { steering, followUp } = session.clearQueue();
        for (const message of followUp) await session.followUp(message);
        if (options.signal?.aborted) break;
        live = await converse(steering.join("\n\n"), true);
        continue;
      }
      const { settled, pending } = children?.manager.childRuns?.(children.parentAgentId) ?? { settled: [], pending: [] };
      const unread = settled.filter(child => !child.resultConsumed && child.startedAt >= startedAt);
      if (unread.length > 0) {
        for (const child of unread) child.resultConsumed = true;
        live = await converse(formatChildCompletions(unread));
        continue;
      }
      if (!pending.length) {
        const reply = final();
        const how = unfinished();
        if (reply && how && replyRetries < MAX_REPLY_RETRIES) {
          replyRetries++;
          if (how === "empty") {
            live = await converse(EMPTY_REPLY_PROMPT);
          } else {
            live = await converse(cutReplyPrompt(session, reply));
          }
          continue;
        }
        if (checkedOutput) break;
        checkedOutput = true;
        const followUp = options.followUp?.();
        if (followUp === undefined) break;
        live = await converse(followUp);
        continue;
      }
      let unsubscribe = () => {};
      const steered = new Promise<void>(resolve => {
        unsubscribe = session.subscribe(event => {
          if (event.type === "queue_update" && event.steering.length > 0) resolve();
        });
      });
      try {
        await abortable(Promise.race([...pending, steered]), options.signal);
      } catch (error) {
        if (!options.signal?.aborted) throw error;
        aborted = true;
      } finally {
        unsubscribe();
      }
    }
  } finally {
    toolTimeouts.dispose();
    unsubTurns();
    cleanupAbort();
  }

  return {
    responseText: answerText(),
    aborted,
    steered: softLimitReached,
    failure: finalTurnError(final(), unfinished()),
  };
}

/**
 * Send a new prompt to an existing session (resume). Runs under the same turn
 * limit, grace turns and tool watchdog as a first run (see `driveSession`).
 */
export async function resumeAgent(
  session: AgentSession,
  prompt: string,
  options: DriveOptions = {},
): Promise<{ text: string; failure?: string; aborted?: boolean; steered?: boolean }> {
  const run = await driveSession(session, prompt, options);
  return { text: run.responseText, failure: run.failure, aborted: run.aborted, steered: run.steered };
}

/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(
  session: AgentSession,
  message: string,
): Promise<void> {
  await session.steer(message);
}

/**
 * Get the subagent's conversation messages as formatted text.
 */
export function getAgentConversation(session: AgentSession): string {
  const parts: string[] = [];

  for (const msg of session.messages) {
    if (msg.role === "user") {
      const text = typeof msg.content === "string"
        ? msg.content
        : extractText(msg.content);
      if (text.trim()) parts.push(`[User]: ${text.trim()}`);
    } else if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      for (const c of msg.content) {
        if (c.type === "text" && c.text) textParts.push(c.text);
        else if (c.type === "toolCall") toolCalls.push(`  Tool: ${(c as any).name ?? (c as any).toolName ?? "unknown"}`);
      }
      if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join("\n")}`);
      if (toolCalls.length > 0) parts.push(`[Tool Calls]:\n${toolCalls.join("\n")}`);
    } else if (msg.role === "toolResult") {
      const text = extractText(msg.content);
      const truncated = text.length > 200 ? text.slice(0, 200) + "..." : text;
      parts.push(`[Tool Result (${msg.toolName})]: ${truncated}`);
    }
  }

  return parts.join("\n\n");
}
