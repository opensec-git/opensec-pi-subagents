/**
 * mention-clone-background.test.ts — a model-mode `@mention` of an agent whose
 * file pins `run_in_background: false`.
 *
 * The clone asks for a background run because a foreground result would be
 * returned to the clone, which is discarded. The Agent tool lets an agent file
 * outrank the caller's `run_in_background`, so this pins the whole chain: real
 * extension, real clone, real Agent handler, only the model turns stubbed.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { createAgentSession, inMemory } = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  inMemory: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", async () => {
  const actual = await vi.importActual<any>("@earendil-works/pi-coding-agent");
  return { ...actual, createAgentSession, SessionManager: { ...actual.SessionManager, inMemory } };
});

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

let hermetic: Hermetic | undefined;
let lifecycle: Map<string, any> | undefined;

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
  inMemory.mockReturnValue({ kind: "in-memory-session-manager" });
  // The clone's model turn: one Agent call that leaves `run_in_background`
  // out, as a model following the agent's own documentation would.
  createAgentSession.mockImplementation(async (opts: any) => {
    const tool = opts.customTools[0];
    const session = {
      agent: { state: { systemPrompt: "rebuilt", messages: [{ role: "user" }] } },
      prompt: vi.fn(async () => {
        await tool.execute("clone-call", { subagent_type: "pinned", prompt: "PINNED_TASK", description: "pinned" }, undefined, undefined, {});
      }),
      subscribe: vi.fn(() => () => {}),
      dispose: vi.fn(),
    };
    return { session };
  });
});

afterEach(async () => {
  await lifecycle?.get("session_shutdown")?.();
  delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
  lifecycle = undefined;
  hermetic?.restore();
  hermetic = undefined;
});

it("runs a foreground-pinned agent in the background, so its result reaches the main session", async () => {
  hermetic = hermeticDir({
    settings: { outputTranscript: false },
    agentFiles: { pinned: "---\ndescription: pinned to the foreground\nrun_in_background: false\n---\nYou work.\n" },
  });
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "PINNED_RESULT",
    session: { dispose: vi.fn(), subscribe: vi.fn(() => () => {}), messages: [] },
    aborted: false,
    steered: false,
  } as any);
  const { pi, lifecycle: hooks } = makePi();
  subagentsExtension(pi);
  lifecycle = hooks;

  const uiCtx = ctx();
  const result = await hooks.get("input")(
    { type: "input", text: "@pinned do the task", source: "interactive" },
    uiCtx,
  );
  expect(result).toEqual({ action: "handled" });

  // A foreground run would hand PINNED_RESULT to the discarded clone as its
  // tool result and mark it consumed; only a background run notifies.
  await vi.waitFor(() => {
    const notice = pi.sendMessage.mock.calls.find((c: any[]) => c[0]?.customType === "subagent-notification");
    expect(notice, "the result must reach the main session").toBeTruthy();
    expect(String(notice![0].content)).toContain("PINNED_RESULT");
  }, { timeout: 2_000 });
  // Through the clone, not its direct-start fallback, which is always background.
  expect(uiCtx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("directly"), "warning");
});
