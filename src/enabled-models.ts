/**
 * Reads `enabledModels` from pi's settings (global `<agentDir>/settings.json`
 * + project-local `<cwd>/.pi/settings.json`, project wins) and resolves
 * entries to concrete `provider/modelId` keys for scope validation.
 *
 * **Project overrides global**, mirroring pi's own `SettingsManager`
 * deep-merge behavior and matching the precedence we use for our own
 * `subagents.json` settings (see `src/settings.ts:loadSettings`). If
 * project file has `enabledModels` set, it wholly replaces global's
 * (array fields are replaced, not concatenated). In a project Pi does not
 * trust, Pi ignores the project file, and so does this.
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

import { existsSync, readFileSync } from "node:fs";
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
 * (and matches our own loadSettings precedence in src/settings.ts). The
 * project file is read only when `projectTrusted` (Pi's decision for the
 * session), as Pi does. Returns undefined when no file read has the field.
 */
export function readEnabledModels(cwd: string, projectTrusted: boolean): string[] | undefined {
  const [project, global] = settingsPaths(cwd);
  return (projectTrusted ? readField(project) : undefined) ?? readField(global);
}

/**
 * The `enabledModels` entries that name an available model, or undefined when
 * none does. Resolved on every call: a provider logged into (or out of)
 * mid-session changes what is available.
 */
export function resolveEnabledModels(
  patterns: string[] | undefined,
  registry: ModelRegistryRef,
): Set<string> | undefined {
  if (!patterns || patterns.length === 0) return undefined;
  const available = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];
  const availableKeys = new Set<string>();
  for (let i = 0; i < available.length; i++) {
    availableKeys.add(modelKey(available[i]));
  }
  const allowed = new Set<string>();
  for (let i = 0; i < patterns.length; i++) {
    if (typeof patterns[i] !== "string") continue;
    const trimmed = patterns[i].trim();
    if (!trimmed) continue;
    if (trimmed.indexOf("/") === -1) continue;
    const key = trimmed.toLowerCase();
    if (availableKeys.has(key)) {
      allowed.add(key);
    }
  }
  return allowed.size > 0 ? allowed : undefined;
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


