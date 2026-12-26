/**
 * worktree.ts — Git worktree isolation for agents.
 *
 * Creates a temporary git worktree so the agent works on an isolated copy of the repo.
 * On completion, if no changes were made, the worktree is cleaned up.
 * If changes exist, a branch is created and returned in the result. The
 * worktree is kept, and the result says why, when it holds work a branch
 * cannot carry (ignored files, nested repositories).
 *
 * Every git call goes through `pi.exec` (async) rather than `execFileSync`: a
 * worktree copy can take seconds, and a session that spawns several isolated
 * agents at once would otherwise serialize them all on the TUI's event loop.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir as readdirAsync, rm as rmAsync } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { commandExec } from "./exec-tree.js";

/** Per-repository async mutex so concurrent worktree metadata ops do not contend on `.git/*.lock`. */
const repoLocks = new Map<string, Promise<void>>();
/** Repos known to require FALLBACK_IDENTITY (missing user.name/user.email), avoids failing twice per commit. */
const fallbackIdentityRepos = new Set<string>();
const MAX_CONCURRENT_WORKTREE_CHECKOUTS = Math.min(8, Math.max(4, Math.floor(availableParallelism() / 4)));
let activeWorktreeCheckouts = 0;
const worktreeCheckoutWaiters: Array<() => void> = [];

async function withCheckoutSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (activeWorktreeCheckouts >= MAX_CONCURRENT_WORKTREE_CHECKOUTS) {
    await new Promise<void>((resolve) => worktreeCheckoutWaiters.push(resolve));
  }
  activeWorktreeCheckouts++;
  try {
    return await fn();
  } finally {
    activeWorktreeCheckouts--;
    const next = worktreeCheckoutWaiters.shift();
    if (next) next();
  }
}

/** Whether installed git supports `worktree add --lock --reason` (>= 2.33); detected lazily. */
let supportsWorktreeAddLock: boolean | undefined;

async function withRepoLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(repoKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => current, () => current);
  repoLocks.set(repoKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(repoKey) === tail) repoLocks.delete(repoKey);
  }
}

/**
 * Find the `.git` directory for `startDir` by walking up. Returns the `.git` directory path
 * only when it is a plain directory (not a worktree/submodule `.git` file); returns `null`
 * when no `.git` exists at all, or `undefined` when unsure (so callers fall back to `git`).
 */
