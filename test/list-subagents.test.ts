/**
 * list-subagents.test.ts — the list_subagents tool.
 *
 * Unit: ordering, the limit (never cuts running agents or undelivered results),
 * filters, and the "nothing changed" note for a model that lists to wait.
 * Wiring, through the real extension: every top-level agent is listed with its
 * id; a finished background agent shows its notification pending, then
 * delivered, or read once get_subagent_result reads it; listing itself never
 * consumes a result or cancels a notification; a released record is listed
 * from the session's saved state; subagents do not inherit the tool; the Agent
 * tool's description names it.
 */
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { RECORD_ENTRY_TYPE } from "../src/agent-manager.js";
import { runAgent, SUBAGENT_TOOL_NAMES } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { formatAgentList, type ListedAgent, listSignature } from "../src/list-subagents.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
const NOW = Date.UTC(2026, 10, 24, 13, 0, 0);

function agent(over: Partial<ListedAgent> & Pick<ListedAgent, "id">): ListedAgent {
  return { type: "general-purpose", description: over.id, status: "completed", result: "delivered", ...over };
}

describe("formatAgentList", () => {
  it("says so when no agent was started", () => {
    expect(formatAgentList([], { now: NOW })).toBe("No agents have been started in this session.");
  });

  it("lists running agents first, then undelivered results, then the rest by recency", () => {
    const text = formatAgentList(
      [
        agent({ id: "old-done", completedAt: NOW - 3_600_000 }),
        agent({ id: "pending-one", result: "pending", completedAt: NOW - 60_000 }),
        agent({ id: "runner", status: "running", result: "none", startedAt: NOW - 120_000 }),
        agent({ id: "new-done", completedAt: NOW - 1_000 }),
      ],
      { now: NOW },
    );
    const order = ["runner", "pending-one", "new-done", "old-done"].map(id => text.indexOf(`- ${id}`));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain("4 agents in this session: 1 running or queued, 3 finished, 0 stopped or failed; 1 finished with a notification not yet delivered.");
  });

  it("never cuts running agents or undelivered results with the limit", () => {
    const done = Array.from({ length: 5 }, (_, i) => agent({ id: `done-${i}`, completedAt: NOW - i * 1000 }));
    const text = formatAgentList(
      [...done, agent({ id: "runner", status: "running", result: "none" }), agent({ id: "pend", result: "pending" })],
      { now: NOW, limit: 2 },
    );
    expect(text).toContain("- runner");
    expect(text).toContain("- pend");
    expect(text).toContain("- done-0");
    expect(text).toContain("- done-1");
    expect(text).not.toContain("- done-2");
    expect(text).toContain("(3 older agents not shown");
  });

  it("filters by status", () => {
    const all = [
      agent({ id: "runner", status: "running", result: "none" }),
      agent({ id: "failed-one", status: "error", result: "delivered" }),
      agent({ id: "stopped-one", status: "stopped", stopCause: "user", result: "delivered" }),
      agent({ id: "pend", result: "pending" }),
      agent({ id: "ok" }),
    ];
    const ids = (filter: any) => [...formatAgentList(all, { now: NOW, filter }).matchAll(/^- (\S+)/gm)].map(m => m[1]);
    expect(ids("running")).toEqual(["runner"]);
    expect(ids("failed").sort()).toEqual(["failed-one", "stopped-one"]);
    expect(ids("undelivered")).toEqual(["pend"]);
    expect(ids("finished").sort()).toEqual(["ok", "pend"]);
  });

  it("names the id, handle, status, times and the next step on each line", () => {
    const text = formatAgentList(
      [
        agent({ id: "a1", handle: "auth-audit", status: "running", result: "none", startedAt: NOW - 600_000, lastWriteAt: NOW - 30_000, toolUses: 12 }),
        agent({ id: "a2", status: "error", completedAt: NOW - 60_000, startedAt: NOW - 120_000 }),
      ],
      { now: NOW },
    );
    expect(text).toContain("- a1 (@auth-audit) · general-purpose · running");
    expect(text).toContain("started 2026-11-24T12:50Z (10m ago)");
    expect(text).toContain("last session write 30s ago");
    expect(text).toContain("12 tool uses");
    expect(text).toContain("next: steer_subagent to redirect it");
    expect(text).toMatch(/- a2 .* ended 2026-11-24T12:59Z \(1m ago\).*next: Agent\(\{ resume, prompt, description \}\) continues it with its context/);
  });

  it("notes a repeat call that found nothing new while agents run, and only then", () => {
    const running = [agent({ id: "r", status: "running", result: "none" })];
    const sig = listSignature(running);
    expect(formatAgentList(running, { now: NOW, previousSignature: sig })).toContain("No agent changed status or result since your last list_subagents call");
    expect(formatAgentList(running, { now: NOW })).not.toContain("No agent changed");
    const settled = [agent({ id: "r" })];
    expect(formatAgentList(settled, { now: NOW, previousSignature: listSignature(settled) })).not.toContain("No agent changed");
    expect(formatAgentList(settled, { now: NOW, previousSignature: sig })).not.toContain("No agent changed");
  });

  // The signature leaves out tool uses and session writes on purpose (a model
  // that lists to wait must not see progress), so the note may not claim that
  // nothing changed at all.
  it("does not claim nothing changed when only tool uses did", () => {
    const sig = listSignature([agent({ id: "r", status: "running", result: "none", toolUses: 1 })]);
    const text = formatAgentList([agent({ id: "r", status: "running", result: "none", toolUses: 7 })], { now: NOW, previousSignature: sig });
    expect(text).toContain("7 tool uses");
    expect(text).toContain("No agent changed status or result");
    expect(text).not.toContain("Nothing changed");
  });

  it("shows a spawn's name beside the type handle", () => {
    const text = formatAgentList([agent({ id: "a1", handle: "explore", alias: "auth-audit", status: "running", result: "none" })], { now: NOW });
    expect(text).toContain("- a1 (@auth-audit, @explore) · general-purpose · running");
  });

  it("spells every resume call it recommends with the required description", () => {
    const text = formatAgentList([agent({ id: "f", status: "error" }), agent({ id: "ok" })], { now: NOW });
    expect(text).toContain('Agent({ resume: "<id>", prompt, description })');
    expect(text).not.toMatch(/Agent\(\{ resume \}\)|resume: "<id>", prompt \}/);
    expect(lineOf(text, "f")).toContain("next: Agent({ resume, prompt, description }) continues it with its context");
    expect(lineOf(text, "ok")).toContain("next: Agent({ resume, prompt, description }) continues it");
  });

  it("offers no resume for an agent with nothing to resume", () => {
    const text = formatAgentList(
      [
        agent({ id: "no-session", status: "error", resumable: false }),
        agent({ id: "done-no-session", resumable: false }),
        agent({ id: "gone", status: "stopped", result: "released", released: true, resumable: false }),
      ],
      { now: NOW },
    );
    expect(lineOf(text, "no-session")).toContain("next: it has no session to resume");
    expect(lineOf(text, "done-no-session")).toContain("next: get_subagent_result rereads its result");
    expect(lineOf(text, "done-no-session")).not.toContain("resume");
    expect(lineOf(text, "gone")).toContain("its saved session is gone");
    expect(lineOf(text, "gone")).not.toContain("resume");
    expect(lineOf(text, "gone")).not.toContain("get_subagent_result reads it");
  });

  describe("agents beyond the limit", () => {
    const done = (n: number, status = "completed") =>
      Array.from({ length: n }, (_, i) => agent({ id: `${status}-${i}`, status, completedAt: NOW - i * 1000 }));
    const moreLine = (text: string) => text.split("\n").find(l => l.includes("not shown")) ?? "";

    it("suggests a larger limit below the maximum", () => {
      expect(moreLine(formatAgentList(done(40), { now: NOW }))).toBe("(10 older agents not shown: pass a larger limit.)");
    });

    it("says the maximum is reached at the cap, however large the limit asked for", () => {
      for (const limit of [500, 1000]) {
        expect(moreLine(formatAgentList(done(600), { now: NOW, limit }))).toBe("(100 older agents not shown: 500 is the most one call lists.)");
      }
    });

    it("points to a status filter only when one would narrow the hidden agents", () => {
      const mixed = [...done(300), ...done(300, "error")];
      expect(moreLine(formatAgentList(mixed, { now: NOW, limit: 500 }))).toBe(
        "(100 older agents not shown: 500 is the most one call lists; a status filter narrows them.)",
      );
      expect(moreLine(formatAgentList(mixed, { now: NOW, limit: 500, filter: "failed" }))).toBe("");
      expect(moreLine(formatAgentList(mixed, { now: NOW }))).toBe(
        "(570 older agents not shown: pass a larger limit, or a status filter.)",
      );
    });
  });
});

