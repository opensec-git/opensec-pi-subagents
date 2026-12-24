/**
 * session-file.ts — Can an agent's saved pi session be reopened, and what did
 * it end with?
 *
 * Checked before a reopen is announced or started. Opening happens inside the
 * spawned run, so without this a missing or corrupt file surfaces only as a
 * failed agent after the UI has already said "Resuming", and an empty file
 * silently becomes a fresh conversation that has forgotten everything.
 */

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  buildSessionContext,
  CURRENT_SESSION_VERSION,
  migrateSessionEntries,
  parseSessionEntries,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { extractText } from "./context.js";

const HEADER_READ_BYTES = 4096;
const TAIL_READ_BYTES = 65536;

export const CONTINUATION_ENTRY = "subagents:continuation";

/** Read only the appended portion. Pi's parser skips a torn final JSONL line. */
function* appendedEntries(path: string, offset: number, candidateId?: string) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(TAIL_READ_BYTES);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    const endOffset = fstatSync(fd).size;
    while (offset < endOffset) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, endOffset - offset), offset);
      if (!count) break;
      offset += count;
      const chunk = decoder.write(buffer.subarray(0, count));
      const end = chunk.lastIndexOf("\n") + 1;
      if (end) {
        const text = pending + chunk.slice(0, end);
        if (candidateId) {
          // A simple ID must appear literally or use JSON Unicode escapes.
          // Pi still parses candidates so a mention in message text cannot match.
          for (const line of text.split("\n")) {
            if (line.includes(candidateId) || line.includes("\\u")) yield* parseSessionEntries(line);
          }
        } else {
          yield* parseSessionEntries(text);
        }
        pending = chunk.slice(end);
      } else pending += chunk;
    }
    yield* parseSessionEntries(pending + decoder.end());
  } finally {
    closeSync(fd);
  }
}

/** Pin the interrupted branch and its last nonempty assistant text independently. */
export function interruptedCheckpoints(path: string, startLeaf?: string, offset?: number) {
  let sessionLeafId = startLeaf;
  let interruptedResultId: string | null = null;
  let answer: unknown[] | undefined;
  // Older running records have only a leaf. A fresh file can also flush
  // buffered setup entries before the prompt, including that starting leaf.
  let atStart = !startLeaf || !!offset;
  let prompted = false;
  let replied = false;
  const pending = new Map<string, string>();
  let continuation = false;
  for (const entry of appendedEntries(path, offset ?? 0)) {
    if (!entry || entry.type === "session" || typeof entry.id !== "string" || !entry.id) continue;
    if (!atStart) {
      atStart = entry.id === startLeaf;
      continue;
    }
    if (sessionLeafId && entry.parentId !== sessionLeafId) break;
    if (entry.type === "custom" && entry.customType === CONTINUATION_ENTRY) continuation = true;
    if (entry.type === "message" && entry.message?.role === "user") {
      if (prompted && !continuation) break;
      prompted = true;
      continuation = false;
    }
    sessionLeafId = entry.id;
    if (!prompted || entry.type !== "message") continue;
    const msg = entry.message;
    if (msg?.role === "toolResult") pending.delete(msg.toolCallId);
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    if (msg.stopReason !== "error" && msg.stopReason !== "aborted") {
      replied = true;
      pending.clear();
      for (const part of msg.content) if (part?.type === "toolCall") pending.set(part.id, part.name);
    }
    if (msg.content.some(block => block?.type === "text" && typeof block.text === "string" && block.text.trim())) {
      interruptedResultId = entry.id;
      answer = msg.content;
    }
  }
  return {
    sessionLeafId, interruptedResultId, result: answer && extractText(answer.filter(Boolean)).trim(),
    prompted, replied, pending: [...pending.values()],
  };
}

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

/** The first non-empty JSONL line must be a pi session header. */
function sessionHeader(head: string): { version?: number } | undefined {
  let start = 0;
  if (head.startsWith("\uFEFF")) start = 1;
  while (start < head.length) {
    const nl = head.indexOf("\n", start);
    const line = (nl === -1 ? head.slice(start) : head.slice(start, nl)).trim();
    if (line.length > 0) {
      const parsed = JSON.parse(line) as { type?: unknown; version?: number } | null;
      return parsed?.type === "session" ? parsed : undefined;
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return undefined;
}

/** Why the session file cannot be reopened, or undefined when it can. */
export function sessionFileProblem(path: string, leafId?: string): string | undefined {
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
    if (!sessionHeader(head)) {
      return `its session file cannot be read: Invalid session file (missing session header)`;
    }
    if (leafId) {
      // The checkpoint is normally near EOF. Older branches and large
      // final messages can put it before the tail, so fall back to a scan.
      const tail = Math.max(0, size - TAIL_READ_BYTES);
      const candidateId = tail > 0 && /^[a-zA-Z0-9_-]+$/.test(leafId) ? leafId : undefined;
      for (const offset of tail ? [tail, 0] : [0]) {
        for (const entry of appendedEntries(path, offset, candidateId)) {
          if (entry && entry.type !== "session" && entry.id === leafId) return undefined;
        }
      }
      return "its saved checkpoint is missing";
    }
  } catch (err) {
    return `its session file cannot be read: ${err instanceof Error ? err.message : String(err)}`;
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
function tryReadSavedResultFromTail(path: string, size: number, leafId: string | undefined, hasRunMetadata: boolean): SavedResult | string | undefined {
  const fd = openSync(path, "r");
  try {
    const headBuf = Buffer.allocUnsafe(Math.min(size, HEADER_READ_BYTES));
    const headBytes = readSync(fd, headBuf, 0, headBuf.length, 0);
    try {
      const header = sessionHeader(headBuf.subarray(0, headBytes).toString("utf-8"));
      if (!header) return `its session file is not a pi session (${path})`;
      if (header.version !== CURRENT_SESSION_VERSION) return undefined;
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
      if (type === "branch_summary" || type === "compaction" || type === "context_edit") return undefined;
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
      // A released record can already supply both fields. The thinking
      // level is often recorded only at the very start of a long session.
      if ((foundText || pastLastPrompt) && (hasRunMetadata || (result.model && result.thinking))) {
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
export function readSavedResult(path: string, leafId?: string, hasRunMetadata = false): SavedResult | string {
  if (!existsSync(path)) return `its session file is gone (${path})`;
  try {
    const size = statSync(path).size;
    if (size > TAIL_READ_BYTES) {
      const fast = tryReadSavedResultFromTail(path, size, leafId, hasRunMetadata);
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
