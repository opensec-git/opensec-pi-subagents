// AgentManager record bookkeeping: a finished nested child stays while its
// parent lives, and a resume moves the agent in the newest-first list.
// Fake timers before `new AgentManager()`: the constructor starts the cleanup interval.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));

import { resumeAgent, runAgent } from "../src/agent-runner.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;
const TEN_MINUTES = 10 * 60_000;
const TICK = 60_000;

const session = () => ({ dispose: vi.fn(), messages: [], subscribe: vi.fn(() => () => {}), isStreaming: false }) as any;

describe("AgentManager — nested children and their parent", () => {
  let manager: AgentManager;
  /** Settles the parent's run when called. */
  let finishParent: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(runAgent).mockReset();
    // The parent's run waits until finishParent(); every other run settles at once.
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, prompt: string) => {
      if (prompt === "parent") await new Promise<void>((resolve) => { finishParent = resolve; });
      return { responseText: `${prompt} done`, session: session(), aborted: false, steered: false } as any;
    });
    manager = new AgentManager();
  });

  afterEach(() => {
    manager.dispose();
    vi.useRealTimers();
  });

  async function parentWithFinishedChild() {
    const parentId = manager.spawn(mockPi, mockCtx, "X", "parent", { description: "parent", isBackground: true });
    const childId = manager.spawn(mockPi, mockCtx, "X", "child", { description: "child", isBackground: true, parentAgentId: parentId });
    await manager.getRecord(childId)!.promise;
    return { parentId, childId, child: manager.getRecord(childId)! };
  }

  it("keeps a finished nested child past the retention window while its parent runs", async () => {
    const { parentId, childId, child } = await parentWithFinishedChild();
    child.completedAt = Date.now() - (TEN_MINUTES + 30_000);

    await vi.advanceTimersByTimeAsync(TICK);
    expect(manager.getRecord(childId)).toBeDefined();

    // Once the parent is gone, the next sweep takes the child too.
    finishParent();
    await manager.getRecord(parentId)!.promise;
    manager.getRecord(parentId)!.completedAt = Date.now() - (TEN_MINUTES + 30_000);
    await vi.advanceTimersByTimeAsync(TICK);
    expect(manager.getRecord(parentId)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(TICK);
    expect(manager.getRecord(childId)).toBeUndefined();
  });

  it("keeps a finished nested child at a session boundary while its parent runs", async () => {
    const { childId, child } = await parentWithFinishedChild();
    child.resultConsumed = true;

    manager.clearCompleted(true);
    expect(manager.getRecord(childId)).toBeDefined();
  });

  it("drops an unread nested child with its parent at a session boundary", async () => {
    const { parentId, childId, child } = await parentWithFinishedChild();
    expect(child.resultConsumed).toBeFalsy();
    finishParent();
    await manager.getRecord(parentId)!.promise;
    manager.getRecord(parentId)!.resultConsumed = true;

    manager.clearCompleted(true);
    expect(manager.getRecord(parentId)).toBeUndefined();
    expect(manager.getRecord(childId)).toBeUndefined();
  });
});

describe("AgentManager — newest-first list after a resume", () => {
  let manager: AgentManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(runAgent).mockReset();
    vi.mocked(resumeAgent).mockReset();
    vi.mocked(runAgent).mockImplementation(async () => ({ responseText: "ok", session: session(), aborted: false, steered: false }) as any);
    vi.mocked(resumeAgent).mockResolvedValue({ text: "again" } as any);
    manager = new AgentManager();
  });

  afterEach(() => {
    manager.dispose();
    vi.useRealTimers();
  });

  async function twoAgents() {
    const { record: a } = await manager.spawnAndWait(mockPi, mockCtx, "X", "a", { description: "A" });
    vi.advanceTimersByTime(5);
    const { record: b } = await manager.spawnAndWait(mockPi, mockCtx, "X", "b", { description: "B" });
    expect(manager.listAgents().map(r => r.id)).toEqual([b.id, a.id]);
    vi.advanceTimersByTime(5);
    return { a, b };
  }

  it("lists a foreground-resumed agent first", async () => {
    const { a, b } = await twoAgents();
    await manager.resume(a.id, "again");
    expect(manager.listAgents().map(r => r.id)).toEqual([a.id, b.id]);
  });

  it("lists a background-resumed agent first", async () => {
    const { a, b } = await twoAgents();
    await manager.resume(a.id, "again", undefined, { isBackground: true });
    expect(manager.listAgents().map(r => r.id)).toEqual([a.id, b.id]);
  });
});
