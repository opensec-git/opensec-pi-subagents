/**
 * skill-loader.ts — Preload named skills.
 *
 * Roots, in precedence order:
 *   - <cwd>/.pi/skills           (project, Pi's standard)
 *   - <cwd>/.agents/skills       (project, cross-tool Agent Skills spec — https://agentskills.io)
 *   - getAgentDir()/skills       (user, default ~/.pi/agent/skills — Pi's standard)
 *   - ~/.agents/skills           (user, cross-tool Agent Skills spec)
 *   - ~/.pi/skills               (legacy global, pre-Pi)
 *
 * Layout per root:
 *   - <root>/<name>.md            (flat file at the top level)
 *   - <root>/.../<name>/SKILL.md  (directory skill, may be nested — Pi's standard)
 *
 * Recursion skips dotfile entries and node_modules. A directory that itself contains
 * SKILL.md is a skill — we don't descend into it (Pi: skills don't nest).
 *
 * Symlinks are rejected for security (deviation from Pi, which follows them).
 */

import type { Dirent } from "node:fs";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createDiscoveryCache } from "./discovery-cache.js";
import { isSymlink, isUnsafeName, safeReadFile } from "./memory.js";

export interface PreloadedSkill {
  name: string;
  content: string;
}

/**
 * Single-pass BFS index of directory skills (`<root>/.../<name>/SKILL.md`) per
 * root, preserving deterministic BFS + byte-order precedence (first match wins).
 * Validate each root on first use in each preload so edits between calls are visible.
 */
interface CachedSkillRootIndex {
  watchedDirs: Array<{ path: string; fp: string }>;
  dirs: Map<string, string[]>;
}
const skillDirIndexCache = new Map<string, CachedSkillRootIndex>();

function dirFingerprint(path: string): string | undefined {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return undefined;
  }
}

function isSkillIndexFresh(cached: CachedSkillRootIndex): boolean {
  for (let i = 0; i < cached.watchedDirs.length; i++) {
    const w = cached.watchedDirs[i];
    if (dirFingerprint(w.path) !== w.fp) return false;
  }
  return true;
}

const readSkillFile = createDiscoveryCache<string | undefined>(
  (path) => safeReadFile(path)?.trim(),
  256,
);

function getRootSkillDirIndex(root: string): Map<string, string[]> {
  const cached = skillDirIndexCache.get(root);
  if (cached && isSkillIndexFresh(cached)) {
    return cached.dirs;
  }

  const dirs = new Map<string, string[]>();
  const watchedDirs: Array<{ path: string; fp: string }> = [];
  const queue: string[] = [root];
  let head = 0;

  while (head < queue.length) {
    const current = queue[head++];
    const fp = dirFingerprint(current);
    if (fp !== undefined) watchedDirs.push({ path: current, fp });

    let entries: Dirent<string>[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    // Deterministic byte-order traversal — locale-independent.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

      // Symlinked dirs already filtered by entry.isDirectory() — Dirent uses lstat semantics.
      const path = join(current, entry.name);
      const skillMd = join(path, "SKILL.md");
      if (existsSync(skillMd)) {
        let list = dirs.get(entry.name);
        if (!list) {
          list = [];
          dirs.set(entry.name, list);
        }
        list.push(skillMd);
        continue; // Pi rule: skills don't nest — don't descend into a skill dir
      }

      queue.push(path);
    }
  }

  skillDirIndexCache.set(root, { watchedDirs, dirs });
  if (skillDirIndexCache.size > 64) {
    const oldest = skillDirIndexCache.keys().next().value;
    if (oldest !== undefined) skillDirIndexCache.delete(oldest);
  }
  return dirs;
}

function readCachedSkill(filePath: string): string | undefined {
  try {
    return readSkillFile(filePath);
  } catch {
    return undefined;
  }
}

/**
 * `project: false` skips the two project roots — the parent session does not
 * trust the project, and Pi loads no project skills there either.
 */
export function preloadSkills(skillNames: string[], cwd: string, options: { project?: boolean } = {}): PreloadedSkill[] {
  const project = options.project !== false;
  if (skillNames.length === 0) return [];
  const roots = [
    ...(project
      ? [
          join(cwd, ".pi", "skills"), // project — Pi standard
          join(cwd, ".agents", "skills"), // project — Agent Skills spec
        ]
      : []),
    join(getAgentDir(), "skills"), // user — Pi standard
    join(homedir(), ".agents", "skills"), // user — Agent Skills spec
    join(homedir(), ".pi", "skills"), // legacy global, pre-Pi
  ];
  const validRoots: SkillRoot[] = [];
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    if (existsSync(root) && !isSymlink(root)) validRoots.push({ path: root });
  }
  return skillNames.map((name) => ({ name, content: loadSkillContent(name, validRoots, project) }));
}

interface SkillRoot {
  path: string;
  index?: CachedSkillRootIndex["dirs"];
}

function loadSkillContent(name: string, validRoots: readonly SkillRoot[], project: boolean): string {
  if (isUnsafeName(name)) {
    return `(Skill "${name}" skipped: name contains path traversal characters)`;
  }
  for (let i = 0; i < validRoots.length; i++) {
    const root = validRoots[i];
    const flat = readCachedSkill(join(root.path, `${name}.md`));
    if (flat !== undefined) return flat;
    root.index ??= getRootSkillDirIndex(root.path);
    const candidates = root.index.get(name);
    if (candidates) {
      for (let j = 0; j < candidates.length; j++) {
        const content = readCachedSkill(candidates[j]);
        if (content !== undefined) return content;
      }
    }
  }
  return project
    ? `(Skill "${name}" not found in .pi/skills/, .agents/skills/, or global skill locations)`
    : `(Skill "${name}" not found in global skill locations; project skills are not loaded because this project is not trusted)`;
}
