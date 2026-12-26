/**
 * memory.ts — Persistent agent memory: per-agent memory directories that persist across sessions.
 *
 * Memory scopes:
 *   - "user"    → getAgentDir()/agent-memory/{agent-name}/ (default ~/.pi/agent/agent-memory/, honors $PI_CODING_AGENT_DIR)
 *   - "project" → .pi/agent-memory/{agent-name}/
 *   - "local"   → .pi/agent-memory-local/{agent-name}/
 *
 * The user scope previously hardcoded ~/.pi/agent-memory/. That legacy location
 * is still honored (read + write) when it exists and the new location doesn't,
 * so existing memories aren't orphaned.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { MemoryScope } from "./types.js";

/** Maximum lines to read from MEMORY.md */
const MAX_MEMORY_LINES = 200;

/**
 * Returns true if a name contains characters not allowed in agent/skill names.
 * Uses a whitelist: only alphanumeric, hyphens, underscores, and dots (no leading dot).
 */
export function isUnsafeName(name: string): boolean {
  if (!name || name.length > 128) return true;
  return !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name);
}

/**
 * Returns true if the given path is a symlink (defense against symlink attacks).
 */
export function isSymlink(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Safely read a file, rejecting symlinks.
 * Returns undefined if the file doesn't exist, is a symlink, or can't be read.
 */
export function safeReadFile(filePath: string): string | undefined {
  try {
    if (lstatSync(filePath).isSymbolicLink()) return undefined;
    return readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

/**
 * `<cwd>/.pi/<root>/<agentName>`. Refuses a symlinked `.pi` or `<root>`: both
 * come from the project, so a cloned repo could point them anywhere. The last
 * component is checked where the directory is created or read.
 */
function projectMemoryDir(cwd: string, root: string, agentName: string): string {
  for (const dir of [join(cwd, ".pi"), join(cwd, ".pi", root)]) {
    if (isSymlink(dir)) throw new Error(`Refusing to use symlinked memory directory: ${dir}`);
  }
  return join(cwd, ".pi", root, agentName);
}

/**
 * Resolve the memory directory path for a given agent + scope + cwd.
 * Throws if agentName contains path traversal characters, or if a project or
 * local path goes through a symlinked `.pi` or memory root.
 */
export function resolveMemoryDir(name: string, scope: MemoryScope, cwd: string): string {
  // "~" is outside the safe-name alphabet, so encoded names can never
  // alias an existing plain name, even if the latter resembles a digest.
  const agentName = isUnsafeName(name) ? "~" + createHash("sha256").update(name).digest("hex") : name;
  if (!name.trim() || name.length > 128 || name.trimStart().startsWith(".") || /[/\\\0]/.test(name)) {
    throw new Error(`Unsafe agent name for memory directory: "${name}"`);
  }
  switch (scope) {
    case "user": {
      const current = join(getAgentDir(), "agent-memory", agentName);
      // Legacy location from when this path was hardcoded. Keep using it if it
      // already holds this agent's memory and the new location hasn't been
      // created yet — otherwise existing memories would be silently orphaned.
      const legacy = join(homedir(), ".pi", "agent-memory", agentName);
      if (!existsSync(current) && existsSync(legacy) && !isSymlink(legacy)) {
        return legacy;
      }
      return current;
    }
    case "project":
      return projectMemoryDir(cwd, "agent-memory", agentName);
    case "local":
      return projectMemoryDir(cwd, "agent-memory-local", agentName);
  }
}

/**
 * Ensure the memory directory exists, creating it if needed.
 * Refuses a symlinked memory directory; `resolveMemoryDir` has already refused
 * a symlinked `.pi` or memory root above it.
 */
export function ensureMemoryDir(memoryDir: string): void {
  // Single lstatSync checks both existence and symlink status.
  try {
    if (lstatSync(memoryDir).isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked memory directory: ${memoryDir}`);
    }
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  mkdirSync(memoryDir, { recursive: true });
}

function readMemoryIndexVerified(memoryDir: string): string | undefined {
  const memoryFile = join(memoryDir, "MEMORY.md");
  const content = safeReadFile(memoryFile);
  if (content === undefined) return undefined;

  let lines = 1;
  let idx = content.indexOf("\n");
  while (idx !== -1) {
    if (lines === MAX_MEMORY_LINES) {
      return content.slice(0, idx) + "\n... (truncated at 200 lines)";
    }
    lines++;
    idx = content.indexOf("\n", idx + 1);
  }
  return content;
}

/**
 * Read the first N lines of MEMORY.md from the memory directory, if it exists.
 * Returns undefined if no MEMORY.md exists or if the path is a symlink.
 */
export function readMemoryIndex(memoryDir: string): string | undefined {
  // Reject symlinked memory directories
  if (isSymlink(memoryDir)) return undefined;
  return readMemoryIndexVerified(memoryDir);
}

/**
 * Build the memory block to inject into the agent's system prompt.
 * Also ensures the memory directory exists (creates it if needed).
 */
export function buildMemoryBlock(agentName: string, scope: MemoryScope, cwd: string): string {
  const memoryDir = resolveMemoryDir(agentName, scope, cwd);
  // Create the memory directory so the agent can immediately write to it
  ensureMemoryDir(memoryDir);

  const existingMemory = readMemoryIndexVerified(memoryDir);

  const header = `# Agent Memory

You have a persistent memory directory at: ${memoryDir}/
Memory scope: ${scope}

This memory persists across sessions. Use it to build up knowledge over time.`;

  const memoryContent = existingMemory
    ? `\n\n## Current MEMORY.md\n${existingMemory}`
    : `\n\nNo MEMORY.md exists yet. Create one at ${join(memoryDir, "MEMORY.md")} to start building persistent memory.`;

  const instructions = `

## Memory Instructions
- MEMORY.md is an index file — keep it concise (under 200 lines). Lines after 200 are truncated.
- Store detailed memories in separate files within ${memoryDir}/ and link to them from MEMORY.md.
- Each memory file should use this frontmatter format:
  \`\`\`markdown
  ---
  name: <memory name>
  description: <one-line description>
  type: <user|feedback|project|reference>
  ---
  <memory content>
  \`\`\`
- Update or remove memories that become outdated. Check for existing memories before creating duplicates.
- You have Read, Write, and Edit tools available for managing memory files.`;

  return header + memoryContent + instructions;
}

/**
 * Build a read-only memory block for agents that lack write/edit tools.
 * Does NOT create the memory directory — agents can only consume existing memory.
 */
export function buildReadOnlyMemoryBlock(agentName: string, scope: MemoryScope, cwd: string): string {
  const memoryDir = resolveMemoryDir(agentName, scope, cwd);
  const existingMemory = readMemoryIndex(memoryDir);

  const header = `# Agent Memory (read-only)

Memory scope: ${scope}
You have read-only access to memory. You can reference existing memories but cannot create or modify them.`;

  const memoryContent = existingMemory
    ? `\n\n## Current MEMORY.md\n${existingMemory}`
    : `\n\nNo memory is available yet. Other agents or sessions with write access can create memories for you to consume.`;

  return header + memoryContent;
}
