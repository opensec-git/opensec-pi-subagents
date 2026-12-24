import { type AgentEvent, runAgentLoop } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { installToolTimeouts } from "../src/agent-runner.js";

it("a hung parallel sibling should not cancel a watchdog-exempt tool", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const cancelled: string[] = [];
  const started: string[] = [];
  const tools = ["slow", "second_opinion_agent"].map((name) => ({
    name,
    description: name,
    label: name,
    parameters: Type.Object({}),
    execute: async (_id: string, _args: unknown, signal?: AbortSignal) => {
      started.push(name);
      if (name === "second_opinion_agent") {
        signal?.addEventListener("abort", () => cancelled.push(name));
        await new Promise((resolve) => setTimeout(resolve, 70_000));
        return { content: [], details: {} };
      }
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => {
          cancelled.push(name);
          resolve();
        });
      });
      return { content: [], details: {} };
    },
  }));
  let emit!: (event: AgentEvent) => void;
  const watchdog = installToolTimeouts(
    {
      agent: { state: { tools } },
      abort: async () => controller.abort(),
      subscribe: (fn: typeof emit) => {
        emit = fn;
        return () => {};
      },
    } as unknown as AgentSession,
    1,
  );
  try {
    const loop = runAgentLoop(
      [{ role: "user", content: "go", timestamp: Date.now() }],
      { messages: [], tools },
      {
        model: { provider: "faux" } as never,
        convertToLlm: (msgs) => msgs as never,
        finishTurn: async () => ({ action: "end" as const }),
      },
      (e) => emit(e),
      controller.signal,
      () => {
        const stream = createAssistantMessageEventStream();
        const message = fauxAssistantMessage(
          tools.map((t) => fauxToolCall(t.name, {})),
          { stopReason: "toolUse" },
        );
        stream.push({ type: "done", reason: "toolUse", message });
        stream.end(message);
        return stream;
      },
    );
    await vi.advanceTimersByTimeAsync(65_000);
    expect(started).toEqual(["slow", "second_opinion_agent"]);
    expect(watchdog.takeHung()?.toolName).toBe("slow");
    expect(cancelled).toEqual(["slow"]);
    await vi.advanceTimersByTimeAsync(5_000);
    await loop;
    expect(cancelled).toEqual(["slow"]);
  } finally {
    controller.abort();
    watchdog.dispose();
    vi.useRealTimers();
  }
});
