/** What a session's file says was lost when its process ended (session-recovery.ts), and which results are still owed. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { crashedAgentsFromEntries, pendingResultsFromEntries } from "../src/index.js";
import { autoResumesFromEntries, cutOffPrompt, formatRecoveryNotice, openLaunchesFromEntries, readRunTail, runResumeFilter } from "../src/session-recovery.js";

const OWNER = "/p.jsonl";
const custom = (customType: string, data: Record<string, unknown>) => ({ type: "custom", customType, data });
const launch = (id: string, extra: Record<string, unknown> = {}) =>
  custom("subagents:launch", { id, kind: "spawn", type: "Explore", description: id, prompt: `do ${id}`, owner: OWNER, ...extra });
const record = (id: string, extra: Record<string, unknown> = {}) => custom("subagents:record", { id, type: "Explore", description: id, status: "completed", ...extra });
const running = (id: string) => custom("subagents:running", { id, type: "Explore", description: id, owner: OWNER, startedAt: 5, resume: { id, sessionFile: "/missing.jsonl" } });

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "recovery-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("openLaunchesFromEntries", () => {
  const open = (...entries: unknown[]) => [...openLaunchesFromEntries(entries, OWNER, () => false).keys()];

  it("keeps launches whose run has not ended, or was ended by the session's end", () => {
    expect(open(launch("queued"), launch("ran"), running("ran"), launch("cut"), record("cut", { status: "stopped", stopCause: "session-end" })))
      .toEqual(["queued", "ran", "cut"]);
  });

  it("drops finished, failed, stopped, cancelled and already named ones, and another session's", () => {
    expect(open(
      launch("done"), record("done"),
      launch("failed"), record("failed", { status: "error" }),
      launch("user"), record("user", { status: "stopped" }),
      launch("stopping"), custom("subagents:stop-requested", { id: "stopping" }),
      launch("cancelled"), custom("subagents:launch", { id: "cancelled", cancelled: true }),
      launch("named"), custom("subagents:interrupted-notice", { ids: ["named"] }),
      launch("fork", { owner: "/other.jsonl" }),
    )).toEqual([]);
  });

  it("not one a live Pi process holds; a finished agent asked to go on is open again", () => {
    expect([...openLaunchesFromEntries([launch("a", { writer: 1 })], OWNER, () => true).keys()]).toEqual([]);
    expect(open(launch("a"), record("a"), launch("a", { kind: "resume" }))).toEqual(["a"]);
  });
});

describe("readRunTail", () => {
  const file = (name: string, ...messages: unknown[]) => {
    const path = join(dir, name);
    writeFileSync(path, [{ type: "session", id: "s" }, ...messages.map((message) => ({ type: "message", message }))].map((l) => JSON.stringify(l)).join("\n"));
    return path;
  };
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const calls = (...ids: string[]) => ({ role: "assistant", stopReason: "toolUse", content: ids.map((id) => ({ type: "toolCall", id, name: "bash", arguments: { command: `run ${id}` } })) });
  const result = (id: string, text: string, isError = false) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text }], isError });

  it("names the calls that returned nothing and the ones that were stopped", () => {
    const tail = readRunTail(file("a", user("go"), calls("0"), result("0", "ok"), calls("1", "2", "3"), result("1", "fine"), result("2", "HALF\n\nCommand aborted", true)))!;
    expect(tail).toMatchObject({ replies: 2, prompts: ["go"] });
    expect(tail.cutCalls).toEqual([
      { name: "bash", args: '{"command":"run 2"}', returned: true },
      { name: "bash", args: '{"command":"run 3"}', returned: false },
    ]);
    const prompt = cutOffPrompt(tail);
    expect(prompt).toContain('- bash {"command":"run 3"}: returned nothing');
    expect(prompt).toContain("write down what you have already established");
    expect(prompt.indexOf("write down")).toBeLessThan(prompt.indexOf("continue your task"));
  });

  it("a broken-off reply is no new reply and does not hide the cut call; half a line is skipped", () => {
    const path = file("b", user("go"), calls("1"), result("1", "Command aborted", true), { role: "assistant", stopReason: "aborted", content: [] });
    writeFileSync(path, '\n{"type":"message","message":{"role":"assi', { flag: "a" });
    expect(readRunTail(path)).toMatchObject({ replies: 1, cutCalls: [{ returned: true }] });
  });

  it("nothing to go on from: no file, or no prompt in it", () => {
    expect(readRunTail(undefined)).toBeUndefined();
    expect(readRunTail(join(dir, "none"))).toBeUndefined();
    expect(readRunTail(file("c"))).toBeUndefined();
  });
});

it("attempts count from the agent's last new reply", () => {
  const tried = (replies: number) => custom("subagents:auto-resume", { id: "a", replies });
  expect(autoResumesFromEntries([tried(3), tried(3), tried(7)], "a", 3)).toBe(2);
  expect(autoResumesFromEntries([tried(3), tried(3), tried(7)], "a", 9)).toBe(0);
});

it("an agent someone had stopped when the process died is recorded as stopped by them, and still owed", () => {
  const [crashed] = crashedAgentsFromEntries([running("a"), custom("subagents:stop-requested", { id: "a" })], OWNER);
  expect(crashed).toMatchObject({ id: "a", status: "stopped", pending: true });
  expect(crashed.stopCause).toBeUndefined();
  expect((crashed.resume as { stopCause?: unknown }).stopCause).toBeUndefined();
  expect(pendingResultsFromEntries([{ type: "custom", customType: "subagents:record", data: crashed }], OWNER)).toMatchObject([{ id: "a", status: "stopped" }]);
  const [byParent] = crashedAgentsFromEntries([running("a"), custom("subagents:stop-requested", { id: "a", stopCause: "parent" })], OWNER);
  expect(byParent).toMatchObject({ stopCause: "parent", resume: { stopCause: "parent" } });
});

describe("runResumeFilter", () => {
  const agents = [{ id: "a", type: "t", description: "d", sessionFile: "/a.jsonl" }, { id: "b", type: "t", description: "d" }];

  it("leaves out what the command prints, and only agents it was asked about", async () => {
    const out = await runResumeFilter("cat > got.json; echo 'a merged already'; echo; echo 'zz nope'", agents, dir);
    expect([...out]).toEqual([["a", "merged already"]]);
  });

  it("leaves nothing out when it fails, hangs, or is not set", async () => {
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect((await runResumeFilter("echo a; exit 3", agents, dir)).size).toBe(0);
    expect((await runResumeFilter("echo a; exec sleep 5", agents, dir, 100)).size).toBe(0);
    expect(err).toHaveBeenCalledTimes(2);
    err.mockRestore();
    expect((await runResumeFilter(undefined, agents, dir)).size).toBe(0);
  });
});

it("the notice names every agent under what was done about it", () => {
  const a = (id: string, reason?: string) => ({ id, type: "Explore", description: `task ${id}`, reason });
  const text = formatRecoveryNotice({ resumed: [a("r1"), a("r2")], launched: [a("l1")], closed: [a("c1", "merged")], left: [a("x1", "no session")] });
  expect(text).toMatch(/ALREADY RESUMED[\s\S]*- r1 \(Explore\): task r1\n- r2[\s\S]*ALREADY STARTED[\s\S]*- l1[\s\S]*Nothing to do:\n- c1 .*\[merged\][\s\S]*NOT running[\s\S]*- x1 .*\[no session\]/);
  expect(formatRecoveryNotice({ resumed: [a("r1")], launched: [], closed: [], left: [] })).not.toMatch(/NOT running|closed|never started/);
});
