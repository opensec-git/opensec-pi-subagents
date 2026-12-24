import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Pi from "@earendil-works/pi-coding-agent";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { sessionFileProblem } from "../../src/session-file.js";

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
