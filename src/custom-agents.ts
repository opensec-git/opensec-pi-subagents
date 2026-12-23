/**
 * custom-agents.ts — Load user-defined agents from project (.pi/agents/, plus the shared .agents/agents/ workspace) and global ($PI_CODING_AGENT_DIR/agents/, default ~/.pi/agent/agents/) locations.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES, isDefaultsDisabled, POWERSHELL_TOOL_NAME } from "./agent-types.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { createDiscoveryCache } from "./discovery-cache.js";
import { splitThinkingSuffix } from "./model-resolver.js";
import type { AgentConfig, IsolationMode, MemoryScope, ThinkingLevel } from "./types.js";

/**
 * The one thing a declared `name:` may not contain, matching Claude Code
 * exactly: it reserves `:` for plugin-scoped identifiers (`my-plugin:reviewer`)
 * and refuses to load a file whose name uses one.
 *
 * Nothing else is rejected. Claude Code's docs describe names as "lowercase
 * letters and hyphens", but that is guidance — the only stated load failure is
 * the colon, so `name: Code Reviewer` must work here too. (The stricter
 * letters/digits/underscore/hyphen regex in Claude Code applies to the Agent
 * tool's spawn-time `name` parameter, which is a different field.) Mixed case
 * has to be allowed regardless: the built-in types `Explore` and `Plan` use it,
 * and a file must be able to override one.
 */
const RESERVED_IN_TYPE = ":";

interface ParsedAgentFile {
  frontmatter: Record<string, unknown>;
  body: string;
  declared: string | undefined;
  displayName: string | undefined;
  color: string | undefined;
  description: string | undefined;
  builtinToolNames: string[];
  extSelectors: string[] | undefined;
  mcpToolPatterns: string[] | undefined;
  disallowedTools: string[] | undefined;
  extensions: true | string[] | false;
  excludeExtensions: string[] | undefined;
  skills: true | string[] | false;
  model: string | undefined;
  thinking: ThinkingLevel | undefined;
  maxTurns: number | undefined;
  persistSession: boolean | undefined;
  outputTranscript: boolean | undefined;
  sessionDir: string | undefined;
  allowedSubagents: "all" | string[] | undefined;
  systemPrompt: string;
  promptMode: "append" | "replace";
  inheritContext: boolean | undefined;
  runInBackground: boolean | undefined;
  isolated: boolean | undefined;
  memory: MemoryScope | undefined;
  isolation: IsolationMode | undefined;
  enabled: boolean;
}

const readAgentDirectory = createDiscoveryCache(
  // Sorted: Bun returns raw directory order where Node sorts, and the order
  // decides which file wins a name clash and how agents are listed.
  (path) => readdirSync(path).filter(f => f.endsWith(".md")).sort(),
  64,
);
const readParsedAgent = createDiscoveryCache<ParsedAgentFile>(
  (path) => {
    const parsed = parseAgentFrontmatter<Record<string, unknown>>(readFileSync(path, "utf-8"));
    const fm = parsed.frontmatter;
    const { builtinToolNames, extSelectors, mcpToolPatterns } = parseToolsField(fm.tools);
    const modelPin = str(fm.model);
    const { model, thinking } = modelPin ? splitThinkingSuffix(modelPin) : { model: undefined, thinking: undefined };
    return {
      frontmatter: fm,
      body: parsed.body,
      declared: str(fm.name)?.trim(),
      displayName: str(fm.display_name),
      color: str(fm.color),
      description: str(fm.description),
      builtinToolNames,
      extSelectors,
      mcpToolPatterns,
      // `disallowedTools` is Claude Code's spelling of the key. Each entry denies
      // the tool with exactly that name and the pi built-in it maps to, so an
      // extension tool named `glob` stays denied rather than becoming `find`.
      disallowedTools: csvListOptional(fm.disallowed_tools ?? fm.disallowedTools)?.flatMap(n => [
        ...new Set([n, normalizeToolName(n)]),
      ]),
      extensions: inheritField(fm.extensions ?? fm.inherit_extensions),
      excludeExtensions: csvListOptional(fm.exclude_extensions),
      skills: inheritField(fm.skills ?? fm.inherit_skills),
      model,
      // An explicit `thinking:` wins over a `model: provider/id:<level>` suffix.
      thinking: (str(fm.thinking) as ThinkingLevel | undefined) ?? thinking,
      maxTurns: nonNegativeInt(fm.max_turns),
      persistSession: fm.persist_session != null ? fm.persist_session === true : undefined,
      outputTranscript: fm.output_transcript != null ? fm.output_transcript !== false : undefined,
      sessionDir: str(fm.session_dir),
      allowedSubagents: parseAllowedSubagents(fm.allowed_subagents),
      systemPrompt: parsed.body.trim(),
      promptMode: fm.prompt_mode === "append" ? "append" : "replace",
      inheritContext: fm.inherit_context != null ? fm.inherit_context === true : undefined,
      runInBackground: fm.run_in_background != null ? fm.run_in_background === true : undefined,
      isolated: fm.isolated != null ? fm.isolated === true : undefined,
      memory: parseMemory(fm.memory),
      isolation: parseIsolation(fm.isolation),
      enabled: fm.enabled !== false,
    };
  },
);

