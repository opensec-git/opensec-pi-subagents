/**
 * session-file.ts — Can an agent's saved pi session be reopened, and what did
 * it end with?
 *
 * Checked before a reopen is announced or started. Opening happens inside the
 * spawned run, so without this a missing or corrupt file surfaces only as a
 * failed agent after the UI has already said "Resuming", and an empty file
 * silently becomes a fresh conversation that has forgotten everything.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import {
  buildSessionContext,
  migrateSessionEntries,
  parseSessionEntries,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { extractText } from "./context.js";

const HEADER_READ_BYTES = 4096;
const TAIL_READ_BYTES = 65536;

/** Read up to `maxBytes` from the start of a file without reading the whole file. */
function readFileHead(path: string, maxBytes: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf-8");
  } finally {
    closeSync(fd);
  }
}

/** Check whether the first non-empty JSONL line is a valid pi session header. */
function hasValidSessionHeader(head: string): boolean {
  let start = 0;
  if (head.startsWith("\uFEFF")) start = 1;
  while (start < head.length) {
    const nl = head.indexOf("\n", start);
    const line = (nl === -1 ? head.slice(start) : head.slice(start, nl)).trim();
    if (line.length > 0) {
      const parsed = JSON.parse(line) as { type?: unknown } | null;
      return parsed?.type === "session";
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return false;
}

/** Why the session file cannot be reopened, or undefined when it can. */
export function sessionFileProblem(path: string): string | undefined {
  let size: number;
  try {
    size = statSync(path).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return `its session file is gone (${path})`;
    }
    return `its session file cannot be read: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (size === 0) return `its session file is empty (${path})`;
  try {
    const head = readFileHead(path, Math.min(size, HEADER_READ_BYTES));
    if (!hasValidSessionHeader(head)) {
      return `its session file cannot be read: Invalid session file (missing session header)`;
    }
  } catch (err) {
    return `its session file cannot be read: ${err instanceof Error ? err.message : String(err)}`;
  }
  return undefined;
}

/** The last entry a session file holds, past a line the crash cut short; undefined when there is none to read. */
export function lastEntryId(path: string): string | undefined {
  let lines: string[];
  try {
    lines = readFileSync(path, "utf-8").trimEnd().split("\n");
  } catch {
    return undefined;
  }
  for (let i = lines.length - 1; i > 0; i--) { // line 0 is the header
    try {
      const { id } = JSON.parse(lines[i]) as { id?: unknown };
      return typeof id === "string" ? id : undefined;
    } catch { /* cut short */ }
  }
  return undefined;
}

/** What an agent's saved session says about how its last run ended. */
export interface SavedResult {
  /** Text of the last assistant message with text since the latest user prompt; "" when none does. */
  text: string;
  /** The provider error the last run's final assistant message stopped on, if it did. */
  error?: string;
  /** `provider/id` the session last ran on, when it records one. */
  model?: string;
  thinking?: string;
}

/**
 * Fast tail scan for large linear session files (> 64 KB): avoids reading and
 * parsing multi-MB JSONL transcripts just to grab the final assistant text,
 * error, model, and thinking level. Returns `undefined` to fall back to the
 * full `buildSessionContext` parser whenever anything non-linear or incomplete
 * is seen in the tail window.
 */
function tryReadSavedResultFromTail(path: string, size: number, leafId?: string): SavedResult | string | undefined {
  const fd = openSync(path, "r");
  try {
    const headBuf = Buffer.allocUnsafe(Math.min(size, HEADER_READ_BYTES));
    const headBytes = readSync(fd, headBuf, 0, headBuf.length, 0);
    try {
      if (!hasValidSessionHeader(headBuf.subarray(0, headBytes).toString("utf-8"))) {
        return `its session file is not a pi session (${path})`;
      }
    } catch {
      return undefined;
    }

    const tailLen = Math.min(size, TAIL_READ_BYTES);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const readBytes = readSync(fd, tailBuf, 0, tailLen, size - tailLen);
    const raw = tailBuf.subarray(0, readBytes).toString("utf-8");
    const firstNewline = size > tailLen ? raw.indexOf("\n") : -1;
    const chunk = firstNewline !== -1 ? raw.slice(firstNewline + 1) : raw;
    const lines = chunk.split("\n");

    const result: SavedResult = { text: "" };
    let foundText = false;
    let sawFinalAssistant = false;
    // The last run starts at the last user prompt: nothing before it is its answer.
    let pastLastPrompt = false;
    let expectedParentId: string | null | undefined = leafId;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return undefined;
      }
      const type = entry.type;
      if (type === "branch_summary" || type === "compaction") return undefined;
      // Verify linear parent chain so branched sessions fall back to full context.
      if (expectedParentId !== undefined && entry.id !== expectedParentId) return undefined;
      if (typeof entry.parentId === "string" || entry.parentId === null) {
        expectedParentId = entry.parentId;
      }
      if (type === "model_change" && !result.model) {
        if (typeof entry.provider === "string" && typeof entry.modelId === "string") {
          result.model = `${entry.provider}/${entry.modelId}`;
        }
      } else if (type === "thinking_level_change" && !result.thinking) {
        if (typeof entry.thinkingLevel === "string") {
          result.thinking = entry.thinkingLevel;
        }
      } else if (type === "message") {
        const message = entry.message as {
          role?: string;
          content?: unknown;
          stopReason?: string;
          errorMessage?: string;
          provider?: string;
          model?: string;
        } | undefined;
        // Never borrow output from an earlier invocation after an empty resume.
        if (message?.role === "user") pastLastPrompt = true;
        if (message?.role === "assistant") {
          if (!result.model && typeof message.provider === "string" && typeof message.model === "string") {
            result.model = `${message.provider}/${message.model}`;
          }
          if (!sawFinalAssistant && !pastLastPrompt && message.stopReason === "error") {
            result.error = message.errorMessage?.trim() || "provider error with no output";
          }
          sawFinalAssistant = true;
          if (!foundText && !pastLastPrompt) {
            const text = extractText(message.content as never).trim();
            if (text) {
              result.text = text;
              foundText = true;
            }
          }
        }
      }
      if ((foundText || pastLastPrompt) && result.model && result.thinking) {
        return result;
      }
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Read an agent's final result from its saved session file, for an agent whose
 * record was released from memory. Read-only: the file is parsed, never
 * opened through a SessionManager, which writes a header into an empty one.
 * Returns why it cannot be read instead, as `sessionFileProblem` words it.
 */
export function readSavedResult(path: string, leafId?: string): SavedResult | string {
  if (!existsSync(path)) return `its session file is gone (${path})`;
  try {
    const size = statSync(path).size;
    if (size > TAIL_READ_BYTES) {
      const fast = tryReadSavedResultFromTail(path, size, leafId);
      if (fast !== undefined) return fast;
    }
    const fileEntries = parseSessionEntries(readFileSync(path, "utf-8"));
    if (fileEntries[0]?.type !== "session") return `its session file is not a pi session (${path})`;
    migrateSessionEntries(fileEntries);
    const entries = fileEntries.filter((entry): entry is SessionEntry => entry.type !== "session");
    if (leafId && !entries.some(entry => entry.id === leafId)) return "its saved checkpoint is missing";
    const context = buildSessionContext(entries, leafId);
    const result: SavedResult = { text: "" };
    if (context.model) result.model = `${context.model.provider}/${context.model.modelId}`;
    if (context.thinkingLevel) result.thinking = context.thinkingLevel;
    let final = true;
    for (let i = context.messages.length - 1; i >= 0; i--) {
      const message = context.messages[i];
      if (message.role === "user") break;
      if (message.role !== "assistant") continue;
      if (final && message.stopReason === "error") result.error = message.errorMessage?.trim() || "provider error with no output";
      final = false;
      const text = extractText(message.content).trim();
      if (text) {
        result.text = text;
        break;
      }
    }
    return result;
  } catch (err) {
    return `its session file cannot be read: ${err instanceof Error ? err.message : String(err)}`;
  }
}
