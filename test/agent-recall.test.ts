import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { RECORD_ENTRY_TYPE } from "../src/agent-manager.js";
import type * as Runner from "../src/agent-runner.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { setDefaultsDisabled } from "../src/agent-types.js";
import extension from "../src/index.js";
import { formatAgentList, type ListedAgent, listSignature } from "../src/list-subagents.js";
import { readSavedResult } from "../src/session-file.js";
import { type BootedPi, ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof Runner>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

let pi: BootedPi | undefined;
let fixture: Hermetic | undefined;
afterEach(async () => {
  await pi?.lifecycle.get("session_shutdown")?.({ reason: "quit" }, ctx());
  Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
  pi = undefined;
  setDefaultsDisabled(false);
  fixture?.restore();
  fixture = undefined;
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
});

function assistant(text: string, failed = false) {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    provider: "faux",
    model: "model-1",
    api: "anthropic-messages",
    stopReason: failed ? "error" : "stop",
    ...(failed ? { errorMessage: "unavailable" } : {}),
    timestamp: Date.now(),
  } as never;
}
function saved(dir: string, failed: boolean, large = false) {
  const s = SessionManager.create(dir, dir);
  s.appendModelChange("faux", "model-1");
  s.appendThinkingLevelChange("low");
  s.appendMessage({ role: "user", content: large ? "x".repeat(80000) : "first prompt", timestamp: Date.now() });
  s.appendMessage(assistant("RESULT_FROM_OLD_RUN"));
  s.appendMessage({ role: "user", content: "second prompt", timestamp: Date.now() });
  s.appendMessage(assistant("", failed));
  return s.getSessionFile()!;
}
for (const large of [false, true]) {
  it("never retrieves the preceding run's answer after empty failed resume (large=" + large + ")", () => {
    fixture = hermeticDir();
    const value = readSavedResult(saved(fixture.dir, true, large));
    expect(value).toMatchObject({ error: "unavailable", text: "" });
  });
}
async function boot(state?: "missing" | "failed" | "empty") {
  fixture = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, maxConcurrent: 1 } });
  const resume = {
    id: "abcde123-4321-4ab",
    type: "Explore",
    description: "Initial review",
    handle: "explore",
    alias: "parser",
    sessionFile:
      state === "missing" ? join(fixture.dir, "missing.jsonl") : state ? saved(fixture.dir, state === "failed") : "",
    completedAt: Date.now(),
    status: state === "failed" ? "error" : "completed",
  };
  const entries = state ? [{ type: "custom", customType: RECORD_ENTRY_TYPE, data: { ...resume, resume } }] : [];
  const parent = ctx({
    sessionManager: { getSessionId: () => "s1", getBranch: () => entries, getEntries: () => entries },
  });
  const b = makePi();
  pi = b;
  extension(b.pi);
  await b.lifecycle.get("session_start")({ type: "session_start" }, parent);
  let seq = 0;
  const call = async (name: string, args: object = {}) =>
    b.tools.get(name).execute("c" + ++seq, args, undefined, undefined, parent);
  return { b, call, resume };
}
for (const state of ["failed", "empty"] as const) {
  it("saved tool result cannot reuse old output for " + state + " resume", async () => {
    const { call } = await boot(state);
    const result = await call("get_subagent_result", { agent_id: "parser" });
    expect(textOf(result)).toContain("abcde123-4321-4ab");
    expect(textOf(result)).not.toContain("RESULT_FROM_OLD_RUN");
  });
}

it("does not promise that a missing session can be read and resumed", async () => {
  const { call } = await boot("missing");
  const l = textOf(await call("list_subagents"));
  const get = await call("get_subagent_result", { agent_id: "parser" });
  const resume = await call("Agent", {
    resume: "parser",
    subagent_type: "Explore",
    description: "recheck",
    prompt: "recheck",
  });
  expect(get.isError).toBe(true);
  expect(resume.isError).toBe(true);
  expect(l).not.toContain("get_subagent_result reads it");
});