/**
 * Scan for custom agent .md files from multiple locations.
 * Discovery hierarchy (higher priority wins):
 *   1. Project:   <cwd>/.pi/agents/*.md (authoritative — also where /agents writes)
 *   2. Workspace: <cwd>/.agents/agents/*.md (shared cross-tool .agents workspace, read-only)
 *   3. Global:    $PI_CODING_AGENT_DIR/agents/*.md (default: ~/.pi/agent/agents/*.md)
 *
 * Project-level agents override global ones with the same name. On a name clash
 * between the two project locations, .pi/agents wins — .pi stays the project
 * authority; .agents/agents is an additional read location.
 * Any name is allowed — names matching defaults (e.g. "Explore") override them.
 *
 * An agent's type comes from its frontmatter `name:`, falling back to the
 * filename — Claude Code's rule, where "the filename doesn't have to match".
 * Because the type is now declared rather than derived from a unique path, two
 * files can claim the same one; the later load wins, as it always has for a
 * filename clash, and `warnSkippedOverride` reports the substitution.
 */
export function loadCustomAgents(
  cwd: string,
  strict = false,
  options: { project?: boolean } = {},
): Map<string, AgentConfig> {
  const globalDir = join(getAgentDir(), "agents");
  const workspaceProjectDir = join(cwd, ".agents", "agents");
  const projectDir = join(cwd, ".pi", "agents");

  const agents = new Map<string, AgentConfig>();
  loadFromDir(globalDir, agents, "global", strict);            // lowest priority
  // Project files only from a trusted project: Pi keeps the folder's own
  // settings and extensions off until the user trusts it, and an agent file can
  // set a prompt, tools, a model and extension paths just as well.
  if (options.project !== false) {
    loadFromDir(workspaceProjectDir, agents, "project", strict); // shared workspace
    loadFromDir(projectDir, agents, "project", strict);          // highest priority (overwrites)
  }

  // A project file named like a built-in silently changes every default spawn
  // of that type — say so, once per file.
  if (!isDefaultsDisabled()) {
    for (const [name, config] of agents) {
      if (config.source === "project" && DEFAULT_AGENTS.has(name)) {
        warnIfNew(`Project agent file ${config.sourcePath} replaces the built-in "${name}" agent`);
      }
    }
  }

  warnedLastLoad = warnedThisLoad;
  warnedThisLoad = new Set();
  return agents;
}

/**
 * The agent types the project's agent folders define, read without loading
 * them, so an untrusted project can say which of its agents it left out.
 */
export function projectAgentNames(cwd: string): string[] {
  const names = new Set<string>();
  for (const dir of [join(cwd, ".agents", "agents"), join(cwd, ".pi", "agents")]) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readAgentDirectory(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      let declared: string | undefined;
      try {
        declared = readParsedAgent(join(dir, file)).declared;
      } catch { /* the filename stands in, as when loading */ }
      names.add(declared || basename(file, ".md"));
    }
  }
  return [...names];
}

