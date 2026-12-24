/**
 * A run whose final reply arrives empty, or cut at the output limit, goes on in the same session (at most
 * MAX_REPLY_RETRIES times) and is then a failure, never "completed" with nothing. A finished run, however little it
 * says last, is left alone.
 */
import { describe, expect, it, vi } from "vitest";
import { CUT_REPLY_PROMPT, driveSession, EMPTY_REPLY_PROMPT, MAX_REPLY_RETRIES } from "../src/agent-runner.js";

const text = (t: string) => ({ type: "text", text: t });
const call = { type: "toolCall", id: "c1", name: "write", arguments: {} };
const says = (content: unknown[], stopReason = "stop") => ({ role: "assistant", content, stopReason });
const result = { role: "toolResult", toolCallId: "c1", content: [text("ok")] };

/** A session whose nth prompt appends the nth list of messages. */
function scripted(...turns: unknown[][]) {
  const messages: any[] = [];
  const listeners = new Set<(e: any) => void>();
  const emit = (e: any) => { for (const l of listeners) l(e); };
  const session: any = {
    messages,
    agent: {},
    subscribe: (fn: (e: any) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    steer: vi.fn(),
    abort: vi.fn(async () => {}),
    prompt: vi.fn(async (prompt: string) => {
      messages.push({ role: "user", content: [text(prompt)] });
      for (const message of (turns.shift() ?? []) as any[]) {
        messages.push(message);
        emit({ type: message.role === "assistant" ? "message_end" : "tool_execution_start", toolCallId: "c1", toolName: "write", message });
        if (message.role !== "assistant") emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "write" });
        if (message.dropped) messages.pop();
      }
    }),
  };
  return { session, prompts: () => session.prompt.mock.calls.map((c: any[]) => c[0]) };
}

describe("a final reply that did not arrive", () => {
  it("empty: goes on in the same session and completes with the next reply", async () => {
    const s = scripted([says([])], [says([text("report")])]);
    const run = await driveSession(s.session, "go", {});
    expect(s.prompts()).toEqual(["go", EMPTY_REPLY_PROMPT]);
    expect(run).toMatchObject({ responseText: "report", failure: undefined, aborted: false });
  });

  it("reasoning only counts as empty", async () => {
    const s = scripted([says([{ type: "thinking", thinking: "hm" }])], [says([text("report")])]);
    expect((await driveSession(s.session, "go", {})).responseText).toBe("report");
    expect(s.prompts()).toHaveLength(2);
  });

  it("cut mid-work: goes on, and the first line is not taken for the answer", async () => {
    const s = scripted([says([text("I will read the brief first.")], "length")], [says([text("reading"), call], "toolUse"), result, says([text("report")])]);
    const run = await driveSession(s.session, "go", {});
    expect(s.prompts()).toEqual(["go", CUT_REPLY_PROMPT]);
    expect(run).toMatchObject({ responseText: "report", failure: undefined });
  });

  it("a report cut and finished in the next reply is returned whole", async () => {
    const s = scripted([says([text("part one, ")], "length")], [says([text("part two, ")], "length")], [says([text("part three")])]);
    const run = await driveSession(s.session, "go", {});
    expect(run).toMatchObject({ responseText: "part one, part two, part three", failure: undefined });
  });

  it("a cut reply pi took out of the context is still seen, and quoted to the agent", async () => {
    const s = scripted([{ ...says([text("part one, ")], "length"), dropped: true }], [says([text("part two")])]);
    const run = await driveSession(s.session, "go", {});
    expect(s.prompts()[1]).toContain(`${CUT_REPLY_PROMPT}\n\nIt is no longer in your context.`);
    expect(s.prompts()[1]).toMatch(/part one, $/);
    expect(run).toMatchObject({ responseText: "part one, part two", failure: undefined });
  });

  it.each([
    ["empty", says([]), "the model's final reply was empty"],
    ["cut", says([text("x")], "length"), "the final reply was cut off at the output token limit"],
    ["cut with no text", says([], "length"), "run hit the output token limit before producing any text"],
  ])("%s every time: an error after two continuations", async (_name, reply, failure) => {
    const s = scripted([reply], [reply], [reply], [says([text("too late")])]);
    const run = await driveSession(s.session, "go", {});
    expect(s.prompts()).toHaveLength(1 + MAX_REPLY_RETRIES);
    expect(run.failure).toBe(failure);
  });

  it("a report cut, then an empty reply: still asked for the rest", async () => {
    const s = scripted([says([text("part one, ")], "length")], [says([])], [says([text("part two")])]);
    const run = await driveSession(s.session, "go", {});
    expect(s.prompts()).toEqual(["go", CUT_REPLY_PROMPT, EMPTY_REPLY_PROMPT]);
    expect(run).toMatchObject({ responseText: "part one, part two", failure: undefined });
  });

  it("a stopped run is not asked to go on", async () => {
    const stop = new AbortController();
    const s = scripted([says([])]);
    s.session.prompt.mockImplementationOnce(async () => { s.session.messages.push(says([])); stop.abort(); });
    await driveSession(s.session, "go", { signal: stop.signal });
    expect(s.prompts()).toEqual(["go"]);
  });
});

describe("a finished run is not affected", () => {
  it.each([
    ["a one-word reply", [says([text("ok")])]],
    ["a run that ends on a tool call (the tool ends it)", [says([call], "toolUse"), result]],
    ["a final tool call in a reply that stopped cleanly", [says([call]), result]],
    ["a run with no reply of its own", []],
    ["a report followed by an empty reply (to a late steer)", [says([text("report")]), says([])]],
  ])("%s", async (_name, messages) => {
    const s = scripted(messages);
    const run = await driveSession(s.session, "go", {});
    expect(s.prompts()).toEqual(["go"]);
    expect(run.failure).toBeUndefined();
  });

  it("an answer given through StructuredOutput may be followed by an empty reply", async () => {
    const s = scripted([says([call], "toolUse"), result, says([])]);
    const run = await driveSession(s.session, "go", { answered: () => true });
    expect(s.prompts()).toEqual(["go"]);
    expect(run.failure).toBeUndefined();
  });

  it("a provider error stays a provider error, with no continuation here", async () => {
    const s = scripted([{ ...says([], "error"), errorMessage: "503" }]);
    const run = await driveSession(s.session, "go", {});
    expect(s.prompts()).toEqual(["go"]);
    expect(run.failure).toBe("503");
  });
});
