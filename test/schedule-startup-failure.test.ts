/**
 * A scheduled run whose worktree cannot be made, against the real AgentManager.
 *
 * A failed startup deletes the manager's startup entry and the record, so
 * `awaitStartup` has to be taken in the same tick as `spawn()`. Taken after
 * the store's "running" write, which waits while another process holds the
 * lock, it found nothing to wait on and the run was recorded as a success.
 */
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async (orig) => ({ ...(await orig<object>()), runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual<typeof import("../src/worktree.js")>("../src/worktree.js");
  // Not a git repo: an async failure, as in production.
  return { ...actual, createWorktree: vi.fn(async () => { await new Promise(r => setTimeout(r, 5)); return undefined; }) };
});

import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";
import { ctx } from "./helpers/boot-extension.js";

describe("scheduled run whose worktree startup fails", () => {
  let dir: string;
  let manager: AgentManager;
  let sched: SubagentScheduler;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sched-startup-"));
    registerAgents(new Map());
    vi.mocked(runAgent).mockReset();
    manager = new AgentManager();
    sched = new SubagentScheduler();
  });

  afterEach(() => {
    sched.stop();
    manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  async function fire(holdLockMs: number) {
    const path = join(dir, "s.json");
    const store = new ScheduleStore(path);
    const events: { type: string; error?: string }[] = [];
    const pi = { events: { emit: (_c: string, e: { type: string }) => events.push(e) } } as any;
    sched.start(pi, ctx() as any, manager, store);
    const job = sched.addJob({
      name: "j", description: "d", schedule: "1h", subagent_type: "general-purpose", prompt: "p", isolation: "worktree",
    });
    if (holdLockMs > 0) {
      // Another live process holds the store lock for a moment.
      writeFileSync(`${path}.lock`, String(process.ppid));
      setTimeout(() => unlinkSync(`${path}.lock`), holdLockMs);
    }
    await (sched as any).executeJob(job.id);
    await vi.waitFor(() => expect(store.get(job.id)?.runCount).toBe(1), { timeout: 3_000 });
    expect(runAgent).not.toHaveBeenCalled();
    return { job: store.get(job.id), events };
  }

  it("is recorded as an error, with an error event, when the store lock is free", async () => {
    const { job, events } = await fire(0);
    expect(job?.lastStatus).toBe("error");
    expect(events).toContainEqual(expect.objectContaining({ type: "error", error: expect.stringMatching(/worktree/) }));
  });

  it("is recorded as an error, with an error event, when the running write waits on the lock", async () => {
    const { job, events } = await fire(150);
    expect(job?.lastStatus).toBe("error");
    expect(events).toContainEqual(expect.objectContaining({ type: "error", error: expect.stringMatching(/worktree/) }));
  });
});