/** Load agent configs from a directory into the map. */
function loadFromDir(dir: string, agents: Map<string, AgentConfig>, source: "project" | "global", strict: boolean): void {
  if (!existsSync(dir)) return;

  let files: string[];
  try {
    files = readAgentDirectory(dir);
  } catch {
    return;
  }

  for (const file of files) {
    const filenameType = basename(file, ".md");

    const path = join(dir, file);

    const parsed = readAgentFile(path, strict);
    if (!parsed) {
      warnSkippedOverride(filenameType, agents);
      continue;
    }

    // Claude Code's rule: `name:` IS the agent type, and the filename need not
    // match. Absent, the filename stands in — Claude Code requires the field,
    // but most files here predate it and must keep loading.
    const declared = parsed.declared;
    if (declared?.includes(RESERVED_IN_TYPE)) {
      // Refusing beats silently substituting: the file would otherwise load
      // under its filename, so `Agent({subagent_type})` would succeed against
      // an agent whose declared identity nothing honoured.
      warnIfNew(
        `Agent file ${path} declares name "${declared}", which contains "${RESERVED_IN_TYPE}" — reserved for `
        + "plugin-scoped identifiers. Rename it, or move the label to `display_name:`. Skipping.",
      );
      // No `warnSkippedOverride`: this file would have registered under its
      // *declared* name, which nothing else can hold (a colon keeps it out of
      // the registry), so it shadowed nothing. Passing the filename instead
      // would report a substitution of an unrelated agent that never happened.
      continue;
    }
    // `||`, not `??`: a quoted empty or all-whitespace `name:` would otherwise
    // register the agent under the empty type — unspawnable, and it takes the
    // filename-derived one down with it.
    const name = declared || filenameType;

    agents.set(name, {
      name,
      // Only `display_name` now: `name` is the type, and `getConfig` already
      // falls back to the type when no label is set — so a Claude Code file
      // with `name: code-reviewer` still badges as "code-reviewer".
      displayName: parsed.displayName,
      color: parsed.color,
      description: parsed.description ?? name,
      builtinToolNames: [...parsed.builtinToolNames],
      extSelectors: parsed.extSelectors ? [...parsed.extSelectors] : undefined,
      mcpToolPatterns: parsed.mcpToolPatterns ? [...parsed.mcpToolPatterns] : undefined,
      disallowedTools: parsed.disallowedTools ? [...parsed.disallowedTools] : undefined,
      extensions: Array.isArray(parsed.extensions) ? [...parsed.extensions] : parsed.extensions,
      excludeExtensions: parsed.excludeExtensions ? [...parsed.excludeExtensions] : undefined,
      skills: Array.isArray(parsed.skills) ? [...parsed.skills] : parsed.skills,
      model: parsed.model,
      thinking: parsed.thinking,
      maxTurns: parsed.maxTurns,
      persistSession: parsed.persistSession,
      outputTranscript: parsed.outputTranscript,
      sessionDir: parsed.sessionDir,
      allowedSubagents: Array.isArray(parsed.allowedSubagents) ? [...parsed.allowedSubagents] : parsed.allowedSubagents,
      systemPrompt: parsed.systemPrompt,
      promptMode: parsed.promptMode,
      inheritContext: parsed.inheritContext,
      runInBackground: parsed.runInBackground,
      isolated: parsed.isolated,
      memory: parsed.memory,
      isolation: parsed.isolation,
      enabled: parsed.enabled,
      source,
      sourcePath: path,
    });
  }
}

/**
 * Read and parse one agent file, or warn and return undefined for the caller to
 * skip. One bad file must not take the whole extension down with it — an
 * unparseable `.md` used to abort activation, so pi exited before the TUI.
 *
 * The path is as much of the fix as the recovery: a bare YAML error ("line 2,
 * column 14") is unactionable when agents come from three directories at once,
 * and the only other symptom is `Unknown agent type`, which reads like a typo.
 *
 * Under `strict` the same failure rethrows, still naming the path, so callers
 * that opted into failing closed stop rather than run a substituted agent.
 */
