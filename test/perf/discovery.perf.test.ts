import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { processState } from "../../src/process-identity.js";
import { preloadSkills } from "../../src/skill-loader.js";

vi.mock("node:fs", { spy: true });
vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.runIf(process.platform === "darwin")("only skips ps for a confirmed missing writer", () => {
  const pid = process.pid;
  const probe = vi.spyOn(process, "kill");
  probe.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "ESRCH" }); });
  expect(processState(pid)).toBeUndefined();
  expect(probe).toHaveBeenCalledWith(pid, 0);
  expect(spawnSync).not.toHaveBeenCalled();
  probe.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "EPERM" }); });
  expect(processState(pid)?.zombie).toBe(false);
  expect(spawnSync).toHaveBeenCalledTimes(1);
});

it("validates a grouped skill index once per preload and refreshes it on the next call", () => {
  const cwd = mkdtempSync(join(tmpdir(), "preload-"));
  const group = join(cwd, ".pi", "skills", "group");
  const add = (name: string) => {
    mkdirSync(join(group, name), { recursive: true });
    writeFileSync(join(group, name, "SKILL.md"), name);
  };
  add("first");
  add("second");
  preloadSkills(["first"], cwd);
  vi.mocked(statSync).mockClear();
  expect(preloadSkills(["first", "second"], cwd).map(s => s.content)).toEqual(["first", "second"]);
  expect(vi.mocked(statSync).mock.calls.filter(([path]) => path === group)).toHaveLength(1);
  add("third");
  expect(preloadSkills(["third"], cwd)[0].content).toBe("third");
});
