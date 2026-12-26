// Node's readdirSync returns entries sorted; Bun's returns raw directory order
// (hash order on APFS). Which file wins a declared-name clash, and the order
// agents are listed in, must not depend on the runtime, so the directory read
// here hands entries back in reverse to stand in for an unsorted one.

import type * as FS from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadCustomAgents } from "../src/custom-agents.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FS>();
  return {
    ...actual,
    readdirSync: vi.fn((...args: Parameters<typeof actual.readdirSync>) =>
      (actual.readdirSync(...args) as string[]).slice().reverse()),
  };
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-agent-order-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "global"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("loads agent files in filename order whatever order the directory lists them in", () => {
  const dir = join(root, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a-first.md"), "---\nname: shared\ndescription: first\n---\nFirst.");
  writeFileSync(join(dir, "b-second.md"), "---\nname: shared\ndescription: second\n---\nSecond.");
  writeFileSync(join(dir, "c.md"), "---\ndescription: c\n---\nC.");
  writeFileSync(join(dir, "d.md"), "---\ndescription: d\n---\nD.");

  const agents = loadCustomAgents(root);

  expect(agents.get("shared")!.description).toBe("second");
  expect([...agents.keys()]).toEqual(["shared", "c", "d"]);
});