/**
 * Parse an agent file's frontmatter, tolerating a leading UTF-8 BOM.
 *
 * Editors across the Windows/CJK world write UTF-8 with a BOM by default, and
 * pi's parser did not look past one before 0.84.3: the fence never matched, so
 * the frontmatter came back empty and the *whole file* — YAML and all — became
 * the body. An agent authored that way silently lost every field. `tools: none`
 * going missing is the sharp edge: the agent registers with the default
 * toolset rather than none, which is a wider grant than its author wrote.
 *
 * Stripped here rather than detected per pi version, because this is the only
 * place agent files are read and the BOM is a file-encoding artifact, not
 * content — normalising it at the boundary keeps one behaviour across the whole
 * supported peer range instead of forking on what happens to be installed.
 */
const SIMPLE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const SIMPLE_INT_RE = /^(?:0|[1-9]\d*)$/;
const YAML_COMPLEX_LEAD = new Set(["'", "\"", "[", "{", "|", ">", "&", "*", "!", "%", "@", "`", "?", "-", ":", "#"]);
const YAML_SPECIAL_SCALARS = new Set(["~", "null", "Null", "NULL", "True", "TRUE", "False", "FALSE", ".inf", "-.inf", "+.inf", ".Inf", "-.Inf", "+.Inf", ".INF", "-.INF", "+.INF", ".nan", ".NaN", ".NAN"]);

/**
 * Fast-path parser for flat single-line `key: scalar` YAML frontmatter.
 * Avoids booting the full `yaml` library (~5.5 ms cold) for the 99% case of
 * simple agent `.md` files. Bails out (`undefined`) to `parseFrontmatter` on
 * any complex YAML construct (quotes, multiline, lists, flow collections,
 * anchors, comments in values, nested mappings, or non-integer numbers).
 */
function tryFastParseFrontmatter<T extends Record<string, unknown>>(
  content: string,
): { frontmatter: T; body: string } | undefined {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---")) {
    return { frontmatter: {} as T, body: normalized };
  }
  if (normalized.length > 3 && normalized[3] !== "\n") {
    return undefined;
  }
  const closeIdx = normalized.indexOf("\n---", 3);
  if (closeIdx === -1) return { frontmatter: {} as T, body: normalized };
  const afterClose = closeIdx + 4;
  if (afterClose < normalized.length && normalized[afterClose] !== "\n") {
    return undefined;
  }
  const yamlBlock = closeIdx <= 3 ? "" : normalized.slice(4, closeIdx);
  const body = normalized.slice(afterClose).trim();
  if (yamlBlock.length === 0) {
    return { frontmatter: {} as T, body };
  }
  const frontmatter: Record<string, unknown> = {};
  const lines = yamlBlock.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0) continue;
    const first = line[0];
    if (first === " " || first === "\t") return undefined;
    if (first === "#") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return undefined;
    const key = line.slice(0, colon);
    // A duplicate key goes to the full parser, which refuses it as pi does,
    // rather than keeping the last value.
    if (!SIMPLE_KEY_RE.test(key) || Object.hasOwn(frontmatter, key)) return undefined;
    const rest = line.slice(colon + 1);
    if (rest.length > 0 && rest[0] !== " " && rest[0] !== "\t") return undefined;
    const val = rest.trim();
    if (val.length === 0) {
      frontmatter[key] = null;
      continue;
    }
    if (
      YAML_COMPLEX_LEAD.has(val[0])
      || YAML_SPECIAL_SCALARS.has(val)
      || val.includes(" #")
      || val.includes(": ")
      || val.endsWith(":")
      || val.includes("\t")
    ) {
      return undefined;
    }
    if (val === "true") {
      frontmatter[key] = true;
    } else if (val === "false") {
      frontmatter[key] = false;
    } else if (SIMPLE_INT_RE.test(val)) {
      frontmatter[key] = Number(val);
    } else if (/^[+-]?(?:0[xXoO]|\d+\.\d*|\.\d+|\d+[eE])/.test(val)) {
      return undefined;
    } else {
      frontmatter[key] = val;
    }
  }
  return { frontmatter: frontmatter as T, body };
}

