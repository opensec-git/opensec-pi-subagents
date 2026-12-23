/** Automatic delivery shares a budget. Explicit reads keep the whole answer. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { RECORD_ENTRY_TYPE } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { notificationAnswers } from "../src/completion-outbox.js";
import subagentsExtension, { pendingResultsFromEntries, previewResult } from "../src/index.js";
import { formatChildCompletions } from "../src/nested-tools.js";
import type { AgentRecord } from "../src/types.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
const answer = (name: string) => `${name}\n${"étape\n".repeat(12)}${name === "one" ? "" : "x".repeat(600)}\n<done> & ${name}`;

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

async function boot(settings: Record<string, unknown> = {}, branch: unknown[] = []) {
  hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, ...settings } });
  booted = makePi();
  subagentsExtension(booted.pi);
  const parent = { running: true };
  const signal = new AbortController().signal;
  const parentCtx = ctx({ sessionManager: { getSessionId: () => "s1", getBranch: () => branch, getEntries: () => branch } });
  Object.defineProperty(parentCtx, "signal", { get: () => (parent.running ? signal : undefined) });
  await booted.lifecycle.get("session_start")({ type: "session_start" }, parentCtx);
  return { ...booted, parentCtx };
}

function mockAnswers() {
  vi.mocked(runAgent).mockImplementation(async (_c, _t, prompt) => ({
    responseText: answer(prompt), session: { dispose: vi.fn(), messages: [] } as any, aborted: false, steered: false,
  }));
}

function expectAnswer(content: string, name: string) {
  const result = answer(name);
  expect(content).toContain(`<result>${result.replace("<done> &", "&lt;done&gt; &amp;")}</result>`);
  expect(content).toContain(`<result_bytes>${Buffer.byteLength(result)}</result_bytes>`);
}

const spawn = (b: BootedPi, parentCtx: any, prompt: string) =>
  b.tools.get("Agent").execute(
    `call-${prompt}`,
    { prompt, description: prompt, subagent_type: "general-purpose", run_in_background: true },
    undefined, undefined, parentCtx,
  );

const turnEnd = (b: BootedPi) =>
  b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } });

const sentContents = (b: BootedPi): string[] => b.pi.sendMessage.mock.calls.map((c: any[]) => c[0].content);

describe("complete answers in notifications", () => {
  it("sends the full escaped answer and keeps the UI preview small", async () => {
    vi.useFakeTimers();
    mockAnswers();
    const b = await boot({ outputTranscript: true });
    await spawn(b, b.parentCtx, "alpha");
    await vi.advanceTimersByTimeAsync(1_000);
    turnEnd(b);

    const [content] = sentContents(b);
    expectAnswer(content, "alpha");
    expect(content).toContain("<output-file>");
    expect(content).not.toContain("Full transcript available at:");
    expect(b.pi.sendMessage.mock.calls[0][0].details.resultPreview).toBe(answer("alpha").slice(0, 500) + "…");
  });

  it("cuts the answer at notificationResultMaxChars and says where the rest is", async () => {
    vi.useFakeTimers();
    mockAnswers();
    const b = await boot({ notificationResultMaxChars: 40 });
    await spawn(b, b.parentCtx, "alpha");
    await vi.advanceTimersByTimeAsync(1_000);
    turnEnd(b);

    const total = Buffer.byteLength(answer("alpha"));
    const left = Buffer.byteLength(answer("alpha").slice(40));
    const [content] = sentContents(b);
    expect(content).toContain(`...(truncated: ${left} of ${total} bytes not shown; use get_subagent_result for the full output)</result>`);
    expect(content).toContain(`<result_bytes>${total}</result_bytes>`);
    const read = await b.tools.get("get_subagent_result").execute("r", { agent_id: /<task-id>(\S+)<\/task-id>/.exec(content)![1] }, undefined, undefined, b.parentCtx);
    expect(read.content[0].text).toContain(answer("alpha"));
  });

  it("previewResult keeps an answer that fits, and counts bytes", () => {
    expect(previewResult("abc", 3)).toBe("abc");
    expect(previewResult("abc", 0)).toBe("abc");
    expect(previewResult("éé", 1)).toContain("2 of 4 bytes");
  });

  it("sends the full answer of each group member without asking for another fetch", async () => {
    vi.useFakeTimers();
    mockAnswers();
    const b = await boot({ defaultJoinMode: "group" });
    await Promise.all([spawn(b, b.parentCtx, "one"), spawn(b, b.parentCtx, "two")]);
    await vi.advanceTimersByTimeAsync(1_000);
    turnEnd(b);

    const [content] = sentContents(b);
    expect(content).toMatch(/^Background agent group completed: 2 agent\(s\) finished/);
    for (const name of ["one", "two"]) expectAnswer(content, name);
    expect(content).not.toContain("get_subagent_result");
  });

  it("preserves the exact boundary and avoids cutting XML escapes and surrogate pairs", () => {
    const id = "river1";
    const exact = "x".repeat(20_000);
    expect(notificationAnswers([{ id, text: exact }])).toEqual([exact]);
    const [over] = notificationAnswers([{ id, text: exact + "!" }]);
    expect(over.length).toBeLessThanOrEqual(20_000);
    expect(over).toContain("get_subagent_result");
    for (let i = 0; i < 5; i++) {
      const [preview] = notificationAnswers([{ id, text: "x".repeat(i) + "&amp;".repeat(5_000) + "測𝄞".repeat(5_000) + "!".repeat(i) }]);
      expect(preview).not.toMatch(/&(?:a|am|amp)?\n|\n[\uDC00-\uDFFF]/);
      expect(preview.length).toBeLessThanOrEqual(20_000);
    }
  });

  it.each(["async", "group"])("shares space across %s notices after escaping, preserving the full read", async mode => {
    vi.useFakeTimers();
    const big = "first" + "<&>".repeat(6_000) + "last";
    vi.mocked(runAgent).mockImplementation(async (_c, _t, prompt) => ({
      responseText: prompt === "small" ? "intact" : big, session: { dispose: vi.fn(), messages: [] } as never, aborted: false, steered: false,
    }));
    const b = await boot({ defaultJoinMode: mode });
    await Promise.all(["big", "small", "another"].map(p => spawn(b, b.parentCtx, p)));
    await vi.advanceTimersByTimeAsync(1000);
    turnEnd(b);
    const [content] = sentContents(b);
    const results = [...content.matchAll(/<result>([\s\S]*?)<\/result>/g)].map(m => m[1]);
    expect(results).toHaveLength(3);
    expect(results).toContain("intact");
    expect(results.join("").length).toBeLessThanOrEqual(20_000);
    expect(content.match(/<result>first&lt;&amp;&gt;/g)).toHaveLength(2);
    expect(content.match(/last<\/result>/g)).toHaveLength(2);
    const ids = [...content.matchAll(/get_subagent_result\(\{"agent_id":"([^"]+)"\}\)/g)].map(m => m[1]);
    expect(new Set(ids).size).toBe(2);
    for (const agent_id of ids) {
      const result = await b.tools.get("get_subagent_result").execute("read", { agent_id }, undefined, undefined, b.parentCtx);
      expect(textOf(result).endsWith(big)).toBe(true);
    }
  });

  it.each([[10, 2_000], [20, 1_000], [30, 1_000], [50, 1_000], [100, 500]])(
    "shares the automatic preview budget across %i long answers",
    (count, share) => {
      const answers = Array.from({ length: count }, (_, i) => ({ id: `job${i}`, text: "start" + "x".repeat(5_000) + "end" }));
      const previews = notificationAnswers(answers);
      expect(previews).toHaveLength(count);
      for (const [i, preview] of previews.entries()) {
        expect(preview).toHaveLength(share);
        expect(preview.startsWith("start")).toBe(true);
        expect(preview.endsWith("end")).toBe(true);
        expect(preview).toContain(`get_subagent_result({"agent_id":"job${i}"})`);
      }
    },
  );

  it("grows only for the space reports need and keeps short answers whole", () => {
    const small = Array.from({ length: 80 }, (_, i) => ({ id: `small${i}`, text: "ok" }));
    const large = Array.from({ length: 20 }, (_, i) => ({ id: `big${i}`, text: "x".repeat(50_000) }));
    const previews = notificationAnswers([...large, ...small]);
    expect(previews.slice(20)).toEqual(small.map(a => a.text));
    expect(previews.slice(0, 20).every(p => p.length === 1_000)).toBe(true);
    expect(notificationAnswers([large[0], ...small]).join("")).toHaveLength(20_000);
  });

  it("keeps retrieval hints within the ceiling even for 1,024 completions", () => {
    const answers = Array.from({ length: 1024 }, (_, i) => ({ id: `job${i}`, text: "x".repeat(100) }));
    answers[0].id = "long-agent-name-1";
    const previews = notificationAnswers(answers);
    expect(previews.join("").length).toBeLessThanOrEqual(50_000);
    expect(previews[0]).toContain("get_subagent_result");
    expect(previews[1]).toContain('get_subagent_result({"agent_id":"job1"})');
  });

  it("keeps all 50 nested IDs and conclusions while bounding the combined answer text", () => {
    const records = Array.from({ length: 50 }, (_, i) => ({
      id: "child-" + i, description: "job", status: "completed", result: "x".repeat(2000) + "FINISH",
    } as AgentRecord));
    const notice = formatChildCompletions(records);
    expect(notice.length).toBeGreaterThan(50_000);
    expect(notice.length).toBeLessThan(52_000);
    expect(notice.match(/FINISH/g)).toHaveLength(50);
    for (const r of records) expect(notice).toContain(`get_subagent_result({"agent_id":"${r.id}"})`);
  });

  it("does not retrieve a superseded, foreign or nested report by ID", async () => {
    const record = (id: string, extra: object) => ({
      type: "custom", customType: RECORD_ENTRY_TYPE, data: { id, result: "PRIVATE", ...extra },
    });
    const b = await boot({}, [
      record("foreign", { owner: "elsewhere" }), record("nested", { parentAgentId: "other" }),
      record("old", {}), { type: "custom", customType: "subagents:running", data: { id: "old" } },
    ]);
    for (const agent_id of ["foreign", "nested", "old"]) {
      const read = await b.tools.get("get_subagent_result").execute("read", { agent_id }, undefined, undefined, b.parentCtx);
      expect(textOf(read)).toContain("Agent not found");
    }
  });

  it("retries a shortened persisted answer without losing the retrievable original", async () => {
    vi.useFakeTimers();
    const result = "x".repeat(25_000) + "\nfinal finding";
    const entry = { type: "custom", customType: RECORD_ENTRY_TYPE, data: { id: "saved", pending: true, result } };
    const b = await boot({}, [entry]);
    const receipts = () => b.pi.appendEntry.mock.calls.filter(([key]) => key === "subagents:delivered");
    expect(receipts()).toHaveLength(0);
    b.pi.sendMessage.mockImplementationOnce(() => { throw new Error("busy"); });
    turnEnd(b);
    expect(receipts()).toHaveLength(0);
    turnEnd(b);
    expect(receipts()).toHaveLength(0);
    const notice = { type: "custom_message", ...b.pi.sendMessage.mock.calls[1][0] };
    expect(pendingResultsFromEntries([entry])).toHaveLength(1);
    expect(pendingResultsFromEntries([entry, notice])).toEqual([]);
    turnEnd(b);
    expect(sentContents(b)).toHaveLength(2);
    expect(sentContents(b)[1]).toEqual(sentContents(b)[0]);
    expect(sentContents(b)[0]).toContain('get_subagent_result({"agent_id":"saved"})');
    expect(sentContents(b)[0]).toContain("final finding</result>");
    expect(sentContents(b)[0]).toContain(`<result_bytes>${Buffer.byteLength(result)}</result_bytes>`);
    const read = await b.tools.get("get_subagent_result").execute("read", { agent_id: "saved" }, undefined, undefined, b.parentCtx);
    expect(textOf(read).endsWith(result)).toBe(true);
  });
});