function findPlainGitDir(startDir: string): string | null | undefined {
  if (typeof startDir !== "string" || !startDir) return undefined;
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, ".git");
    try {
      const st = statSync(candidate);
      return st.isDirectory() ? candidate : undefined;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

/** Resolve the worktree's admin dir (`.git/worktrees/<name>`) from `<wtPath>/.git`. */
function resolveWorktreeGitDir(wtPath: string): string | undefined {
  try {
    const dotGit = join(wtPath, ".git");
    const st = statSync(dotGit);
    if (!st.isFile()) return undefined;
    const raw = readFileSync(dotGit, "utf-8").trim();
    if (!raw.startsWith("gitdir:")) return undefined;
    const target = raw.slice("gitdir:".length).trim();
    return isAbsolute(target) ? target : resolve(wtPath, target);
  } catch {
    return undefined;
  }
}

/** Resolve the shared `.git` common dir for either a main repo or a worktree path. */
function resolveCommonGitDir(cwd: string): string | undefined {
  const plain = findPlainGitDir(cwd);
  if (plain) return plain;
  if (plain === null) return undefined;
  const wtGitDir = resolveWorktreeGitDir(cwd);
  if (!wtGitDir) return undefined;
  try {
    const commondir = readFileSync(join(wtGitDir, "commondir"), "utf-8").trim();
    return isAbsolute(commondir) ? commondir : resolve(wtGitDir, commondir);
  } catch {
    return undefined;
  }
}

/** Canonical mutex key shared identically across createWorktree, removeWorktree, restoreWorktree, and pruneWorktrees. */
function repoLockKey(cwd: string, topLevel?: string): string {
  const base = topLevel ?? (() => {
    const common = resolveCommonGitDir(cwd);
    return common ? dirname(common) : cwd;
  })();
  try {
    return realpathSync(base);
  } catch {
    return resolve(base);
  }
}

function hasAnyAgentWorktreeDir(gitDir: string): boolean {
  const wtDir = join(gitDir, "worktrees");
  try {
    const entries = readdirSync(wtDir);
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].startsWith("pi-agent-")) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function hasAnyAgentBranchRef(gitDir: string): boolean {
  const headsDir = join(gitDir, "refs", "heads");
  try {
    for (const name of readdirSync(headsDir)) {
      if (name.startsWith("pi-agent-")) return true;
    }
  } catch { /* ignore */ }
  const packedRefs = join(gitDir, "packed-refs");
  try {
    if (existsSync(packedRefs) && readFileSync(packedRefs, "utf-8").includes("refs/heads/pi-agent-")) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export interface WorktreeInfo {
  /** Absolute path to the worktree directory (the copied repo's root). */
  path: string;
  /** Branch name created for this worktree (if changes exist). */
  branch: string;
  /** Commit SHA that the worktree was created from. */
  baseSha: string;
  /**
   * Where the agent should work inside the worktree: the equivalent of the
   * cwd the worktree was created from. Equals `path` when that cwd was the
   * repo root; points at the copied subdirectory when it was deeper (e.g. a
   * monorepo package), so the requested scoping survives isolation.
   */
  workPath: string;
  /** Set by `restoreWorktree` when a crashed run's work was found on the branch: its result, never recorded. */
  recovered?: WorktreeCleanupResult;
  /** Only startup recovery needs a receipt before removing an interrupted checkout. */
  recovering?: boolean;
  /**
   * The repository's `refs/stash` when the agent started (undefined: no
   * stash). `git stash` in a worktree writes the stash shared with the main
   * checkout, so new entries are the one place work can go without showing up
   * in the worktree's status.
   */
  stashTop?: string;
}

/**
 * Project-wide switch for worktree isolation (`worktreeIsolation` in
 * subagents.json). Default `true` — unchanged behaviour.
 *
 * The `"off"` isolation value gives a model a legal way to decline a worktree,
 * but it still depends on the model choosing it. This is the deterministic half
 * of the same fix: on a large repo where every worktree costs real time and
 * disk (#184), turning it off means no caller can create one, whatever it
 * passes.
 */
let worktreeIsolationEnabled = true;

export function setWorktreeIsolationEnabled(enabled: boolean): void {
  worktreeIsolationEnabled = enabled;
}

export function isWorktreeIsolationEnabled(): boolean {
  return worktreeIsolationEnabled;
}

export interface WorktreeCleanupResult {
  /** Whether changes were found in the worktree. */
  hasChanges: boolean;
  /** Branch name if changes were committed. */
  branch?: string;
  /**
   * The worktree path. With a branch, where the work was (the worktree itself
   * is removed unless `kept`); without one, a worktree that was KEPT because
   * its state could not be read, its changes could not be committed to a
   * branch, or it holds files a branch cannot carry.
   */
  path?: string;
  /**
   * True when the worktree was deliberately left on disk next to its branch
   * (or instead of one), because removing it would delete work: files git
   * ignores, or git repositories the branch only points to.
   */
  kept?: boolean;
  /** What the caller must be told besides the branch: why it was kept, stashed work. */
  notes?: string[];
}

/**
 * Ignored paths that tools recreate from the source (dependencies, caches,
 * build output). An agent that installs or builds leaves these behind on
 * nearly every run, and keeping its worktree for them would keep every
 * worktree; anything else ignored (`.env`, `*.log`, `out/report.md`) may be
 * the agent's output and keeps the worktree.
 */
const REGENERABLE_IGNORED = new Set([
  "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox",
  ".gradle", "target", "coverage", ".nyc_output", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache",
  "dist", "build", ".DS_Store",
]);

function isRegenerable(path: string): boolean {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts.some((part) => REGENERABLE_IGNORED.has(part)) || /\.py[co]$/.test(path);
}

/** At most this many paths are named in a note; the rest are counted. */
const NOTE_PATHS = 5;

function listPaths(paths: string[]): string {
  const shown = paths.slice(0, NOTE_PATHS).map((p) => `\`${p}\``).join(", ");
  return paths.length > NOTE_PATHS ? `${shown} and ${paths.length - NOTE_PATHS} more` : shown;
}

/** Read a ref directly from loose ref or packed-refs when the repo uses plain files storage. */
function readPlainRef(commonGitDir: string, refName: string): string | null | undefined {
  try {
    if (existsSync(join(commonGitDir, "reftable"))) return undefined;
    const loose = join(commonGitDir, refName);
    if (existsSync(loose)) {
      const sha = readFileSync(loose, "utf-8").trim();
      return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
    }
    const packed = join(commonGitDir, "packed-refs");
    if (existsSync(packed)) {
      const content = readFileSync(packed, "utf-8");
      const needle = ` ${refName}`;
      let idx = content.indexOf(needle);
      while (idx !== -1) {
        const lineStart = content.lastIndexOf("\n", idx) + 1;
        const lineEnd = content.indexOf("\n", idx);
        const end = lineEnd === -1 ? content.length : lineEnd;
        if (idx + needle.length === end && content[lineStart] !== "#" && content[lineStart] !== "^") {
          const sha = content.slice(lineStart, idx).trim();
          return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
        }
        idx = content.indexOf(needle, idx + needle.length);
      }
    }
    return null;
  } catch {
    return undefined;
  }
}

/** The repository's current stash commit, or undefined when there is none. */
async function stashTop(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
  const common = resolveCommonGitDir(cwd);
  if (common) {
    const direct = readPlainRef(common, "refs/stash");
    if (direct !== undefined) return direct ?? undefined;
  }
  try {
    return (await git(pi, cwd, ["rev-parse", "-q", "--verify", "refs/stash"], 5000)) || undefined;
  } catch {
    return undefined;
  }
}

/** A note when stash entries appeared since the agent started, or undefined. */
async function stashNote(pi: ExtensionAPI, worktree: WorktreeInfo): Promise<string | undefined> {
  const now = await stashTop(pi, worktree.path);
  if (now === undefined || now === worktree.stashTop) return undefined;
  let added = 1;
  try {
    const entries = (await git(pi, worktree.path, ["stash", "list", "--format=%H"], 5000)).split("\n");
    const at = worktree.stashTop === undefined ? -1 : entries.indexOf(worktree.stashTop);
    added = at === -1 ? entries.length : at;
  } catch { /* count unknown: at least one */ }
  return `${added} new stash entr${added === 1 ? "y" : "ies"} appeared in the repository while this agent ran ` +
    "(`git stash list`). If the agent stashed its work, it is there, not on a branch.";
}

/** Author used only when the repository has no git identity configured. */
const FALLBACK_IDENTITY = ["-c", "user.name=pi-agent", "-c", "user.email=pi-agent@localhost"];

/**
 * Run git and return its trimmed stdout, throwing on failure so callers keep
 * the try/catch control flow `execFileSync` gave them.
 *
 * `pi.exec` never rejects — it reports failure in the result — and a command
 * killed by its timeout comes back as `killed` with an exit code of 0, so both
 * have to be checked to reproduce `execFileSync`'s "throws on anything but a
 * clean exit".
 */
async function git(pi: ExtensionAPI, cwd: string, args: string[], timeout: number): Promise<string> {
  // Through `commandExec`: a timeout ends git's whole process tree (hooks,
  // filters), not only git itself.
  const result = await commandExec(pi)("git", args, { cwd, timeout });
  if (result.killed || result.code !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed (exit ${result.code})`);
  }
  return result.stdout.trim();
}

/**
 * Create a temporary git worktree for an agent.
 * Returns the worktree path, or undefined if not in a git repo.
 */
export async function createWorktree(
  pi: ExtensionAPI,
  cwd: string,
  agentId: string,
): Promise<WorktreeInfo | undefined> {
  // Verify we're in a git repo with at least one commit (HEAD must exist) in one git call.
  let baseSha: string;
  let topLevel: string;
  let subdir: string;
  try {
    const revOut = await git(pi, cwd, ["rev-parse", "HEAD", "--show-toplevel"], 5000);
    const lines = revOut.split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return undefined;
    baseSha = lines[0];
    topLevel = lines[1];
    // Where cwd sits inside the repo ("" at the root): the agent must work at
    // the same subdirectory inside the copy, or a monorepo-package cwd would
    // silently widen to the whole repo. Native realpath also expands Windows
    // 8.3 aliases that Git reports using the long directory name.
    subdir = relative(realpathSync.native(topLevel), realpathSync.native(cwd));
    if (isAbsolute(subdir) || subdir === ".." || subdir.startsWith(`..${sep}`)) return undefined;
  } catch {
    return undefined;
  }

  const branch = `pi-agent-${agentId}`;
  // A private (0700, mkdtemp) parent, so other local users cannot read the
  // copied repository the way they could a worktree made directly in $TMPDIR.
  let parent: string;
  try {
    parent = mkdtempSync(join(tmpdir(), `pi-agent-${agentId}-`));
  } catch {
    return undefined;
  }
  const worktreePath = join(parent, branch);

  try {
    // Two-phase create: hold `withRepoLock` only for lightweight metadata
    // registration (`--no-checkout --detach --lock`), then run the working-tree
    // checkout in parallel outside the mutex so 10-50 concurrent worktrees don't
    // serialize full tree checkouts.
    const lockKey = repoLockKey(cwd, topLevel);
    const lockReason = `${LOCK_REASON_PREFIX}${process.pid}`;
    const stash = await withRepoLock(lockKey, async () => {
      if (supportsWorktreeAddLock !== false) {
        try {
          await git(pi, cwd, ["worktree", "add", "--no-checkout", "--detach", "--lock", "--reason", lockReason, worktreePath, baseSha], 30000);
          supportsWorktreeAddLock = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (supportsWorktreeAddLock === undefined && /unknown option|usage:/i.test(msg)) {
            supportsWorktreeAddLock = false;
            await git(pi, cwd, ["worktree", "add", "--no-checkout", "--detach", worktreePath, baseSha], 30000);
            await lockWorktree(pi, worktreePath);
          } else {
            throw err;
          }
        }
      } else {
        await git(pi, cwd, ["worktree", "add", "--no-checkout", "--detach", worktreePath, baseSha], 30000);
        await lockWorktree(pi, worktreePath);
      }
      return stashTop(pi, cwd);
    });
    // Populate working tree outside the repo lock with bounded checkout concurrency
    // so 20-100 parallel worktree spawns don't saturate ext4 journal locks or FD limits.
    await withCheckoutSlot(() =>
      git(pi, worktreePath, ["-c", "core.fsmonitor=false", "reset", "--hard", "--no-recurse-submodules", "-q", baseSha], 30000),
    );
    return {
      path: worktreePath,
      branch,
      baseSha,
      workPath: subdir ? join(worktreePath, subdir) : worktreePath,
      ...(stash !== undefined ? { stashTop: stash } : {}),
    };
  } catch {
    // If worktree creation fails, clean up any partial registration and return undefined.
    if (existsSync(worktreePath)) {
      await removeWorktree(pi, cwd, worktreePath).catch(() => {});
    } else {
      removeParentDir(worktreePath);
    }
    return undefined;
  }
}

/**
 * Clean up a worktree after agent completion.
 * - If no changes: remove worktree entirely.
 * - If changes exist: commit them, create a branch, return branch info.
 * - Keep the worktree, and say why, when removing it would delete work the
 *   branch cannot hold: files git ignores that the agent created, or git
 *   repositories inside it that the branch only points to.
 *
 * `beforeRemove` (a workflow `gate`) runs once the agent's changes are
 * committed, while the tree still exists; whatever it changes is discarded
 * afterwards, so test output and updated snapshots never reach the branch.
 */
export async function cleanupWorktree(
  pi: ExtensionAPI,
  cwd: string,
  worktree: WorktreeInfo,
  agentDescription: string,
  beforeRemove?: (worktreePath: string) => Promise<void>,
): Promise<WorktreeCleanupResult> {
  const result = await commitAndRemove(pi, cwd, worktree, agentDescription, beforeRemove);
  // A worktree left on disk is the user's now: unlocked, so `git worktree
  // remove --force` and `prune` treat it like any other.
  if (existsSync(worktree.path)) await unlockWorktree(pi, worktree.path);
  return result;
}

/**
 * Parse `git status --porcelain=v2 --branch --ignored=matching` output in one
 * pass, returning HEAD oid, current branch (undefined if detached), whether any
 * tracked/untracked changes exist, and ignored paths (collapsed directories).
 */
function parsePorcelainV2(raw: string): {
  head?: string;
  branch?: string;
  hasChanges: boolean;
  ignored: string[];
} {
  let head: string | undefined;
  let branch: string | undefined;
  let hasChanges = false;
  const ignored: string[] = [];
  if (!raw) return { hasChanges: false, ignored };
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const ch = line[0];
    if (ch === "#") {
      if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length).trim();
        if (oid && oid !== "(initial)") head = oid;
      } else if (line.startsWith("# branch.head ")) {
        const b = line.slice("# branch.head ".length).trim();
        if (b && b !== "(detached)") branch = b;
      }
    } else if (ch === "!") {
      const p = line.slice(2);
      if (p && !isRegenerable(p)) ignored.push(p);
    } else if (ch === "1" || ch === "2" || ch === "u" || ch === "?") {
      hasChanges = true;
    }
  }
  return { head, branch, hasChanges, ignored };
}

/** Read current HEAD commit directly from worktree metadata when possible, else `git rev-parse HEAD`. */
async function readWorktreeHead(pi: ExtensionAPI, worktreePath: string): Promise<string> {
  const wtGitDir = resolveWorktreeGitDir(worktreePath);
  if (wtGitDir) {
    try {
      const raw = readFileSync(join(wtGitDir, "HEAD"), "utf-8").trim();
      if (/^[0-9a-f]{40,64}$/i.test(raw)) return raw;
      if (raw.startsWith("ref: ")) {
        const common = resolveCommonGitDir(worktreePath);
        if (common) {
          const sha = readPlainRef(common, raw.slice("ref: ".length).trim());
          if (sha) return sha;
        }
      }
    } catch { /* fallback below */ }
  }
  return git(pi, worktreePath, ["rev-parse", "HEAD"], 5000);
}

async function commitAndRemove(
  pi: ExtensionAPI,
  cwd: string,
  worktree: WorktreeInfo,
  agentDescription: string,
  beforeRemove?: (worktreePath: string) => Promise<void>,
): Promise<WorktreeCleanupResult> {
  if (!existsSync(worktree.path)) {
    removeParentDir(worktree.path);
    return { hasChanges: false };
  }

  // The worktree is removed only when it provably holds nothing: status read
  // and empty, and HEAD read and still at the base commit. Any failure along
  // the way (a timeout, a commit or branch error) keeps it and reports where
  // it is, since removing it with --force would discard the agent's work while
  // reporting that it made none.
  const kept: WorktreeCleanupResult = { hasChanges: true, path: worktree.path };
  const notes: string[] = [];
  const lockKey = repoLockKey(cwd);
  let head: string;
  let checkedOutBranch: string | undefined;
  let keepReasons: string[];
  let links: string[] = [];
  try {
    // Single tree walk: returns HEAD oid, branch name, dirty state, AND ignored paths.
    const statusRaw = await git(pi, worktree.path, ["status", "--porcelain=v2", "--branch", "--ignored=matching"], 10000);
    const parsed = parsePorcelainV2(statusRaw);
    checkedOutBranch = parsed.branch;

    let commit = parsed.hasChanges;
    if (parsed.hasChanges || parsed.head !== worktree.baseSha) {
      // Changes exist — stage and commit them, without links that would replace an ignored folder on merge.
      if (parsed.hasChanges) await git(pi, worktree.path, ["add", "-A"], 10000);
      try {
        links = await unstageIgnoredLinks(pi, cwd, worktree);
      } catch {
        return { ...kept, notes: ["Could not verify ignored links. Check the worktree before committing."] };
      }
      if (links.length > 0) commit = (await git(pi, worktree.path, ["diff", "--cached", "--name-only", "HEAD"], 10000)) !== "";
    }
    if (commit) {
      // Truncate description for commit message (no shell sanitization needed — pi.exec uses argv)
      const safeDesc = agentDescription.slice(0, 200);
      // No signing: a gpg/ssh signing setup that needs a passphrase or agent
      // would fail (or hang) this unattended commit.
      const commitArgs = ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", `pi-agent: ${safeDesc}`];
      if (fallbackIdentityRepos.has(lockKey)) {
        await git(pi, worktree.path, [...FALLBACK_IDENTITY, ...commitArgs], 10000);
      } else {
        try {
          await git(pi, worktree.path, commitArgs, 10000);
        } catch (err) {
          // Most often "Please tell me who you are": no user.name/user.email on
          // this machine. Commit as a placeholder author rather than lose the work.
          const errMsg = err instanceof Error ? err.message : String(err);
          const isIdentityMissing = /please tell me who you are|author identity unknown|unable to auto-detect email|empty ident name/i.test(errMsg);
          await git(pi, worktree.path, [...FALLBACK_IDENTITY, ...commitArgs], 10000);
          if (isIdentityMissing) fallbackIdentityRepos.add(lockKey);
        }
      }
      head = await readWorktreeHead(pi, worktree.path);
    } else {
      head = parsed.head ?? await readWorktreeHead(pi, worktree.path);
    }
    keepReasons = await unsavableContent(pi, worktree, head, parsed.ignored);
  } catch {
    return kept;
  }

  if (beforeRemove) {
    try { await beforeRemove(worktree.path); } catch { /* never blocks cleanup */ }
    // Only reset/clean the tree if it will be kept or if the agent's branch is
    // checked out (where the gate could have moved the branch). For a detached
    // worktree that will be deleted immediately after `git branch <name> <head>`,
    // resetting and cleaning is pure throwaway work.
    if (keepReasons.length > 0 || checkedOutBranch === worktree.branch) {
      try {
        await git(pi, worktree.path, ["reset", "-q", "--hard", head], 10000);
        await git(pi, worktree.path, ["clean", "-fdq"], 10000);
      } catch { /* the branch below is created at `head`, whatever the tree holds */ }
    }
  }

  const stash = await stashNote(pi, worktree);
  if (stash) notes.push(stash);
  if (links.length > 0 && head !== worktree.baseSha) notes.push(`Not on the branch: links in place of folders git ignores (${listPaths(links)}).`);

  if (head === worktree.baseSha) {
    if (keepReasons.length > 0) {
      return { hasChanges: true, path: worktree.path, kept: true, notes: [...keepReasons, ...notes] };
    }
    // No changes — remove worktree
    await removeWorktree(pi, cwd, worktree.path);
    return { hasChanges: false, ...(notes.length > 0 ? { notes } : {}) };
  }

  try {
    // A worktree restored for a resume has the agent's branch checked out, so
    // the commit above is already on it: nothing to create.
    if (checkedOutBranch !== worktree.branch) {
      // Create a branch pointing at the agent's last commit. If the branch
      // already exists, append a suffix to avoid overwriting previous work.
      let branchName = worktree.branch;
      try {
        await git(pi, worktree.path, ["branch", branchName, head], 5000);
      } catch {
        // Branch already exists — use a unique suffix
        branchName = `${worktree.branch}-${Date.now()}`;
        await git(pi, worktree.path, ["branch", branchName, head], 5000);
      }
      // Update branch name in worktree info for the caller
      worktree.branch = branchName;
    }
    // Claimed only once the ref provably points at the agent's commit.
    const common = resolveCommonGitDir(worktree.path);
    const directSaved = common ? readPlainRef(common, `refs/heads/${worktree.branch}`) : undefined;
    const saved = directSaved ?? await git(pi, worktree.path, ["rev-parse", "--verify", "-q", `refs/heads/${worktree.branch}`], 5000);
    if (saved !== head) return { ...kept, notes };
    if (worktree.recovering) {
      const receipt = recoveryFile(cwd, worktree.path);
      if (!receipt) return { ...kept, notes };
      writeFileSync(receipt, `${head} ${worktree.branch}`, { flag: "wx", mode: 0o600 });
    }
  } catch {
    return { ...kept, notes };
  }

  if (keepReasons.length > 0) {
    return { hasChanges: true, branch: worktree.branch, path: worktree.path, kept: true, notes: [...keepReasons, ...notes] };
  }

  // Remove the worktree (branch persists in main repo)
  await removeWorktree(pi, cwd, worktree.path);

  return {
    hasChanges: true,
    branch: worktree.branch,
    path: worktree.path,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * What removing the worktree would delete although it is not on `head`:
 * git repositories the branch only points to (their commits and files live
 * only inside the worktree), and ignored files that are not regenerable.
 * One reason per kind, worded for the result note.
 */
async function unsavableContent(
  pi: ExtensionAPI,
  worktree: WorktreeInfo,
  head: string,
  preScannedIgnored?: string[],
): Promise<string[]> {
  const reasons: string[] = [];
  if (head !== worktree.baseSha) {
    // `:<old mode> <new mode> <old> <new> <status>\t<path>`; mode 160000 is a gitlink.
    const diff = await git(pi, worktree.path, ["diff", "--raw", "--no-renames", "--no-abbrev", worktree.baseSha, head], 10000);
    const repos = diff.split("\n")
      .map((line) => /^:\d+ (\d+) \S+ \S+ \S+\t(.+)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null && m[1] === "160000")
      .map((m) => m[2]);
    if (repos.length > 0) {
      reasons.push(`it contains git repositories whose contents the branch cannot hold (${listPaths(repos)})`);
    }
  }
  const ignored = preScannedIgnored ?? (await git(pi, worktree.path, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], 10000))
    .split("\n")
    .filter((path) => path && !isRegenerable(path));
  if (ignored.length > 0) {
    reasons.push(`it holds files git ignores, which are not on any branch (${listPaths(ignored)})`);
  }
  return reasons;
}

/**
 * Take links out of the commit that stand where the repository ignores a
 * directory, such as a `node_modules` linked to the main checkout.
 * `node_modules/` in .gitignore does not match a link, and merging one would
 * replace the user's ignored folder without a conflict. The link itself stays
 * in the worktree. Returns the paths left out.
 */
async function unstageIgnoredLinks(pi: ExtensionAPI, repo: string, worktree: WorktreeInfo): Promise<string[]> {
  const raw = await git(pi, worktree.path, ["diff", "--cached", "--raw", "-z", "--no-renames", "--diff-filter=A", worktree.baseSha], 10000);
  const fields = raw.split("\0");
  const links: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i].startsWith(":000000 120000 ")) links.push(fields[i + 1]);
  }
  if (links.length === 0) return [];
  // Asked in the main checkout: git refuses to look past a link, and that is where the folder would be lost.
  const top = await git(pi, repo, ["rev-parse", "--show-toplevel"], 5000);
  const ignored: string[] = [];
  for (const link of links) {
    const result = await commandExec(pi)("git", ["check-ignore", "-q", "--", `${link}/`], { cwd: top, timeout: 5000 });
    if (result.killed || (result.code !== 0 && result.code !== 1)) throw new Error("git check-ignore failed");
    if (result.code === 0) ignored.push(link);
  }
  if (ignored.length > 0) await git(pi, worktree.path, ["rm", "--cached", "-q", "--", ...ignored.map((p) => `:(top,literal)${p}`)], 10000);
  return ignored;
}

