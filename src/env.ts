/**
 * env.ts — Detect environment info (git, platform) for subagent system prompts.
 */

import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { commandExec } from "./exec-tree.js";
import type { EnvInfo } from "./types.js";

/**
 * How long a detection is reused for the same `pi` and cwd. Every spawn needs
 * this, and it costs two sequential git processes (~25 ms), which is most of a
 * child's startup; a workflow fan-out asked the same question dozens of times
 * within a second. Short, so a branch switch shows up in the next spawns.
 */
const ENV_CACHE_MS = 10_000;

const envCache = new WeakMap<object, Map<string, { at: number; env: Promise<EnvInfo> }>>();

export function detectEnv(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  const byCwd = envCache.get(pi) ?? new Map<string, { at: number; env: Promise<EnvInfo> }>();
  envCache.set(pi, byCwd);
  const now = Date.now();
  for (const [key, entry] of byCwd) if (now - entry.at >= ENV_CACHE_MS) byCwd.delete(key);
  const cached = byCwd.get(cwd);
  if (cached) return cached.env;
  // The promise is cached, so concurrent spawns share one detection.
  const env = detectEnvUncached(pi, cwd);
  byCwd.set(cwd, { at: now, env });
  return env;
}

const DETACHED_SHA_RE = /^[0-9a-f]{40,64}$/i;

/**
 * Fast async pure-FS git detection for real directories: walks up from `cwd`
 * looking for `.git` (plain directory or worktree/submodule `gitdir:` file)
 * and reads `<gitdir>/HEAD` directly without spawning two `git` subprocesses.
 * Returns `undefined` if `cwd` does not exist on disk or `.git/HEAD` is
 * unusual (bare repo, reftable, unreadable), letting the caller fall back to `git`.
 */
async function detectEnvFast(cwd: string): Promise<EnvInfo | undefined> {
  try {
    await stat(cwd);
  } catch {
    return undefined;
  }
  let dir = resolve(cwd);
  while (true) {
    const dotGit = join(dir, ".git");
    try {
      const st = await stat(dotGit);
      let gitDir: string | undefined;
      if (st.isDirectory()) {
        gitDir = dotGit;
      } else if (st.isFile()) {
        const line = (await readFile(dotGit, "utf-8")).trim();
        if (line.startsWith("gitdir:")) {
          const raw = line.slice("gitdir:".length).trim();
          gitDir = isAbsolute(raw) ? raw : resolve(dir, raw);
        }
      }
      if (!gitDir) return undefined;
      const head = (await readFile(join(gitDir, "HEAD"), "utf-8")).trim();
      if (head.startsWith("ref: refs/heads/")) {
        return { isGitRepo: true, branch: head.slice("ref: refs/heads/".length), platform: process.platform };
      }
      if (DETACHED_SHA_RE.test(head)) {
        return { isGitRepo: true, branch: "", platform: process.platform };
      }
      return undefined;
    } catch {
      // No .git at this level; walk up.
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return { isGitRepo: false, branch: "", platform: process.platform };
    }
    dir = parent;
  }
}

async function detectEnvUncached(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  const fast = await detectEnvFast(cwd);
  if (fast !== undefined) return fast;

  let isGitRepo = false;
  let branch = "";

  try {
    const result = await commandExec(pi)("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeout: 5000 });
    isGitRepo = result.code === 0 && result.stdout.trim() === "true";
  } catch {
    // Not a git repo or git not installed
  }

  if (isGitRepo) {
    try {
      const result = await commandExec(pi)("git", ["branch", "--show-current"], { cwd, timeout: 5000 });
      branch = result.code === 0 ? result.stdout.trim() : "unknown";
    } catch {
      branch = "unknown";
    }
  }

  return {
    isGitRepo,
    branch,
    platform: process.platform,
  };
}
