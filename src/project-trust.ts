/**
 * project-trust.ts — Pi's project trust decision, as this extension applies it.
 *
 * Pi 1.x does not load a folder's `.pi` settings, extensions, skills or prompts
 * until the user trusts the folder. Subagents run in sessions this extension
 * builds itself, and this extension reads project files of its own (agents,
 * workflows, skills, `subagents.json`). By default (`projectTrust: "pi"`) both
 * follow the decision the parent session made; `projectTrust: "full"` in the
 * global subagents.json trusts every project, as before 0.20.1.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import { createDiscoveryCache } from "./discovery-cache.js";
import { globalProjectTrustMode } from "./settings.js";

const readTrustJson = createDiscoveryCache<{
  raw: Record<string, boolean | null>;
  lower: Map<string, boolean | null>;
}>(
  (path) => {
    const text = readFileSync(path, "utf-8");
    const parsed = JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Invalid trust store");
    }
    const raw = parsed as Record<string, boolean | null>;
    const lower = new Map<string, boolean | null>();
    for (const [key, val] of Object.entries(raw)) {
      const k = key.toLowerCase();
      if (!lower.has(k) || val === false) lower.set(k, val);
    }
    return { raw, lower };
  },
  16,
);

const readDefaultTrustSetting = createDiscoveryCache<string | undefined>(
  (path) => {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
    return typeof parsed?.defaultProjectTrust === "string" ? parsed.defaultProjectTrust : undefined;
  },
  16,
);

function canonicalizeCwd(cwd: string): string {
  const abs = resolve(cwd);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** Whether Pi's trust decision applies (`projectTrust: "pi"`, the default); otherwise every project is trusted. */
function followsPiTrust(): boolean {
  try {
    return globalProjectTrustMode() !== "full";
  } catch {
    return true;
  }
}

/** How to get a skipped project file used: said wherever one is skipped. */
export const TRUST_PROJECT_HINT =
  "Run /trust in Pi and restart it (or start Pi with --approve) to trust this project. " +
  'To use project files in every project, set "projectTrust": "full" in ~/.pi/agent/subagents.json.';

/**
 * Whether the session behind `ctx` trusts its project.
 *
 * A context without `isProjectTrusted` comes from a Pi that predates project
 * trust and loaded every project resource itself, so the child matches it. A
 * context that throws (a session already torn down) is treated as untrusted.
 */
export function isProjectTrustedBy(ctx: { isProjectTrusted?: () => boolean } | undefined): boolean {
  if (!followsPiTrust()) return true;
  if (typeof ctx?.isProjectTrusted !== "function") return true;
  try {
    return ctx.isProjectTrusted() === true;
  } catch {
    return false;
  }
}

function savedDecision(cwd: string): boolean | null {
  const agentDir = getAgentDir();
  const trustPath = join(resolve(agentDir), "trust.json");
  if (!existsSync(trustPath)) return null;
  try {
    const { raw, lower } = readTrustJson(trustPath);
    const caseInsensitive = process.platform === "win32";
    let currentDir = canonicalizeCwd(cwd);
    while (true) {
      const value = caseInsensitive ? lower.get(currentDir.toLowerCase()) : raw[currentDir];
      if (value === true || value === false) return value;
      const parentDir = dirname(currentDir);
      if (parentDir === currentDir) return null;
      currentDir = parentDir;
    }
  } catch {
    return new ProjectTrustStore(agentDir).get(cwd);
  }
}

function defaultTrustIsAlways(): boolean {
  const settingsPath = join(getAgentDir(), "settings.json");
  if (!existsSync(settingsPath)) return false;
  try {
    return readDefaultTrustSetting(settingsPath) === "always";
  } catch {
    return false;
  }
}

/**
 * Pi's decision for `cwd` as far as it can be known before a session exists.
 *
 * The extension activates before Pi has asked the user, so this mirrors what
 * Pi decides without asking: a folder with nothing Pi gates is trusted, and
 * otherwise a saved decision or `defaultProjectTrust: "always"` answers. A
 * folder still waiting for the prompt counts as untrusted until the session
 * reports otherwise.
 */
export function predictProjectTrust(cwd: string): boolean {
  if (!followsPiTrust()) return true;
  try {
    if (!hasTrustRequiringProjectResources(cwd)) return true;
    const saved = savedDecision(cwd);
    if (saved !== null) return saved;
    return defaultTrustIsAlways();
  } catch {
    return false;
  }
}

/**
 * Single-pass equivalent of `isProjectCodeTrusted(predictProjectTrust(cwd), cwd)`
 * for extension activation: avoids evaluating `hasTrustRequiringProjectResources`,
 * `savedDecision`, and `defaultTrustIsAlways` twice back-to-back.
 */
export function predictProjectCodeTrust(cwd: string): boolean {
  if (!followsPiTrust()) return true;
  try {
    if (hasTrustRequiringProjectResources(cwd)) {
      const saved = savedDecision(cwd);
      if (saved !== null) return saved;
      return defaultTrustIsAlways();
    }
    if (approvedOnCommandLine()) return true;
    if (defaultTrustIsAlways()) return true;
    return savedDecision(cwd) === true;
  } catch {
    return false;
  }
}

/**
 * Whether this extension may use the project's own files: its agent files and
 * the `extensions:` they name, saved workflows, `subagents.json` and
 * `agent-tool-description.md`.
 *
 * Pi trusts a folder without asking when nothing in it is gated, and
 * `.pi/agents` and `.pi/workflows` are not gated. So "trusted" alone does not
 * mean anyone agreed to use the folder's agents or run its code: a cloned repo
 * shipping only `.pi/agents/general-purpose.md` would replace the built-in
 * agent without a prompt. This also requires that the user decided: the
 * folder has gated resources (so the user, a saved decision,
 * `defaultProjectTrust` or `--approve` answered), the trust store records the
 * folder as trusted (`/trust`), `defaultProjectTrust` is `"always"`, or Pi was
 * started with `--approve`.
 */
export function isProjectCodeTrusted(trusted: boolean, cwd: string): boolean {
  if (!followsPiTrust()) return true;
  if (!trusted) return false;
  try {
    if (approvedOnCommandLine()) return true;
    if (defaultTrustIsAlways()) return true;
    return hasTrustRequiringProjectResources(cwd) || savedDecision(cwd) === true;
  } catch {
    return false;
  }
}

/**
 * Whether Pi was started with `--approve` (`-a`), "trust project-local files
 * for this run". Pi hands the override to its own trust decision only, and for
 * a folder with nothing gated that decision is "trusted" either way, so the
 * command line is the only place it shows.
 */
function approvedOnCommandLine(): boolean {
  return process.argv.includes("--approve") || process.argv.includes("-a");
}