// Key by the private mkdtemp directory, not just the requested branch. Git
// may have given a recovered branch a suffix to avoid another user's branch.
function recoveryFile(repo: string, path: string): string | undefined {
  const dir = resolveCommonGitDir(repo);
  return dir && join(dir, `pi-recovery-${basename(dirname(path))}`);
}

/** Read-only check shared by list_subagents and restore. Never create or lock a worktree when listing. */
export async function worktreeResumeTarget(
  pi: ExtensionAPI,
  repo: string,
  worktree: WorktreeInfo,
  prior: WorktreeCleanupResult | undefined,
): Promise<{ error: string } | { branch?: string; targetSha: string }> {
  let branch = prior?.hasChanges ? prior.branch : undefined;
  let savedHead: string | undefined;
  const receipt = prior === undefined ? recoveryFile(repo, worktree.path) : undefined;
  if (receipt && existsSync(receipt)) {
    try {
      [savedHead, branch] = readFileSync(receipt, "utf8").split(" ");
      if (!savedHead || !branch?.startsWith("pi-agent-")) throw new Error("Invalid recovery record");
    } catch {
      return { error: "its worktree recovery record is unreadable" };
    }
  }
  if (prior?.hasChanges && !branch) {
    // Kept on disk because its changes could not be committed, and now gone.
    return { error: `its worktree \`${worktree.path}\` was kept with uncommitted changes and no longer exists` };
  }
  let targetSha = worktree.baseSha;
  try {
    if (branch) {
      targetSha = await git(pi, repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], 5000);
      if (savedHead && targetSha !== savedHead) return { error: `its recovered branch \`${branch}\` has moved` };
    } else {
      await git(pi, repo, ["cat-file", "-e", `${worktree.baseSha}^{commit}`], 5000);
    }
  } catch {
    return { error: branch
      ? `its branch \`${branch}\` no longer exists`
      : `its base commit ${worktree.baseSha.slice(0, 12)} no longer exists in \`${repo}\`` };
  }

  return { branch, targetSha };
}