// ---- wiring through the real extension ----

let booted: BootedPi | undefined;
let hermetic: Hermetic | undefined;

afterEach(async () => {
  await booted?.lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  vi.mocked(runAgent).mockReset();
  vi.useRealTimers();
});

async function boot(branch: unknown[] = [], entries?: unknown[]) {
  hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
  booted = makePi();
  subagentsExtension(booted.pi);
  const parent = { running: true };
  const signal = new AbortController().signal;
  const parentCtx = ctx({
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch), getEntries: vi.fn(() => entries ?? branch) },
  });
  Object.defineProperty(parentCtx, "signal", { get: () => (parent.running ? signal : undefined) });
  await booted.lifecycle.get("session_start")({ type: "session_start" }, parentCtx);
  return { ...booted, parent, parentCtx };
}

function controllableRuns() {
  const finishers = new Map<string, () => void>();
  vi.mocked(runAgent).mockImplementation((_c: any, _t: any, prompt: any) =>
    new Promise<any>(resolve => {
      finishers.set(prompt, () => resolve({
        responseText: `${prompt} done`, session: { dispose: vi.fn(), messages: [] }, aborted: false, steered: false,
      }));
    }) as any,
  );
  return { settle: (prompt: string) => finishers.get(prompt)!() };
}

const spawn = async (b: BootedPi, parentCtx: any, prompt: string) =>
  /Agent ID: (\S+)/.exec(textOf(await b.tools.get("Agent").execute(
    `call-${prompt}`,
    { prompt, description: `desc ${prompt}`, subagent_type: "general-purpose", run_in_background: true },
    undefined, undefined, parentCtx,
  )))![1];