it("a live alias must not redirect the exact ID of a saved agent", async () => {
  const { call, resume } = await boot("empty");
  vi.mocked(runAgent).mockResolvedValueOnce({
    responseText: "OTHER_CONVERSATION",
    session: { dispose: vi.fn(), messages: [] },
  } as never);
  const other = await call("Agent", {
    name: resume.id,
    prompt: "different topic",
    description: "Other",
    subagent_type: "general-purpose",
    run_in_background: false,
  });
  expect(textOf(other)).toContain("OTHER_CONVERSATION");
  const retrieved = textOf(await call("get_subagent_result", { agent_id: resume.id }));
  expect(retrieved).toContain("Agent: " + resume.id);
});

it("does not let a later alias claim an issued short ID or guess a nearby ID", async () => {
  const { call } = await boot();
  for (const name of ["auth", "auth1", "auth"]) {
    vi.mocked(runAgent).mockResolvedValueOnce({
      responseText: "answer for " + name,
      session: { dispose: vi.fn(), messages: [] },
    } as never);
    await call("Agent", { name, description: "lookup", prompt: "go", subagent_type: "Explore", run_in_background: false });
  }
  const listing = textOf(await call("list_subagents"));
  for (const id of ["auth1", "auth2", "auth3"]) expect(listing).toContain(id + " | Explore");
  const original = textOf(await call("get_subagent_result", { agent_id: "auth1" }));
  expect(original).toContain("answer for auth");
  expect(original).not.toContain("answer for auth1");
  expect(textOf(await call("get_subagent_result", { agent_id: "auth2" }))).toContain("answer for auth1");
  expect((await call("get_subagent_result", { agent_id: "auth4" })).isError).toBe(true);
});

it("an assigned short name is visible on launch, list and completion", async () => {
  const { call, b } = await boot();
  vi.mocked(runAgent).mockResolvedValueOnce({
    responseText: "worker answer",
    session: { dispose: vi.fn(), messages: [] },
  } as never);
  const launch = textOf(
    await call("Agent", {
      name: "parser",
      prompt: "go",
      description: "Initial review",
      subagent_type: "Explore",
      run_in_background: true,
    }),
  );
  await flush();
  const listing = textOf(await call("list_subagents"));
  b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } });
  const notice = b.pi.sendMessage.mock.calls.map(([x]: [{ content: string }]) => x.content).join(" ");
  expect(notice).toContain("worker answer");
  for (const field of [launch, listing, notice]) expect.soft(field).toContain("parser");
});

it("steer accepts the handle as printed and the bare alias", async () => {
  const { call } = await boot();
  let finish: () => void = () => {};
  vi.mocked(runAgent).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ responseText: "ok", session: { dispose: vi.fn(), messages: [] } } as never);
      }),
  );
  await call("Agent", {
    name: "parser",
    prompt: "go",
    description: "review",
    subagent_type: "Explore",
    run_in_background: true,
  });
  try {
    const handle = /^(\w+\d+) \|/m.exec(textOf(await call("list_subagents")))![1];
    const bare = await call("steer_subagent", { agent_id: "parser", message: "more" });
    const shown = await call("steer_subagent", { agent_id: handle, message: "more" });
    expect(bare.isError).toBeFalsy();
    expect(shown.isError).toBeFalsy();
  } finally {
    finish();
    await flush();
  }
});

it("the list does not promise resume after failure before session creation", async () => {
  const { call } = await boot();
  vi.mocked(runAgent).mockRejectedValueOnce(new Error("startup failed"));
  const start = await call("Agent", {
    name: "parser",
    prompt: "go",
    description: "review",
    subagent_type: "Explore",
    run_in_background: false,
  });
  const listing = textOf(await call("list_subagents"));
  const resumed = await call("Agent", {
    resume: "parser",
    subagent_type: "Explore",
    description: "retry",
    prompt: "retry",
  });
  expect(start.isError).toBe(true);
  expect(textOf(resumed)).toContain("no session");
  expect(listing).not.toContain("continues it with its context");
});