/**
 * Put back the worktree a finished isolated agent ran in, at the SAME path, so
 * it can be resumed. The path matters: a resumed session's tools are bound to
 * it and its history names it, and Pi's write tool creates missing parent
 * directories — run against a removed worktree, writes would land in an
 * orphaned temp directory outside the repo and never reach a branch.
 *
 * - The agent's changes were committed to a branch: check that branch out
 *   (detached at its tip when it is checked out elsewhere).
 * - It made no changes: a detached worktree at its base commit.
 * - The worktree is still there (kept by cleanup): use it, on its branch when
 *   it is at the tip.
 *
 * `worktree.baseSha` is moved to the restored HEAD, so the cleanup after the
 * resumed run sees only that run's changes. Returns an error message, or
 * undefined on success; on failure nothing is left behind.
 */
export async function restoreWorktree(
  pi: ExtensionAPI,
  repo: string,
  worktree: WorktreeInfo,
  prior: WorktreeCleanupResult | undefined,
): Promise<string | undefined> {
  await recoveries.get(repoLockKey(repo))?.catch(() => {});
  if (existsSync(worktree.path)) {
    try {
      await git(pi, worktree.path, ["rev-parse", "--is-inside-work-tree"], 5000);
      // Kept by an earlier cleanup, so unlocked: in use again from here.
      await lockWorktree(pi, worktree.path);
    } catch {
      return `its worktree path \`${worktree.path}\` exists but is not a git work tree`;
    }
    // Cleanup left it detached at the tip of the agent's branch. Put it back on
    // the branch if it is still there, or new commits would need another one.
    try {
      const at = await git(pi, worktree.path, ["rev-parse", "HEAD", `refs/heads/${worktree.branch}`], 5000);
      const [head, tip] = at.split("\n");
      if (prior?.branch === worktree.branch && head === tip) await git(pi, worktree.path, ["checkout", "-q", "--no-overwrite-ignore", worktree.branch, "--"], 10000);
    } catch { /* it has none, or it is checked out elsewhere */ }
    return undefined;
  }

  const target = await worktreeResumeTarget(pi, repo, worktree, prior);
  if ("error" in target) return target.error;
  const { branch, targetSha } = target;

  // The private parent createWorktree made with mkdtemp. Recreated with the
  // same mode; an existing one is used only if it is still ours and private.
  const parent = dirname(worktree.path);
  let createdParent = false;
  if (existsSync(parent)) {
    const st = statSync(parent);
    const ownedByUs = process.getuid === undefined || st.uid === process.getuid();
    if (!st.isDirectory() || !ownedByUs || (st.mode & 0o077) !== 0) {
      return `\`${parent}\` exists and is not a private directory of this user`;
    }
  } else {
    try {
      mkdirSync(parent, { mode: 0o700 });
      createdParent = true;
    } catch (err) {
      return `cannot recreate \`${parent}\`: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const lockKey = repoLockKey(repo);
  try {
    await withRepoLock(lockKey, async () => {
      // Only prune if a stale admin entry exists for this worktree name.
      const common = resolveCommonGitDir(repo);
      if (!common || existsSync(join(common, "worktrees", basename(worktree.path)))) {
        try { await git(pi, repo, ["worktree", "prune"], 5000); } catch { /* best effort */ }
      }
      if (branch) {
        try {
          await git(pi, repo, ["worktree", "add", worktree.path, branch], 30000);
        } catch {
          // Checked out in another worktree: work detached at its tip; cleanup
          // then saves new commits to a suffixed branch instead of moving it.
          await git(pi, repo, ["worktree", "add", "--detach", worktree.path, branch], 30000);
        }
        worktree.branch = branch;
      } else {
        await git(pi, repo, ["worktree", "add", "--detach", worktree.path, worktree.baseSha], 30000);
      }
      await lockWorktree(pi, worktree.path);
    });
    worktree.baseSha = targetSha;
    worktree.stashTop = await stashTop(pi, repo);
    if (prior === undefined && branch) {
      worktree.recovered = { hasChanges: true, branch, path: worktree.path };
      const receipt = recoveryFile(repo, worktree.path);
      if (receipt) try { unlinkSync(receipt); } catch { /* already removed */ }
    }
  } catch (err) {
    if (existsSync(worktree.path)) await removeWorktree(pi, repo, worktree.path);
    else if (createdParent) removeParentDir(worktree.path);
    return `\`git worktree add\` failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  return undefined;
}

/** Remove the private parent createWorktree made, once the worktree is gone. */
function removeParentDir(worktreePath: string): void {
  try { rmdirSync(dirname(worktreePath)); } catch { /* not empty or already gone */ }
}

/**
 * Force-remove a worktree. Recursively deletes working-tree contents outside
 * `withRepoLock` in parallel so concurrent cleanups only serialize the tiny
 * `.git/worktrees` metadata removal.
 */
async function removeWorktree(pi: ExtensionAPI, cwd: string, worktreePath: string): Promise<void> {
  try {
    const entries = await readdirAsync(worktreePath);
    await Promise.all(
      entries
        .filter((name) => name !== ".git")
        .map((name) => rmAsync(join(worktreePath, name), { recursive: true, force: true }).catch(() => {})),
    );
  } catch { /* already gone or unreadable */ }
  const lockKey = repoLockKey(cwd);
  await withRepoLock(lockKey, async () => {
    try {
      // Twice: once for local changes, once more for our own lock.
      await git(pi, cwd, ["worktree", "remove", "--force", "--force", worktreePath], 10000);
    } catch {
      // If git worktree remove fails, try pruning
      try {
        await git(pi, cwd, ["worktree", "prune"], 5000);
      } catch { /* ignore */ }
    }
  });
  removeParentDir(worktreePath);
}

/**
 * Prune any orphaned worktrees (crash recovery).
 */
export async function pruneWorktrees(pi: ExtensionAPI, cwd: string): Promise<void> {
  const gitDir = findPlainGitDir(cwd);
  if (gitDir === null || (gitDir !== undefined && !hasAnyAgentWorktreeDir(gitDir))) return;
  try {
    await withRepoLock(repoLockKey(cwd), () => git(pi, cwd, ["worktree", "prune"], 5000));
  } catch { /* ignore */ }
}

/**
 * A running agent's worktree is locked with this reason and the owning
 * process id, so a later start (this process or another) can tell a live
 * agent's worktree from one whose process died.
 */
const LOCK_REASON_PREFIX = "pi-agent pid ";

async function lockWorktree(pi: ExtensionAPI, path: string): Promise<void> {
  try {
    await git(pi, path, ["worktree", "lock", "--reason", `${LOCK_REASON_PREFIX}${process.pid}`, path], 5000);
  } catch { /* best effort: an old git without `worktree lock` still works, unprotected */ }
}

async function unlockWorktree(pi: ExtensionAPI, path: string): Promise<void> {
  const wtGitDir = resolveWorktreeGitDir(path);
  if (wtGitDir) {
    try {
      unlinkSync(join(wtGitDir, "locked"));
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    }
  }
  try { await git(pi, path, ["worktree", "unlock", path], 5000); } catch { /* not locked */ }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, under another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface RegisteredWorktree {
  path: string;
  head?: string;
  locked?: string;
}

/** `git worktree list --porcelain`, as records. */
async function listWorktrees(pi: ExtensionAPI, repo: string): Promise<RegisteredWorktree[]> {
  const out = await git(pi, repo, ["worktree", "list", "--porcelain"], 10000);
  const records: RegisteredWorktree[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    const record: Partial<RegisteredWorktree> = {};
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) record.path = line.slice("worktree ".length);
      else if (line.startsWith("HEAD ")) record.head = line.slice("HEAD ".length);
      else if (line === "locked") record.locked = "";
      else if (line.startsWith("locked ")) record.locked = line.slice("locked ".length);
    }
    if (record.path) records.push(record as RegisteredWorktree);
  }
  return records;
}

/** The agent id when `path` is a worktree `createWorktree` made, else undefined. */
function agentWorktreeId(path: string): string | undefined {
  const id = /^pi-agent-(.+)$/.exec(basename(path))?.[1];
  return id !== undefined && basename(dirname(path)).startsWith(`pi-agent-${id}-`) ? id : undefined;
}

/**
 * Agent worktrees a previous run left behind, handled at startup.
 *
 * - Locked by a process that is gone (pi was killed, crashed, or quit before
 *   cleanup finished): cleaned up like a finished agent's, so uncommitted work
 *   is committed to `pi-agent-<id>`, the branch a resume of the agent
 *   continues on, and the worktree is removed
 *   unless it holds work a branch cannot carry. A registration whose directory
 *   is gone is unlocked so `git worktree prune` can drop it.
 * - Locked by a live process: an agent running now, here or in another pi.
 *   Left alone.
 * - Unlocked: kept on purpose by an earlier cleanup, or made by a version that
 *   did not lock. Never touched; reported when it still holds uncommitted
 *   work or files git ignores.
 *
 * Returns one line per worktree worth telling the user about.
 */
export function recoverLeftoverWorktrees(pi: ExtensionAPI, repo: string): Promise<string[]> {
  const key = repoLockKey(repo);
  const running = recoveries.get(key);
  if (running) return running;
  const recovery = recoverWorktrees(pi, repo);
  recoveries.set(key, recovery);
  const done = () => { if (recoveries.get(key) === recovery) recoveries.delete(key); };
  recovery.then(done, done);
  return recovery;
}

/** Recoveries still running, by repository: a resume waits, so its worktree is not removed under it. */
const recoveries = new Map<string, Promise<string[]>>();

async function recoverWorktrees(pi: ExtensionAPI, repo: string): Promise<string[]> {
  const gitDir = findPlainGitDir(repo);
  if (gitDir === null || (gitDir !== undefined && !hasAnyAgentWorktreeDir(gitDir))) return [];
  let registered: RegisteredWorktree[];
  try {
    registered = await listWorktrees(pi, repo);
  } catch {
    return []; // not a git repository
  }
  const lines: string[] = [];
  let pruneNeeded = false;
  for (const wt of registered) {
    const id = agentWorktreeId(wt.path);
    if (id === undefined) continue;
    const owner = wt.locked?.startsWith(LOCK_REASON_PREFIX) ? Number(wt.locked.slice(LOCK_REASON_PREFIX.length)) : undefined;
    if (owner !== undefined && processAlive(owner)) continue;

    if (!existsSync(wt.path)) {
      if (owner !== undefined) {
        // From the repository: the worktree's own directory is gone.
        try { await git(pi, repo, ["worktree", "unlock", wt.path], 5000); } catch { /* already unlocked */ }
        pruneNeeded = true;
      }
      continue;
    }

    try {
      if (owner === undefined) {
        const line = await describeKeptWorktree(pi, wt.path);
        if (line) lines.push(line);
        continue;
      }
      const head = wt.head ?? await git(pi, wt.path, ["rev-parse", "HEAD"], 5000);
      // The base the cleanup compares against: HEAD itself when a branch
      // already holds it, else where it left the repository's history.
      const onBranch = (await git(pi, repo, ["for-each-ref", "--count=1", "--contains", head, "refs/heads"], 5000)) !== "";
      const baseSha = onBranch ? head : await git(pi, repo, ["merge-base", head, "HEAD"], 5000);
      const info: WorktreeInfo = { path: wt.path, branch: `pi-agent-${id}`, baseSha, workPath: wt.path };
      info.recovering = true;
      const result = await cleanupWorktree(pi, repo, info, `work of agent ${id}, recovered after pi stopped`);
      if (!result.hasChanges) continue;
      const where = [
        result.branch ? `saved to branch \`${result.branch}\`` : undefined,
        result.path && (result.kept || !result.branch) ? `worktree kept at \`${result.path}\`` : undefined,
      ].filter(Boolean).join("; ");
      lines.push(`Agent ${id} was interrupted with unsaved work: ${where}.${result.notes?.length ? ` ${result.notes.join(" ")}` : ""}`);
    } catch { /* unreadable: leave it as it is */ }
  }
  if (pruneNeeded) await pruneWorktrees(pi, repo);
  return lines;
}

