import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentManager, type ManagerServices, managerServices } from "../src/agent-manager.js";

const pi = {} as ExtensionAPI;
const ctx = { cwd: process.cwd() } as ExtensionContext;
const stub = (streaming = false) =>
  ({
    isStreaming: streaming,
    dispose: vi.fn(),
    messages: [],
    sessionManager: { getSessionFile: () => "stub.jsonl" },
  }) as unknown as AgentSession;

let manager: AgentManager;
beforeEach(() => {
  vi.useFakeTimers();
  manager = new AgentManager(undefined, 1);
  manager.setStopGraceMs(20);
});
afterEach(async () => {
  await manager.dispose();
  vi.useRealTimers();
});

it("a cancelled queued background resume does not start after the preceding hung tool is abandoned", async () => {
  const resumeAgent = vi.fn<ManagerServices["resumeAgent"]>().mockResolvedValue({ text: "incorrectly started" });
  manager.useServices({
    ...managerServices(),
    runAgent: async (_ctx, _type, prompt) => {
      if (prompt === "hang") return new Promise<never>(() => {});
      return { responseText: "ok", session: stub(), steered: false, aborted: false };
    },
    resumeAgent,
  });
  const id = manager.spawn(pi, ctx, "general-purpose", "first", { description: "first", isBackground: true });
  await manager.waitForAll();
  const hung = manager.spawn(pi, ctx, "general-purpose", "hang", { description: "hang", isBackground: true });
  const ac = new AbortController();
  const queued = await manager.resume(id, "cancel me", ac.signal, { isBackground: true });
  expect(queued?.status).toBe("queued");
  ac.abort();
  manager.abort(hung);
  await vi.advanceTimersByTimeAsync(30);
  expect.soft(queued?.status).toBe("stopped");
  expect(resumeAgent).not.toHaveBeenCalled();
});

it("abandonment must not let shutdown and a fresh resume race the old worktree cleanup", async () => {
  const gate = Promise.withResolvers<void>();
  const log: string[] = [];
  const wt = { path: ctx.cwd, workPath: ctx.cwd, branch: "mock", baseSha: "unused" };
  manager.useServices({
    ...managerServices(),
    sessionFileProblem: () => undefined,
    runAgent: async (_ctx, _type, prompt, options) => {
      log.push(prompt);
      options?.onSessionCreated?.(stub(true));
      return new Promise<never>(() => {});
    },
    createWorktree: async () => wt,
    isWorktreeIsolationEnabled: () => true,
    cleanupWorktree: async () => {
      log.push("cleanup started");
      await gate.promise;
      log.push("cleanup done");
      return { hasChanges: false };
    },
    restoreWorktree: async () => {
      log.push("restore");
      return undefined;
    },
  });
  const id = manager.spawn(pi, ctx, "general-purpose", "first", {
    description: "first",
    isBackground: true,
    isolation: "worktree",
  });
  await manager.awaitStartup(id);
  manager.abort(id);
  await vi.advanceTimersByTimeAsync(30);
  expect(manager.isRunActive(id)).toBe(true);
  expect(log).toEqual(["first", "cleanup started"]);
  const shutdown = manager.awaitWorktreeCleanup(15_000).then(() => log.push("shutdown ready"));
  await vi.advanceTimersByTimeAsync(5);
  const resume = manager.resume(id, "new run", undefined, { pi, ctx });
  await vi.advanceTimersByTimeAsync(5);
  expect.soft(log).toEqual(["first", "cleanup started"]);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(5);
  await shutdown;
  expect(log.indexOf("cleanup done")).toBeLessThan(log.indexOf("new run"));
  void resume;
});
