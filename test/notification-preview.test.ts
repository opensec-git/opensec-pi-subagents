/** Parent messages carry complete answers, within a size limit per message, even when the UI shows a preview. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { RECORD_ENTRY_TYPE } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { MESSAGE_RESULT_CHARS } from "../src/completion-outbox.js";
import subagentsExtension, { pendingResultsFromEntries } from "../src/index.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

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

  it("delivers a persisted answer past 20,000 characters after reopening the session", async () => {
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
    expect(sentContents(b)[0]).toContain(`<result>${result}</result>`);
  });
});

describe("the size limit of one message", () => {
  const shown = (content: string) => [...content.matchAll(/<result>([\s\S]*?)<\/result>/g)].map(m => m[1]);
  const x = (n: number) => "x".repeat(n);

  it.each(["async", "group"])("cuts only the long answers of a %s batch, and get_subagent_result returns the rest", async defaultJoinMode => {
    vi.useFakeTimers();
    const answers: Record<string, string> = { short: "all of it", long: x(MESSAGE_RESULT_CHARS), longer: x(MESSAGE_RESULT_CHARS * 2) };
    vi.mocked(runAgent).mockImplementation(async (_c, _t, prompt) => ({
      responseText: answers[prompt], session: { dispose: vi.fn(), messages: [] } as any, aborted: false, steered: false,
    }));
    const b = await boot({ defaultJoinMode });
    const started = await Promise.all(Object.keys(answers).map(name => spawn(b, b.parentCtx, name)));
    await vi.advanceTimersByTimeAsync(1_000);
    turnEnd(b);

    const contents = sentContents(b);
    expect(contents).toHaveLength(1);
    const [short, long, longer] = shown(contents[0]);
    expect(short).toBe("all of it");
    const share = Math.floor((MESSAGE_RESULT_CHARS - short.length) / 2);
    for (const [text, name] of [[long, "long"], [longer, "longer"]]) {
      expect(text).toBe(`${x(share)}\n...(${share} of ${answers[name].length} characters shown; get_subagent_result returns the full answer)`);
    }
    const read = await b.tools.get("get_subagent_result").execute("read", { agent_id: started[2].details.agentId }, undefined, undefined, b.parentCtx);
    expect(read.content[0].text).toContain(answers.longer);
  });

  it("applies to answers recovered after a restart", async () => {
    const branch = ["a", "b"].map(id => ({ type: "custom", customType: RECORD_ENTRY_TYPE, data: { id, pending: true, result: x(MESSAGE_RESULT_CHARS) } }));
    const b = await boot({}, branch);
    turnEnd(b);
    const results = shown(sentContents(b)[0]);
    expect(results).toHaveLength(2);
    for (const text of results) expect(text).toMatch(new RegExp(`^x{${MESSAGE_RESULT_CHARS / 2}}\\n\\.\\.\\.\\(`));
  });
});
