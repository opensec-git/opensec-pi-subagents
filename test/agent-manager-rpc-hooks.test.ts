/**
 * agent-manager-rpc-hooks.test.ts — the two manager members the cross-extension
 * surface leans on: `waitForSettled`, which `subagents:rpc:stop` awaits before
 * replying, and the `onSteer` observer, which is where `subagents:steered` is
 * emitted for every steer that goes through `AgentManager.steer`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
  isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { runAgent } from "../src/agent-runner.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;
const mockSession = () => ({ dispose: vi.fn(), steer: vi.fn().mockResolvedValue(undefined) } as any);

describe("AgentManager — waitForSettled", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  /**
   * The parent ends as soon as it is aborted. The child is inside a tool call
   * that ignores the abort (a write in progress) and finishes only when the
   * test opens its gate.
   */
  function parentAndStubbornChild() {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const writes: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, prompt, opts: any) => {
      if (prompt === "child") {
        await gate;
        writes.push("OLD");
        return { responseText: "child done", session: mockSession(), aborted: true, steered: false };
      }
      await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { responseText: "", session: mockSession(), aborted: true, steered: false };
    });
    manager = new AgentManager();
    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent", isBackground: true });
    const childId = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child", isBackground: true, parentAgentId: parentId, depth: 2,
    });
    return { parentId, childId, writes, openGate };
  }

  it("does not resolve while an aborted agent's owned child is still in a tool call", async () => {
    const { parentId, childId, writes, openGate } = parentAndStubbornChild();

    manager.abort(parentId);
    await manager.getRecord(parentId)!.promise;
    // The parent has settled and the child already reads "stopped", yet its
    // write has not landed.
    expect(manager.getRecord(childId)!.status).toBe("stopped");

    let settled: boolean | undefined;
    const waiting = manager.waitForSettled(parentId, 5_000).then((s) => { settled = s; });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBeUndefined();

    openGate();
    await waiting;
    expect(settled).toBe(true);
    // Settled means the child's write is behind us: a replacement writing now
    // cannot be overwritten by it.
    writes.push("NEW");
    expect(writes).toEqual(["OLD", "NEW"]);
  });

  it("also waits for a descendant spawned while the tree unwinds", async () => {
    let openChild!: () => void;
    const childGate = new Promise<void>((resolve) => { openChild = resolve; });
    let openGrandchild!: () => void;
    const grandchildGate = new Promise<void>((resolve) => { openGrandchild = resolve; });
    let childId = "";
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, prompt, opts: any) => {
      if (prompt === "child") {
        await childGate;
        // Its last act before returning: a background grandchild.
        manager.spawn(mockPi, mockCtx, "general-purpose", "grandchild", {
          description: "grandchild", isBackground: true, parentAgentId: childId, depth: 3,
        });
      } else if (prompt === "grandchild") {
        await grandchildGate;
      } else {
        await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return { responseText: "", session: mockSession(), aborted: true, steered: false };
    });
    manager = new AgentManager();
    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent", isBackground: true });
    childId = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child", isBackground: true, parentAgentId: parentId, depth: 2,
    });

    manager.abort(parentId);
    let settled: boolean | undefined;
    const waiting = manager.waitForSettled(parentId, 5_000).then((s) => { settled = s; });
    openChild();
    await new Promise((r) => setTimeout(r, 20));
    expect(settled, "the grandchild is still running").toBeUndefined();

    openGrandchild();
    await waiting;
    expect(settled).toBe(true);
  });

  it("keeps a watchdog-detached prompt in the stop wait", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      opts?.onDetachedPrompt?.(pending);
      return { responseText: "", session: mockSession(), aborted: true, steered: false };
    });
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "go", { description: "stuck", isBackground: true });
    await manager.getRecord(id)?.promise;
    expect(await manager.waitForSettled(id, 30)).toBe(false);
    finish();
    expect(await manager.waitForSettled(id, 100)).toBe(true);
  });

  it("reports false at the bound when a descendant never settles", async () => {
    const { parentId, openGate } = parentAndStubbornChild();

    manager.abort(parentId);
    expect(await manager.waitForSettled(parentId, 30)).toBe(false);
    openGate();
  });

  // An abandoned run is settled for the manager, but the tool that ignored the
  // abort is still going: it can still write, so the tree is not settled.
  it("waits for a descendant whose run was abandoned while its tool still runs", async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const writes: string[] = [];
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, prompt, opts: any) => {
      if (prompt === "child") {
        await gate;
        writes.push("OLD");
      } else {
        await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return { responseText: "", session: mockSession(), aborted: true, steered: false };
    });
    manager = new AgentManager();
    manager.setStopGraceMs(10);
    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", { description: "parent", isBackground: true });
    const childId = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child", isBackground: true, parentAgentId: parentId, depth: 2,
    });

    // The child is stopped on its own and abandoned after the grace period.
    manager.abort(childId);
    await manager.getRecord(childId)!.promise;
    expect(writes).toEqual([]);

    manager.abort(parentId);
    expect(await manager.waitForSettled(parentId, 50)).toBe(false);

    openGate();
    expect(await manager.waitForSettled(parentId, 1_000)).toBe(true);
    expect(writes).toEqual(["OLD"]);
  });

  it("does not wait for agents outside the stopped agent's tree", async () => {
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, prompt, opts: any) => {
      if (prompt === "other") await new Promise(() => {});
      await new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { responseText: "", session: mockSession(), aborted: true, steered: false };
    });
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "target", { description: "target", isBackground: true });
    manager.spawn(mockPi, mockCtx, "general-purpose", "other", { description: "other", isBackground: true });

    manager.abort(id);
    expect(await manager.waitForSettled(id, 1_000)).toBe(true);
  });
});

describe("AgentManager — onSteer", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("fires for a steer delivered to a live session and for one queued before it exists", async () => {
    const session = mockSession();
    let createSession!: () => void;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts: any) => new Promise(() => {
      createSession = () => opts.onSessionCreated?.(session);
    }) as any);
    const onSteer = vi.fn();
    manager = new AgentManager();
    manager.setObservers({ onSteer });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "go", { description: "steered", isBackground: true });
    await new Promise((r) => setTimeout(r, 0));

    expect(manager.steer(id, "queued")).toBe(true);
    expect(onSteer).toHaveBeenLastCalledWith(manager.getRecord(id), "queued");

    createSession();
    expect(manager.steer(id, "live")).toBe(true);
    expect(session.steer).toHaveBeenCalledWith("live");
    expect(onSteer).toHaveBeenLastCalledWith(manager.getRecord(id), "live");
    expect(onSteer).toHaveBeenCalledTimes(2);
  });

  it("does not fire for a steer the agent cannot accept", async () => {
    vi.mocked(runAgent).mockResolvedValue({ responseText: "done", session: mockSession(), aborted: false, steered: false } as any);
    const onSteer = vi.fn();
    manager = new AgentManager();
    manager.setObservers({ onSteer });
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "go", { description: "finished", isBackground: true });
    await manager.getRecord(id)!.promise;

    expect(manager.steer(id, "too late")).toBe(false);
    expect(manager.steer("no-such-agent", "nobody")).toBe(false);
    expect(onSteer).not.toHaveBeenCalled();
  });
});
