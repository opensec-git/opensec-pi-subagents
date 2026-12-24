import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentManager, managerServices } from "../src/agent-manager.js";
import type { RunResult } from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));

const pi = {} as ExtensionAPI;
const ctx = (owner: string) =>
  ({
    cwd: process.cwd(),
    sessionManager: { getSessionFile: () => owner },
  }) as unknown as ExtensionContext;
let m: AgentManager;
let release: () => void;
const resumeCall = vi.fn(async () => ({ text: "done" }));

beforeEach(() => {
  m = new AgentManager(undefined, 1);
  resumeCall.mockClear();
  m.useServices({
    ...managerServices(),
    sessionFileProblem: () => undefined,
    runAgent: async (_ctx, _type, prompt, options): Promise<RunResult> => {
      const session = { messages: [] } as unknown as AgentSession;
      await Promise.resolve();
      options.onSessionCreated?.(session);
      if (prompt === "hold")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return { responseText: "ok", session, aborted: false, steered: false };
    },
    resumeAgent: resumeCall,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await m.dispose();
});

async function blockBackgroundPool() {
  m.setVisibleOwner("A");
  const id = m.spawn(pi, ctx("A"), "Explore", "hold", { description: "A", isBackground: true });
  await m.awaitStartup(id);
  expect(m.getRecord(id)?.status).toBe("running");
  m.setVisibleOwner("B");
}

it("waitForAll does not return while the visible session is queued behind another session", async () => {
  await blockBackgroundPool();
  const id = m.spawn(pi, ctx("B"), "Explore", "new", { description: "B", isBackground: true });
  expect(m.getRecord(id)?.status).toBe("queued");
  const barrier = m.waitForAll().then(() => ({ active: m.hasRunning(), status: m.getRecord(id)?.status }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  expect(await barrier).toEqual({ active: false, status: "completed" });
});

it("waitForAll yields to timers while a visible background resume waits behind a hidden run", async () => {
  const { id } = await m.spawnAndWait(pi, ctx("B"), "Explore", "seed", { description: "seed" });
  await blockBackgroundPool();
  const rec = await m.resume(id, "again", undefined, { isBackground: true });
  expect(rec?.status).toBe("queued");
  const visible = vi.spyOn(m, "isVisible");
  let turnRan = false;
  const finishHolder = release;
  setImmediate(() => {
    turnRan = true;
    finishHolder();
  });
  const barrier = m.waitForAll();
  // Bound this probe even when a stream of already-resolved promises starves the event loop.
  for (let n = 0; n < 512; n++) await Promise.resolve();
  const callsBeforeYield = visible.mock.calls.length;
  if (callsBeforeYield > 100) release();
  await barrier;
  expect({ turnRan, callsBeforeYield }).toEqual({ turnRan: true, callsBeforeYield: expect.any(Number) });
});

it("canceling a queued background resume leaves no restored checkout", async () => {
  const { id, record } = await m.spawnAndWait(pi, ctx("B"), "Explore", "seed", { description: "seed" });
  const path = process.cwd() + "/synthetic-checkout";
  record.worktree = { path, workPath: path, baseSha: "abc", branch: "fixture" };
  record.worktreeResult = { hasChanges: false };
  await blockBackgroundPool();
  let restored = false;
  m.useServices({
    ...managerServices(),
    isWorktreeIsolationEnabled: () => true,
    restoreWorktree: async () => {
      restored = true;
      return undefined;
    },
    cleanupWorktree: async () => {
      restored = false;
      return { hasChanges: false };
    },
    resumeAgent: resumeCall,
  });
  const resumed = await m.resume(id, "again", undefined, { isBackground: true });
  expect(resumed?.status).toBe("queued");
  expect(m.abort(id)).toBe(true);
  release();
  await m.awaitWorktreeCleanup(500);
  await m.dispose();
  expect(resumeCall).not.toHaveBeenCalled();
  expect(restored).toBe(false);
});

it("reopening a foreground agent invokes onRecord before onStarted for transcript setup", async () => {
  m.restoreTombstones([
    { id: "saved", type: "Explore", description: "old", sessionFile: "mock", completedAt: 1, handle: "explore" },
  ]);
  const events: string[] = [];
  const rec = await m.resume("saved", "resume", undefined, {
    pi,
    ctx: ctx("B"),
    isBackground: false,
    onRecord: (record) => {
      record.outputFile = "transcript";
      events.push("record");
    },
    onStarted: () => {
      events.push("started:" + m.getRecord("saved")?.outputFile);
    },
  });
  expect(rec?.status).toBe("completed");
  expect(events).toEqual(["record", "started:transcript"]);
});
