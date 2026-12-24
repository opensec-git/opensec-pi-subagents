import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { AgentManager, managerServices } from "../src/agent-manager.js";
import { driveSession } from "../src/agent-runner.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";

const pi = {} as ExtensionAPI;
const ctx = (owner: string) =>
  ({
    cwd: process.cwd(),
    sessionManager: { getSessionFile: () => owner },
  }) as unknown as ExtensionContext;
const session = () => ({ messages: [], dispose() {} }) as unknown as AgentSession;
const done = (responseText: string) => ({ responseText, session: session(), aborted: false, steered: false });
const bg = { description: "test", isBackground: true };
let manager: AgentManager;
afterEach(async () => {
  await manager.dispose();
});

it("resuming an unread nested agent must preserve its first answer for its owner", async () => {
  manager = new AgentManager();
  const gate = Promise.withResolvers<void>();
  manager.useServices({
    ...managerServices(),
    async runAgent(_ctx, _type, prompt) {
      if (prompt === "parent") await gate.promise;
      return done("first-answer");
    },
    async resumeAgent() {
      return { text: "second-answer" };
    },
  });
  const parentAgentId = manager.spawn(pi, ctx("root"), "general-purpose", "parent", bg);
  const [agent] = createNestedSubagentTools({
    manager,
    pi,
    parentAgentId,
    allowedSubagents: "all",
    depth: 1,
    maxSubagentDepth: 2,
    configCwd: process.cwd(),
  });
  const received: string[] = [];
  const owner = {
    agent: {},
    messages: [],
    subscribe: () => () => {},
    async prompt(input: string) {
      received.push(input);
      if (received.length > 1) return;
      const id = manager.spawn(pi, ctx("parent"), "general-purpose", "child", { ...bg, parentAgentId, depth: 2 });
      await manager.getRecord(id)!.promise;
      expect(manager.getRecord(id)?.resultConsumed).toBeFalsy();
      const reply = await agent.execute("tc", { resume: id, prompt: "continue" }, undefined, undefined, ctx("parent"));
      received.push(JSON.stringify(reply.content));
    },
  } as unknown as AgentSession;
  await driveSession(owner, "begin", { children: { manager, parentAgentId } });
  gate.resolve();
  await manager.waitForAll();
  expect(received.join(" ")).toContain("second-answer");
  expect(received.join(" ")).toContain("first-answer");
});

it("a stopped parent must signal children before worktree cleanup starts", async () => {
  manager = new AgentManager();
  const order: string[] = [];
  manager.useServices({
    ...managerServices(),
    isWorktreeIsolationEnabled: () => true,
    async createWorktree() {
      return { path: process.cwd(), workPath: process.cwd(), branch: "mock", baseSha: "mock" };
    },
    async cleanupWorktree() {
      order.push("cleanup");
      return { hasChanges: false, branch: "mock" };
    },
    async runAgent(_ctx, _type, prompt, opts) {
      await new Promise<void>((resolve) =>
        opts.signal?.addEventListener("abort", () => {
          order.push(prompt + " abort");
          resolve();
        }),
      );
      return done(prompt);
    },
  });
  const parentAgentId = manager.spawn(pi, ctx("root"), "general-purpose", "parent", { ...bg, isolation: "worktree" });
  await manager.awaitStartup(parentAgentId);
  manager.spawn(pi, ctx("parent"), "general-purpose", "child", { ...bg, parentAgentId, depth: 2 });
  manager.abort(parentAgentId);
  await manager.waitForAll();
  expect(order).toEqual(["parent abort", "child abort", "cleanup"]);
});