export function parseAgentFrontmatter<T extends Record<string, unknown>>(content: string): { frontmatter: T; body: string } {
  const stripped = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return tryFastParseFrontmatter<T>(stripped) ?? parseFrontmatter<T>(stripped);
}

function readAgentFile(path: string, strict: boolean): ParsedAgentFile | undefined {
  try {
    return readParsedAgent(path);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (strict) throw new Error(`${path}: ${reason}`);
    warnIfNew(`Skipping agent file ${path}: ${reason}`);
    return undefined;
  }
}

/**
 * A skipped file that was overriding an already-loaded agent leaves the name
 * pointing at a *different* file — its own prompt, model and tools. Nothing
 * downstream can flag that: unlike an unknown type, the `Agent` call succeeds.
 */
function warnSkippedOverride(name: string, agents: Map<string, AgentConfig>): void {
  const surviving = agents.get(name);
  // Nothing shadowed, or what it shadowed is disabled: dispatch refuses the type
  // either way (see resolveEnabledTypeIn), so there is no substitution to report.
  if (!surviving?.sourcePath || surviving.enabled === false) return;
  warnIfNew(`Agent "${name}" now loads from ${surviving.sourcePath} instead`);
}

let warnedLastLoad = new Set<string>();
let warnedThisLoad = new Set<string>();

/**
 * Agents reload on activation and again on every `Agent` call, so an unchanged
 * problem would re-warn all session — over a painted TUI, since pi does not
 * redirect console output. Compare against the previous load rather than every
 * load ever, so a file that is fixed and then broken again still reports.
 */
function warnIfNew(message: string): void {
  warnedThisLoad.add(message);
  if (warnedLastLoad.has(message)) return;
  console.warn(`[pi-subagents] ${message}`);
}

// ---- Field parsers ----
// All follow the same convention: omitted → default, "none"/empty → nothing, value → exact.

/** Extract a string or undefined. */
function str(val: unknown): string | undefined {
  return typeof val === "string" ? val : undefined;
}

/** Extract a non-negative integer or undefined. 0 means unlimited for max_turns. */
function nonNegativeInt(val: unknown): number | undefined {
  return typeof val === "number" && val >= 0 ? val : undefined;
}

/**
 * Parse a raw CSV field value into items, or undefined if absent/empty/"none".
 */
