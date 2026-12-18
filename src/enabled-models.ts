/**
 * Reads `enabledModels` from pi's settings (global `<agentDir>/settings.json`
 * + project-local `<cwd>/.pi/settings.json`, project wins) and resolves
 * entries to concrete `provider/modelId` keys for scope validation.
 *
 * **Project overrides global**, mirroring pi's own `SettingsManager`
 * deep-merge behavior and matching the precedence we use for our own
 * `subagents.json` settings (see `src/settings.ts:loadSettings`). If
 * project file has `enabledModels` set, it wholly replaces global's
 * (array fields are replaced, not concatenated).
 *
 * **Limited subset of upstream's resolveModelScope.** We support exact
 * `provider/modelId` matching only. Upstream (pi-coding-agent's
 * `core/model-resolver.ts`) additionally supports glob patterns
 * (`*sonnet*`, `anthropic/*`), bare model IDs without provider, and
 * thinking-level suffixes (`provider/*:high`). Those forms are silently
 * ignored here.
 *
 * In practice, pi's `/scoped-models` picker writes exact `provider/modelId`
 * entries, so the limitation is invisible for users who configure scope
 * through pi's UI. Hand-edited settings using globs or bare IDs will
 * produce an empty allowed set (scope check becomes a no-op).
 *
 * Example:
 *   enabledModels = ["anthropic/claude-sonnet-4-6", "anthropic/claude-opus-4-6"]
 *   → resolves to { "anthropic/claude-sonnet-4-6", "anthropic/claude-opus-4-6" }
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createDiscoveryCache } from "./discovery-cache.js";
import type { ModelEntry } from "./model-resolver.js";

/** Minimal registry shape — only the methods resolveEnabledModels actually calls. */
export interface ModelRegistryRef {
  getAll(): unknown[];
  getAvailable?(): unknown[];
}

/** Paths to pi's settings.json files: [project, global] (project takes precedence). */
function settingsPaths(cwd: string): [project: string, global: string] {
  return [
    join(cwd, ".pi", "settings.json"),
    join(getAgentDir(), "settings.json"),
  ];
}

const readEnabledModelsFile = createDiscoveryCache<string[] | undefined>(
  (path) => {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    return Array.isArray(raw?.enabledModels) ? (raw.enabledModels as string[]) : undefined;
  },
  64,
);

/** Read `enabledModels` from a single settings.json file. Undefined when missing or absent. */
function readField(path: string): string[] | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return readEnabledModelsFile(path);
  } catch {
    /* corrupt file — silent */
  }
  return undefined;
}

/**
 * Read enabledModels from pi's settings — project-local overrides global.
 * Mirrors pi's SettingsManager deep-merge for the `enabledModels` field
 * (and matches our own loadSettings precedence in src/settings.ts).
 * Returns undefined when neither file has the field.
 */
export function readEnabledModels(cwd: string): string[] | undefined {
  const [project, global] = settingsPaths(cwd);
  return readField(project) ?? readField(global);
}

// Per-cwd bounded cache — invalidated when either settings.json changes or patterns differ.
const MAX_RESOLVE_CACHE = 32;
const resolveCache = new Map<string, { fileHash: string; patternsKey: string; allowed: Set<string> | undefined }>();

/** mtime+size hash of one file, or "missing" if absent. */
function hashOf(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}-${s.size}`;
  } catch {
    return "missing";
  }
}

export function resolveEnabledModels(
  patterns: string[] | undefined,
  registry: ModelRegistryRef,
  cwd: string = process.cwd(),
): Set<string> | undefined {
  // Fast path: check cache (stat both project and global settings.json files)
  const patternsKey = JSON.stringify(patterns);
  const [project, global] = settingsPaths(cwd);
  const fileHash = `${hashOf(project)};${hashOf(global)}`;

  const cached = resolveCache.get(cwd);
  if (cached && cached.fileHash === fileHash && cached.patternsKey === patternsKey) {
    return cached.allowed;
  }

  // Cache miss — resolve
  let result: Set<string> | undefined;
  if (patterns && patterns.length > 0) {
    const available = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];
    const availableKeys = new Set<string>();
    for (let i = 0; i < available.length; i++) {
      availableKeys.add(modelKey(available[i]));
    }
    const allowed = new Set<string>();
    for (let i = 0; i < patterns.length; i++) {
      const trimmed = patterns[i].trim();
      if (!trimmed) continue;
      if (trimmed.indexOf("/") === -1) continue;
      const key = trimmed.toLowerCase();
      if (availableKeys.has(key)) {
        allowed.add(key);
      }
    }
    result = allowed.size > 0 ? allowed : undefined;
  }

  resolveCache.set(cwd, { fileHash, patternsKey, allowed: result });
  if (resolveCache.size > MAX_RESOLVE_CACHE) {
    const oldest = resolveCache.keys().next().value;
    if (oldest !== undefined) resolveCache.delete(oldest);
  }
  return result;
}

/**
 * True when `model` is in the allowed set. Centralizes the key format
 * (`provider/id` lowercase) so callers don't have to reproduce it —
 * both set-building and lookup go through `modelKey`.
 */
export function isModelInScope(
  model: { provider: string; id: string },
  allowed: Set<string>,
): boolean {
  return allowed.has(modelKey(model));
}

/** Canonical lowercase `provider/id` key for the allowed set. */
function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`.toLowerCase();
}


