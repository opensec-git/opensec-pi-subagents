/**
 * The tool watchdog counts the time the process ran, not wall time (a paused container must not cost the agent its
 * running command), and a stopped call's output goes back to the agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hungToolPrompt, installToolTimeouts, setWatchdogTiming } from "../src/agent-runner.js";

const said = (text: string) => ({ content: [{ type: "text", text }] });

function eventSession() {
  const listeners = new Set<(e: any) => void>();
  const session: any = {
    agent: { beforeToolCall: undefined },
    subscribe(fn: (e: any) => void) { listeners.add(fn); return () => listeners.delete(fn); },
    abort: vi.fn(async () => {}),
  };
  const emit = (e: any) => { for (const l of listeners) l({ toolCallId: "c", toolName: "bash", ...e }); };
  return { session, emit };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.useRealTimers();
  setWatchdogTiming({ slackMs: 60_000, intervalMs: 5_000, escalateMs: 30_000 });
});

/** The process is frozen: wall time passes, no timer fires. */
const freeze = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("the watchdog and a frozen process", () => {
  it("a two-hour freeze during a 100 s command does not stop it; 160 s of running does", async () => {
    const { session, emit } = eventSession();
    const w = installToolTimeouts(session);
    emit({ type: "tool_execution_start", args: { timeout: 100 } });
    await vi.advanceTimersByTimeAsync(50_000);
    freeze(2 * 3600_000);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(session.abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.abort).toHaveBeenCalledOnce();
    // The time it names is running time too.
    expect(w.takeHung()?.seconds).toBeLessThan(175);
    w.dispose();
  });

  it("many short freezes during one call do not add up to a stop", async () => {
    const { session, emit } = eventSession();
    const w = installToolTimeouts(session);
    emit({ type: "tool_execution_start", args: { timeout: 60 } });
    for (let i = 0; i < 5; i++) { await vi.advanceTimersByTimeAsync(5_000); freeze(600_000); }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.abort).not.toHaveBeenCalled();
    w.dispose();
  });

  it("a call that starts right after a freeze is not charged for it, nor is the wait for a stopped one", async () => {
    const { session, emit } = eventSession();
    const w = installToolTimeouts(session);
    let stuck = false;
    void w.stuck.then(() => { stuck = true; });
    freeze(3600_000);
    emit({ type: "tool_execution_start", args: { timeout: 10 } });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(session.abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session.abort).toHaveBeenCalledOnce();
    freeze(3600_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stuck).toBe(false);
    w.dispose();
  });
});

describe("the output of a stopped call", () => {
  async function hang(end?: unknown) {
    const { session, emit } = eventSession();
    const w = installToolTimeouts(session);
    emit({ type: "tool_execution_start", args: { timeout: 10 } });
    emit({ type: "tool_execution_update", partialResult: said("EARLYPROOF") });
    await vi.advanceTimersByTimeAsync(80_000);
    if (end) emit({ type: "tool_execution_end", result: end, isError: true });
    const prompt = hungToolPrompt(w.takeHung()!);
    w.dispose();
    return prompt;
  }

  it("is said to be in the result above when the call returned it (bash)", async () => {
    const prompt = await hang(said("EARLYPROOF\n\nCommand aborted"));
    expect(prompt).toContain("What it printed up to then is in its result above");
    expect(prompt).not.toContain("EARLYPROOF");
  });

  it("is quoted when the result does not hold it, or never came", async () => {
    expect(await hang(said("Operation aborted"))).toContain("What it printed up to then:\n\nEARLYPROOF\n\n");
    expect(await hang()).toContain("EARLYPROOF");
  });

  it("only the end of a long one is quoted; none is said to be none", () => {
    const long = hungToolPrompt({ toolName: "x", seconds: 5, output: `START${"-".repeat(5000)}END` });
    expect(long).toContain("(the end of it)");
    expect(long).toContain("END");
    expect(long).not.toContain("START");
    expect(hungToolPrompt({ toolName: "x", seconds: 5 })).toContain("It had returned no output. Continue the task");
  });
});