it("reports updated activity on same-status agents", () => {
  const row: ListedAgent = {
    id: "x",
    type: "Explore",
    description: "check",
    status: "running",
    toolUses: 1,
    result: "none",
  };
  const text = formatAgentList([{ ...row, toolUses: 7 }], { previousSignature: listSignature([row]) });
  expect(text).toContain("x | Explore | running | check");
  expect(text).not.toContain("Nothing changed");
});

it("pages through older results at the maximum list limit", () => {
  const rows = Array.from(
    { length: 501 },
    (_, i): ListedAgent => ({
      id: "deadbeef-1234-" + String(i).padStart(3, "0"),
      type: "Explore",
      description: "Check module " + i,
      status: "completed",
      startedAt: 1000 + i,
      completedAt: 5000 + i,
      toolUses: 8,
      result: "delivered",
    }),
  );
  const page = formatAgentList(rows);
  const max = formatAgentList(rows, { limit: 500 });
  expect(max).toContain("offset=500");
  expect(formatAgentList(rows, { limit: 500, offset: 500 })).toContain(rows[0].id);
  expect(page).toContain("471 older");
  expect(max).toContain("1 older");
  expect(max).not.toContain(rows[0].id);
});

it("reports a queued agent as busy when a resume is attempted", async () => {
  const { call } = await boot();
  let finish: () => void = () => {};
  vi.mocked(runAgent).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ responseText: "one", session: { dispose: vi.fn(), messages: [] } } as never);
      }),
  );
  vi.mocked(runAgent).mockResolvedValueOnce({
    responseText: "two",
    session: { dispose: vi.fn(), messages: [] },
  } as never);
  const args = { subagent_type: "Explore", run_in_background: true, description: "check", prompt: "go" };
  await call("Agent", { ...args, name: "first" });
  try {
    const queued = await call("Agent", { ...args, name: "second" });
    expect(textOf(queued)).toContain("queued");
    const reply = await call("Agent", { ...args, resume: "second" });
    expect(reply.isError).toBe(true);
    expect(textOf(reply)).toContain("queued");
    expect(textOf(queued)).toContain("Agent ID: second2");
    const stopped = await call("stop_subagent", { agent_id: "second2" });
    expect(textOf(stopped)).toContain("No session to resume");
    expect(textOf(stopped)).not.toContain("Agent({resume})");
    expect(textOf(await call("list_subagents"))).toContain("second2 | Explore | stopped by parent (no resume)");
    expect(textOf(await call("get_subagent_result", { agent_id: "second2" }))).toContain("stopped by the parent agent");
  } finally {
    finish();
    await flush();
  }
});
it("the listing reflects the new task on the same conversation", async () => {
  const { call } = await boot();
  vi.mocked(runAgent).mockResolvedValueOnce({
    responseText: "done",
    session: { dispose: vi.fn(), messages: [] },
  } as never);
  vi.mocked(resumeAgent).mockResolvedValueOnce({ text: "tested" } as never);
  const args = { subagent_type: "Explore", run_in_background: false };
  await call("Agent", { ...args, name: "parser", description: "Inspect source", prompt: "inspect" });
  const resumed = await call("Agent", {
    ...args,
    resume: "parser",
    description: "Verify parser tests",
    prompt: "test",
  });
  expect(textOf(resumed)).toContain("tested");
  expect(textOf(await call("list_subagents"))).toContain("Verify parser tests");
});

it.each(["full", "compact"])("keeps the %s catalog in sync when agent files change", async (mode) => {
  fixture = hermeticDir({
    settings: { toolDescriptionMode: mode, disableDefaultAgents: true, workflowsEnabled: true },
  });
  const b = makePi();
  pi = b;
  extension(b.pi);
  const agent = b.tools.get("Agent");
  expect(agent.promptGuidelines.join(" ")).not.toContain("Explore");
  const dir = join(fixture.dir, ".pi", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "reader.md"), "---\ndescription: Verify copied lines\ntools: read\n---\nRead only.");
  await b.lifecycle.get("before_agent_start")?.({}, ctx());
  expect(agent.parameters.properties.subagent_type.description).toContain("reader");
  expect(agent.description).toContain("- reader: Verify copied lines");
  expect(b.tools.get("SubagentWorkflow").description).toContain("- reader: Verify copied lines");
});