/** A line about an unlocked agent worktree that still holds something, or undefined. */
async function describeKeptWorktree(pi: ExtensionAPI, path: string): Promise<string | undefined> {
  const status = await git(pi, path, ["status", "--porcelain"], 10000);
  if (status) return `Agent worktree \`${path}\` has uncommitted changes.`;
  const ignored = (await git(pi, path, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], 10000))
    .split("\n")
    .filter((p) => p && !isRegenerable(p));
  if (ignored.length > 0) {
    return `Agent worktree \`${path}\` is kept for files git ignores (${listPaths(ignored)}); ` +
      `remove it with \`git worktree remove --force ${path}\` when done.`;
  }
  return undefined;
}

/** How old a merged `pi-agent-*` branch must be before startup deletes it. */
export const MERGED_BRANCH_MAX_AGE_DAYS = 7;

/**
 * Delete `pi-agent-*` branches that are fully merged into HEAD and whose last
 * commit is older than {@link MERGED_BRANCH_MAX_AGE_DAYS}. Merged means every
 * commit is already in HEAD, so nothing is lost; `git branch -d` checks that
 * again and refuses a branch checked out in a worktree. Returns the names.
 */
export async function pruneMergedAgentBranches(pi: ExtensionAPI, repo: string, now = Date.now()): Promise<string[]> {
  const gitDir = findPlainGitDir(repo);
  if (gitDir === null || (gitDir !== undefined && !hasAnyAgentBranchRef(gitDir))) return [];
  let listing: string;
  try {
    listing = await git(pi, repo, ["for-each-ref", "--merged=HEAD", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads/pi-agent-*"], 10000);
  } catch {
    return [];
  }
  const cutoff = now / 1000 - MERGED_BRANCH_MAX_AGE_DAYS * 86_400;
  const expired: string[] = [];
  for (const line of listing.split("\n")) {
    const [name, time] = line.split("\t");
    if (!name || !(Number(time) < cutoff)) continue;
    expired.push(name);
  }
  if (expired.length === 0) return [];
  const deleted: string[] = [];
  const CHUNK_SIZE = 50;
  for (let i = 0; i < expired.length; i += CHUNK_SIZE) {
    const chunk = expired.slice(i, i + CHUNK_SIZE);
    const res = await commandExec(pi)("git", ["branch", "-d", "--", ...chunk], { cwd: repo, timeout: 10000 });
    if (res.killed) continue;
    if (res.code === 0) {
      deleted.push(...chunk);
    } else {
      // Partial success: git still deletes valid branches when one is checked out.
      for (const outLine of res.stdout.split("\n")) {
        const m = /^Deleted branch (\S+) /.exec(outLine);
        if (m) deleted.push(m[1]);
      }
    }
  }
  return deleted;
}