const list = async (b: BootedPi, parentCtx: any, params: Record<string, unknown> = {}) =>
  textOf(await b.tools.get("list_subagents").execute("l", params, undefined, undefined, parentCtx));

const turnEnd = (b: BootedPi) =>
  b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } });

const lineOf = (text: string, id: string) => text.split("\n").find(l => l.startsWith(`- ${id}`)) ?? "";

describe("list_subagents through the extension", () => {
  it("is registered, and subagents do not inherit it", async () => {
    const b = await boot();
    expect(b.tools.has("list_subagents")).toBe(true);
    expect(Object.values(SUBAGENT_TOOL_NAMES)).toContain("list_subagents");
  });

  it("is named in the Agent tool's description", async () => {
    const b = await boot();
    expect(b.tools.get("Agent").description).toContain("list_subagents");
  });

  it("lists running agents with their ids, and a finished one as pending, then delivered", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const alpha = await spawn(b, b.parentCtx, "alpha");
    const beta = await spawn(b, b.parentCtx, "beta");

    let text = await list(b, b.parentCtx);
    expect(lineOf(text, alpha)).toContain("running");
    expect(lineOf(text, beta)).toContain('"desc beta"');

    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    text = await list(b, b.parentCtx);
    expect(lineOf(text, alpha)).toContain("notification not yet delivered");
    expect(lineOf(text, beta)).toContain("running");

    // Listing consumed nothing: the notification is still sent at the turn's end.
    turnEnd(b);
    expect(b.pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("alpha done") }),
      expect.anything(),
    );
    text = await list(b, b.parentCtx);
    expect(lineOf(text, alpha)).toContain("notification delivered");
  });

  it("shows a result read with get_subagent_result as read", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const alpha = await spawn(b, b.parentCtx, "alpha");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    await b.tools.get("get_subagent_result").execute("r", { agent_id: alpha }, undefined, undefined, b.parentCtx);
    expect(lineOf(await list(b, b.parentCtx), alpha)).toContain("read with get_subagent_result");
  });

  it("says nothing changed when it is called again while agents run", async () => {
    controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    expect(await list(b, b.parentCtx)).not.toContain("No agent changed");
    expect(await list(b, b.parentCtx)).toContain("No agent changed");
  });

  it("restores agents from every entry when a damaged line cut the branch short", async () => {
    // A partial write dropped an entry: pi's branch walk stops at its missing parent, so the record of agent-early,
    // written before the damage, is not on the branch. It must still be restored.
    const early = {
      type: "custom", id: "e1", parentId: "root", customType: RECORD_ENTRY_TYPE,
      data: {
        id: "agent-early", type: "Explore", description: "before the damage", status: "completed",
        resume: { id: "agent-early", type: "Explore", description: "before the damage", sessionFile: "/tmp/none.jsonl", completedAt: NOW, status: "completed", handle: "explore" },
      },
    };
    const late = { type: "custom", id: "e3", parentId: "e2-lost", customType: "other", data: {} };
    const b = await boot([late], [{ type: "session", id: "root", parentId: null }, early, late]);
    expect(lineOf(await list(b, b.parentCtx), "agent-early")).toContain("released from memory");
  });

  it("keeps using the branch when it starts at the root (an intact session or a fork)", async () => {
    const other = {
      type: "custom", id: "x1", parentId: "root", customType: RECORD_ENTRY_TYPE,
      data: { id: "agent-other-branch", type: "Explore", description: "another branch", status: "completed",
        resume: { id: "agent-other-branch", type: "Explore", description: "another branch", sessionFile: "/tmp/none.jsonl", completedAt: NOW, status: "completed", handle: "explore" } },
    };
    const b = await boot([{ type: "session", id: "root", parentId: null }], [{ type: "session", id: "root", parentId: null }, other]);
    expect(await list(b, b.parentCtx)).not.toContain("agent-other-branch");
  });

  it("lists an agent whose record was released, from the session's saved state", async () => {
    const sessionFile = join(tmpdir(), `list-released-${process.pid}.jsonl`);
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date(0).toISOString(), cwd: "/" })}\n`);
    onTestFinished(() => rmSync(sessionFile, { force: true }));
    const b = await boot([{
      type: "custom",
      customType: RECORD_ENTRY_TYPE,
      data: {
        id: "agent-9", type: "Explore", description: "audit parser", status: "completed",
        resume: { id: "agent-9", type: "Explore", description: "audit parser", sessionFile, completedAt: NOW, handle: "explore", status: "completed" },
      },
    }]);
    const line = lineOf(await list(b, b.parentCtx), "agent-9");
    expect(line).toContain("(@explore)");
    expect(line).toContain("released from memory");
    expect(line).toContain("get_subagent_result reads it");
  });
});
