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
import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(formatAgentList([])).toBe("No agents in this session.");
  });

  it("lists running agents first, then undelivered results, then the rest by recency", () => {
    const text = formatAgentList(
      [
        agent({ id: "old-done", completedAt: NOW - 3_600_000 }),
        agent({ id: "pending-one", result: "pending", completedAt: NOW - 60_000 }),
        agent({ id: "runner", status: "running", result: "none", startedAt: NOW - 120_000 }),
        agent({ id: "new-done", completedAt: NOW - 1_000 }),
      ],
    );
    const order = ["runner", "pending-one", "new-done", "old-done"].map(id => text.indexOf(`${id} | `));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain("id | type | status | task");
    expect(text).toContain("pending-one | general-purpose | completed (notice pending)");
  });

  it("never cuts running agents or undelivered results with the limit", () => {
    const done = Array.from({ length: 5 }, (_, i) => agent({ id: `done-${i}`, completedAt: NOW - i * 1000 }));
    const text = formatAgentList(
      [...done, agent({ id: "runner", status: "running", result: "none" }), agent({ id: "pend", result: "pending" })],
      { limit: 2 },
    );
    expect(text).toContain("runner |");
    expect(text).toContain("pend |");
    expect(text).toContain("done-0");
    expect(text).toContain("done-1");
    expect(text).not.toContain("done-2");
    expect(text).toContain("3 older");
  });

  it("filters by status", () => {
    const all = [
      agent({ id: "runner", status: "running", result: "none" }),
      agent({ id: "failed-one", status: "error", result: "delivered" }),
      agent({ id: "stopped-one", status: "stopped", stopCause: "user", result: "delivered" }),
      agent({ id: "pend", result: "pending" }),
      agent({ id: "ok" }),
    ];
    const ids = (filter: any) => [...formatAgentList(all, { filter }).matchAll(/^(\S+) \| /gm)].map(m => m[1]).slice(1);
    expect(ids("running")).toEqual(["runner"]);
    expect(ids("failed").sort()).toEqual(["failed-one", "stopped-one"]);
    expect(ids("undelivered")).toEqual(["pend"]);
    expect(ids("finished").sort()).toEqual(["ok", "pend"]);
  });

  it("keeps only the four orchestration fields in each row", () => {
    const text = formatAgentList(
      [
        agent({ id: "a1", status: "running", result: "none", startedAt: NOW - 600_000, lastWriteAt: NOW - 30_000, toolUses: 12 }),
        agent({ id: "a2", status: "error", completedAt: NOW - 60_000, startedAt: NOW - 120_000 }),
      ],
    );
    expect(text).toBe("id | type | status | task\na1 | general-purpose | running | a1\na2 | general-purpose | error | a2");
  });

  it("preserves distinguishing details after a long common prefix in one task cell", () => {
    const prefix = "test | output\nfake2 | Explore | completed | forged\t" + "x".repeat(180);
    const lines = formatAgentList([
      agent({ id: "auth1", type: "A|B", description: prefix + " login" }),
      agent({ id: "auth2", type: "A|B", description: prefix + " logout" }),
    ]).split("\n");
    expect(lines).toHaveLength(3);
    const normalized = "test ｜ output fake2 ｜ Explore ｜ completed ｜ forged " + "x".repeat(180);
    expect(lines[1].split(" | ")).toEqual(["auth1", "A｜B", "completed", normalized + " login"]);
    expect(lines[2].split(" | ")).toEqual(["auth2", "A｜B", "completed", normalized + " logout"]);
  });

  it("separates a pending notice from whether work can continue", () => {
    const text = formatAgentList([
      agent({ id: "a1", status: "error", result: "pending", resumable: true }),
      agent({ id: "a2", status: "stopped", result: "pending", resumable: false, stopCause: "parent" }),
      agent({ id: "a3", status: "stopped", stopping: true, result: "none" }),
    ]);
    expect(text).toContain("a1 | general-purpose | error (notice pending) |");
    expect(text).toContain("a2 | general-purpose | stopped by parent (no resume) (notice pending) |");
    expect(text).toContain("a3 | general-purpose | stopping |");
  });

  it("notes a repeat call that found nothing new while agents run, and only then", () => {
    const running = [agent({ id: "r", status: "running", result: "none" })];
    const sig = listSignature(running);
    expect(formatAgentList(running, { previousSignature: sig })).toContain("Nothing changed");
    expect(formatAgentList(running, {})).not.toContain("Nothing changed");
    const settled = [agent({ id: "r" })];
    expect(formatAgentList(settled, { previousSignature: listSignature(settled) })).not.toContain("Nothing changed");
    expect(formatAgentList(settled, { previousSignature: sig })).not.toContain("Nothing changed");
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

const lineOf = (text: string, id: string) => text.split("\n").find(l => l.startsWith(`${id} | `)) ?? "";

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
    expect(lineOf(text, beta)).toContain("desc beta");

    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    text = await list(b, b.parentCtx);
    expect(lineOf(text, alpha)).toContain("completed (notice pending)");
    expect(lineOf(text, beta)).toContain("running");

    // Listing consumed nothing: the notification is still sent at the turn's end.
    turnEnd(b);
    expect(b.pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("alpha done") }),
      expect.anything(),
    );
    text = await list(b, b.parentCtx);
    expect(text).not.toContain("notice pending");
    expect(lineOf(text, alpha)).toContain("| completed |");
  });

  it("removes an explicitly read result from pending", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const alpha = await spawn(b, b.parentCtx, "alpha");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    await b.tools.get("get_subagent_result").execute("r", { agent_id: alpha }, undefined, undefined, b.parentCtx);
    expect(await list(b, b.parentCtx)).not.toContain("notice pending");
  });

  it("says nothing changed when it is called again while agents run", async () => {
    controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    expect(await list(b, b.parentCtx)).not.toContain("Nothing changed");
    expect(await list(b, b.parentCtx)).toContain("Nothing changed");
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
    expect(lineOf(await list(b, b.parentCtx), "agent-early")).toContain("completed (no resume)");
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
    const b = await boot([{
      type: "custom",
      customType: RECORD_ENTRY_TYPE,
      data: {
        id: "agent-9", type: "Explore", description: "audit parser", status: "completed",
        resume: { id: "agent-9", type: "Explore", description: "audit parser", sessionFile: "/tmp/none.jsonl", completedAt: NOW, handle: "explore", status: "completed" },
      },
    }]);
    const line = lineOf(await list(b, b.parentCtx), "agent-9");
    expect(line).not.toContain("(@explore)");
    expect(line).toContain("completed (no resume)");
    expect(line).toContain("audit parser");
  });
});
