/**
 * output-file.ts — Streaming JSONL output file for agent transcripts.
 *
 * Creates a per-agent output file that streams conversation turns as JSONL,
 * matching Claude Code's task output file format.
 */

import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";

/**
 * Project/global default for writing a subagent's `.output` transcript; a custom
 * agent's `output_transcript` overrides it per agent.
 *
 * State lives here rather than in an index.ts closure because both spawn paths
 * need it — the top-level Agent tool and the nested delegation tools. Same
 * reason `scopeModels` lives in model-scope.ts: a setting only one path can read
 * is a setting the other path silently ignores.
 */
let outputTranscriptDefault = true;

export function getOutputTranscriptDefault(): boolean { return outputTranscriptDefault; }
export function setOutputTranscriptDefault(b: boolean): void { outputTranscriptDefault = b; }

/**
 * Encode a cwd path as a filesystem-safe directory name. Handles:
 *   - POSIX:   "/home/user/project"        → "home-user-project"
 *   - Windows: "C:\Users\foo\project"      → "Users-foo-project"
 *   - UNC:     "\\\\server\\share\\project"  → "server-share-project"
 */
export function encodeCwd(cwd: string): string {
  return cwd
    .replace(/[/\\]/g, "-")        // both separators → dash
    .replace(/^[A-Za-z]:-/, "")    // strip Windows drive prefix ("C:-")
    .replace(/^-+/, "");           // strip leading dashes (POSIX root, UNC)
}

const ensuredTaskDirs = new Set<string>();
let ensuredRootDir: string | undefined;

/**
 * The per-session scratch directory, created if missing.
 * Mirrors Claude Code's layout: /tmp/{prefix}-{uid}/{encoded-cwd}/{sessionId}/tasks
 *
 * Shared with the workflow tool, which persists each invocation's script here so
 * iterating on one is edit-file-then-rerun — the same convention, one directory.
 */
function ensureTaskRootAndDir(root: string, dir: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // chmod is a no-op on Windows and throws on some Windows filesystems.
  // On Unix we still want to enforce 0o700 past umask, so only swallow on Windows.
  try {
    chmodSync(root, 0o700);
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function sessionTaskDir(cwd: string, sessionId: string): string {
  const encoded = encodeCwd(cwd);
  const root = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`);
  const dir = join(root, encoded, sessionId, "tasks");
  if (ensuredRootDir === root && ensuredTaskDirs.has(dir)) {
    return dir;
  }
  ensureTaskRootAndDir(root, dir);
  ensuredRootDir = root;
  if (ensuredTaskDirs.size >= 64) {
    const oldest = ensuredTaskDirs.values().next().value;
    if (oldest !== undefined) ensuredTaskDirs.delete(oldest);
  }
  ensuredTaskDirs.add(dir);
  return dir;
}

/** Create the output file path, ensuring the directory exists. */
export function createOutputFilePath(cwd: string, agentId: string, sessionId: string): string {
  return join(sessionTaskDir(cwd, sessionId), `${agentId}.output`);
}

/**
 * Ensure a transcript file exists without disturbing what is already in it.
 *
 * A resume reuses the agent's existing transcript (same deterministic path), so
 * it must never call `writeInitialEntry` — that truncates, discarding turns the
 * completion notification still points the user at, and any history the session
 * has since compacted away is gone for good. Appending nothing creates the file
 * when this is the agent's first transcript and is a no-op when it is not.
 */
export function ensureOutputFile(path: string): void {
  try {
    appendFileSync(path, "", "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      try {
        ensuredRootDir = undefined;
        ensuredTaskDirs.clear();
        const root = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`);
        ensureTaskRootAndDir(root, join(path, ".."));
        appendFileSync(path, "", "utf-8");
      } catch { /* ignore — streaming writes are best-effort too */ }
    }
  }
}

/** Write the initial user prompt entry. */
export function writeInitialEntry(path: string, agentId: string, prompt: string, cwd: string): void {
  const entry = {
    isSidechain: true,
    agentId,
    type: "user",
    message: { role: "user", content: prompt },
    timestamp: new Date().toISOString(),
    cwd,
  };
  const payload = JSON.stringify(entry) + "\n";
  try {
    writeFileSync(path, payload, "utf-8");
  } catch (err) {
    // If a cached task dir was removed externally, clear cache, recreate root + dir with 0o700, and retry once.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      ensuredRootDir = undefined;
      ensuredTaskDirs.clear();
      const root = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`);
      ensureTaskRootAndDir(root, join(path, ".."));
      writeFileSync(path, payload, "utf-8");
    } else {
      throw err;
    }
  }
}

/**
 * Subscribe to session events and flush new messages to the output file on each turn_end.
 * Returns a cleanup function that does a final flush and unsubscribes.
 */
export function streamToOutputFile(
  session: AgentSession,
  path: string,
  agentId: string,
  cwd: string,
  startIndex?: number,
): () => void {
  // Index of the first message this stream is responsible for. A spawn writes
  // messages[0] as the initial prompt entry, so it starts at 1. A resume hands
  // in the session's length as of just before the run: the session already
  // holds every prior turn, and re-emitting those would duplicate history that
  // is already in the file.
  //
  // Pi 1.0 puts the system prompt and tool loadout changes in the transcript as
  // `role: "system"` messages, so on a spawn messages[0] is the system prompt
  // and the prompt already written by writeInitialEntry sits after it. The
  // spawn anchor is therefore the first user message, found on first flush
  // (`undefined` until then), and system messages are never written: they are
  // not conversation, and would otherwise land in the file as `toolResult`.
  let writtenCount: number | undefined = startIndex;

  const flush = () => {
    const messages = session.messages;
    if (writtenCount === undefined) {
      const firstUser = messages.findIndex((m) => m.role === "user");
      if (firstUser < 0) return;
      writtenCount = firstUser + 1;
    }
    // One write per flush, not one per message: a turn with many tool results
    // is a single synchronous append on pi's event loop. Same lines, same order.
    if (writtenCount >= messages.length) return;
    const timestamp = new Date().toISOString();
    let chunk = "";
    while (writtenCount < messages.length) {
      const msg = messages[writtenCount];
      writtenCount++;
      if ((msg.role as string) === "system") continue;
      const entry = {
        isSidechain: true,
        agentId,
        type: msg.role === "assistant" ? "assistant" : msg.role === "user" ? "user" : "toolResult",
        message: msg,
        timestamp,
        cwd,
      };
      chunk += JSON.stringify(entry) + "\n";
    }
    if (!chunk) return;
    try {
      appendFileSync(path, chunk, "utf-8");
    } catch { /* ignore write errors */ }
  };

  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    switch (event.type) {
      case "turn_end":
      case "compaction_start":
        flush();
        break;
      case "compaction_end":
        if (!event.aborted && event.result) {
          queueMicrotask(() => { writtenCount = session.messages.length; });
        }
        break;
    }
  });

  return () => {
    flush();
    unsubscribe();
  };
}
