import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Pi from "@earendil-works/pi-coding-agent";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { readSavedResult, sessionFileProblem } from "../../src/session-file.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const pi = await importOriginal<typeof Pi>();
  return { ...pi, parseSessionEntries: vi.fn(pi.parseSessionEntries) };
});

const dir = mkdtempSync(join(tmpdir(), "checkpoint-"));
const path = join(dir, "session.jsonl");
const header = '{"type":"session","id":"header"}\n';
const padding = JSON.stringify({ type: "message", id: "padding", text: "x".repeat(65536) });

afterEach(() => {
  vi.clearAllMocks();
  rmSync(path, { force: true });
});

it("skips unrelated lines when checking a large session but still verifies the exact entry ID", () => {
  writeFileSync(path, header + padding + '\n{"type":"message","id":"other","text":"target"}\n');
  expect(sessionFileProblem(path, "target")).toBe("its saved checkpoint is missing");
  const parsed = vi.mocked(parseSessionEntries).mock.calls.map(([text]) => text).join("");
  expect(parsed).toContain('"id":"other"');
  expect(parsed).not.toContain('"id":"padding"');
});

it("finds escaped IDs before the tail and preserves the final unterminated entry", () => {
  writeFileSync(path, header + '{"type":"message","id":"a\\u0062c"}\n' + padding + '\n{"type":"message","id":"last"}');
  expect(sessionFileProblem(path, "abc")).toBeUndefined();
  expect(sessionFileProblem(path, "last")).toBeUndefined();
});

it("keeps the ordinary parser for small sessions and IDs with JSON escapes", () => {
  const entry = '{"type":"message","id":"a\\/b"}\n';
  writeFileSync(path, header + entry);
  expect(sessionFileProblem(path, "missing")).toBe("its saved checkpoint is missing");
  expect(parseSessionEntries).toHaveBeenCalledWith(header + entry);
  writeFileSync(path, header + entry + padding + "\n");
  expect(sessionFileProblem(path, "a/b")).toBeUndefined();
});

const longSession = [
  { type: "session", version: 3, id: "s" },
  { type: "thinking_level_change", id: "t", parentId: null, thinkingLevel: "high" },
  { type: "message", id: "u", parentId: "t", message: { role: "user", content: "x".repeat(70000) } },
  { type: "message", id: "a", parentId: "u", message: {
    role: "assistant", provider: "p", model: "m", content: [{ type: "text", text: "answer" }],
  } },
].map(entry => JSON.stringify(entry)).join("\n") + "\n";

it("reads a released answer from the tail when the record already supplies model and thinking", () => {
  writeFileSync(path, longSession);
  expect(readSavedResult(path, "a", true)).toMatchObject({ text: "answer" });
  expect(parseSessionEntries).not.toHaveBeenCalled();
  expect(readSavedResult(path, "a")).toMatchObject({ text: "answer", model: "p/m", thinking: "high" });
});

it("still projects edits and respects earlier and missing leaves with known metadata", () => {
  const edit = { type: "context_edit", id: "edit", parentId: "a", targetId: "a", replacement: { content: "edited" } };
  writeFileSync(path, longSession + JSON.stringify(edit) + "\n");
  expect(readSavedResult(path, "edit", true)).toMatchObject({ text: "edited" });
  expect(readSavedResult(path, "a", true)).toMatchObject({ text: "answer" });
  expect(readSavedResult(path, "absent", true)).toContain("missing");
});

it("does not borrow an earlier answer or truncate a reply that exceeds the tail", () => {
  const prompt = { type: "message", id: "next", parentId: "a", message: { role: "user", content: "go on" } };
  const next = longSession + JSON.stringify(prompt) + "\n";
  writeFileSync(path, next);
  expect(readSavedResult(path, "next", true)).toMatchObject({ text: "" });
  const text = "π".repeat(70000);
  const reply = { type: "message", id: "end", parentId: "next", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason: "error", errorMessage: "interrupted",
  } };
  writeFileSync(path, next + JSON.stringify(reply) + "\n");
  expect(readSavedResult(path, "end", true)).toMatchObject({ text, error: "interrupted" });
});