function parseCsvField(val: unknown): string[] | undefined {
  if (val === undefined || val === null) return undefined;
  const s = String(val).trim();
  if (!s || s === "none") return undefined;
  const items = s.split(",").map(t => t.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/**
 * Parse the nested-delegation allowlist. Single field, default-off:
 * omitted/empty/"none"/`false` → undefined (no nested tools); "all"/"*"/`true`
 * → "all" (any enabled agent); csv → only the listed types.
 *
 * Booleans are accepted because `extensions:`/`skills:` take them and users
 * generalize: without this, YAML's `true` stringifies into an agent type
 * literally named "true", so the tools appear and every spawn is refused.
 */
function parseAllowedSubagents(val: unknown): "all" | string[] | undefined {
  if (typeof val === "boolean") return val ? "all" : undefined;
  const items = parseCsvField(val);
  if (!items) return undefined;
  return items.some(i => i === "*" || i.toLowerCase() === "all") ? "all" : items;
}

/**
 * Parse a comma-separated list field with defaults.
 * omitted → defaults; "none"/empty → []; csv → listed items.
 */
function csvList(val: unknown, defaults: string[]): string[] {
  if (val === undefined || val === null) return defaults;
  return parseCsvField(val) ?? [];
}

/** Claude Code tool names whose pi built-in is named differently. Keys are lowercase. */
const CLAUDE_CODE_TOOL_ALIASES: Record<string, string> = { glob: "find", multiedit: "edit" };

/**
 * A tool name as pi spells it. Built-ins match case-insensitively, so Claude Code's
 * `Read` and `LS` work, and a Claude Code name with a differently named pi built-in
 * maps to it. Anything else comes back unchanged, so runAgent still warns about it.
 */
function normalizeToolName(name: string): string {
  const lower = name.toLowerCase();
  if (BUILTIN_TOOL_NAMES.includes(lower) || lower === POWERSHELL_TOOL_NAME) return lower;
  return Object.hasOwn(CLAUDE_CODE_TOOL_ALIASES, lower) ? CLAUDE_CODE_TOOL_ALIASES[lower] : name;
}

/**
 * Partition the `tools:` CSV into the built-in tool allowlist, raw `ext:` selectors and `mcp__` entries.
 * `*` (and the case-insensitive alias `all`, for `tools: all`) expands to all
 * built-ins; plain entries are built-in names, in pi's or Claude Code's spelling;
 * `ext:` entries are extension-tool selectors parsed later by the runner;
 * `mcp__<server>__<tool>` entries (exact or `*` patterns) narrow MCP tools, as Pi's `--tools` does.
 * omitted → all built-ins, no selectors.
 * `tools:` present with only `ext:` or `mcp__` entries → zero built-ins (use `*`).
 */
function parseToolsField(val: unknown): {
  builtinToolNames: string[];
  extSelectors: string[] | undefined;
  mcpToolPatterns: string[] | undefined;
} {
  const entries = csvList(val, BUILTIN_TOOL_NAMES);
  const isWildcard = (e: string) => e === "*" || e.toLowerCase() === "all";
  const isMcp = (e: string) => e.startsWith("mcp__");
  const hasWildcard = entries.some(isWildcard);
  const plain = [
    ...new Set(entries.filter(e => !isWildcard(e) && !e.startsWith("ext:") && !isMcp(e)).map(normalizeToolName)),
  ];
  const extEntries = entries.filter(e => e.startsWith("ext:"));
  // A server-level `mcp__<server>` means every tool of that server, as in Claude Code.
  const mcpEntries = entries.filter(isMcp).map(e => {
    const server = e.slice("mcp__".length);
    return server && !server.includes("__") && !server.includes("*") ? `${e}__*` : e;
  });
  return {
    builtinToolNames: hasWildcard ? [...new Set([...BUILTIN_TOOL_NAMES, ...plain])] : plain,
    extSelectors: extEntries.length > 0 ? extEntries : undefined,
    mcpToolPatterns: mcpEntries.length > 0 ? mcpEntries : undefined,
  };
}

/**
 * Parse an optional comma-separated list field.
 * omitted → undefined; "none"/empty → undefined; csv → listed items.
 */
function csvListOptional(val: unknown): string[] | undefined {
  return parseCsvField(val);
}

/**
 * Parse a memory scope field.
 * omitted → undefined; "user"/"project"/"local" → MemoryScope.
 */
function parseMemory(val: unknown): MemoryScope | undefined {
  if (val === "user" || val === "project" || val === "local") return val;
  return undefined;
}

/**
 * Parse the `isolation` frontmatter field.
 *
 * `off` is kept as a value rather than folded into `undefined` because the two
 * do not mean the same thing here: agent config outranks tool-call params, so
 * `off` vetoes a caller's `worktree` while an absent field lets it through.
 *
 * pi's frontmatter parser is not YAML 1.1 — bare `off` and `no` arrive as
 * strings and only `false` becomes a boolean — so all three spellings are
 * accepted rather than leaving an author's intent silently dropped. Anything
 * else stays `undefined`, as before.
 */
function parseIsolation(val: unknown): IsolationMode | undefined {
  if (val === "worktree") return "worktree";
  if (val === "off" || val === "none" || val === "no" || val === false) return "off";
  return undefined;
}

/**
 * Parse an inherit field (extensions, skills).
 * omitted/true → true (inherit all); false/"none"/empty → false; csv → listed names.
 */
function inheritField(val: unknown): true | string[] | false {
  if (val === undefined || val === null || val === true) return true;
  if (val === false || val === "none") return false;
  const items = csvList(val, []);
  return items.length > 0 ? items : false;
}
