/**
 * headless-hold.test.ts — the headless (`pi -p`) hold merged from the OpenSec
 * scan runtime's headless-hold extension.
 *
 * Unit: the command-wait parser, the refusal policy and the frozen-time clock.
 * Wiring, through the real extension: the run's last boundary hands over each
 * completion as it lands — while other agents still run — instead of waiting
 * for every agent (the stall the runtime extension had: the outbox only sends
 * at the parent's turn or run end, which never comes while the settle is held);
 * nothing running settles at once; the TUI and a disabled hold never hold; the
 * safety valve gives up; a long main-session sleep is refused only while agents
 * run in print mode.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import { type HoldConfig, isIdleSleep, readHoldConfig, refusal, runClock } from "../src/headless-hold.js";
import subagentsExtension from "../src/index.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

describe("idle sleeps", () => {
  it.each(["sleep 20", "sleep 20; echo waited", "/bin/sleep 1s && echo done"])("recognizes %s", cmd => {
    expect(isIdleSleep(cmd)).toBe(true);
  });

  it.each(["sleep 0", "sleep 2 && make test", "sleep 2; curl localhost", "sleep 1; echo ok > flag",
    "sleep 1; echo $(date)", "sleep 1 &", "echo sleep 20"])("preserves %s", cmd => {
    expect(isIdleSleep(cmd)).toBe(false);
  });
});

const CFG: HoldConfig = {
  enabled: true, pollMs: 5000, graceMs: 45000, maxHoldMs: 6 * 3600_000, freezeSlackMs: 30000,
  waitLimitS: 60, turnWaitLimitS: 120,
};

describe("refusal", () => {
  it("allows short waits and refuses long or unbounded ones", () => {
    expect(refusal("sleep 30", 0, 3, CFG)).toEqual({ refuse: false, addWaited: 0 });
    const long = refusal("sleep 300", 0, 3, CFG);
    expect(long.refuse).toBe(true);
    if (long.refuse) {
      expect(long.reason).toContain("Not run: 3 background subagents are running");
      expect(long.reason).toContain("300 s of sleep");
    }
    for (const cmd of ["sleep 5m", "/bin/sleep 2h", "sleep infinity", "sleep 90; echo waited"]) {
      expect(refusal(cmd, 0, 1, CFG).refuse, cmd).toBe(true);
    }
  });

  it.each([
    "gh run watch 123",
    "until curl -sf localhost:3000/health; do sleep 1; done",
    "npm start & for i in {1..30}; do curl -s localhost:3000 && break; sleep 5; done",
    "sed -i '' 's/OLD/setTimeout(fn, 90000)/' src/app.js",
    "sleep 90 && make test",
    "node -e \"setTimeout(() => {}, 120000)\"",
    "timeout 120 tail -f server.log",
    "python3 - <<EOF\nimport time\ntime.sleep(90)\nEOF",
  ])("lets work run, however long it waits: %s", (cmd) => {
    expect(refusal(cmd, 500, 3, { ...CFG, pollPattern: /audit-state\.cjs/ })).toEqual({ refuse: false, addWaited: 0 });
  });

  it("adds up short polling waits only for commands the poll pattern names", () => {
    const cfg = { ...CFG, pollPattern: /audit-state\.cjs/ };
    const first = refusal("sleep 50; node audit-state.cjs status run-1", 0, 2, cfg);
    expect(first).toEqual({ refuse: false, addWaited: 50 });
    const second = refusal("sleep 50; node audit-state.cjs status run-1", 100, 2, cfg);
    expect(second.refuse).toBe(true);
    // Not polling: short sleeps in the main's own work never add up.
    expect(refusal("sleep 50; make test", 100, 2, cfg)).toEqual({ refuse: false, addWaited: 0 });
  });

  it("refuses an unbounded wait for what the poll pattern names, and lets a look at it through", () => {
    const cfg = { ...CFG, pollPattern: /agents\// };
    for (const cmd of ["while ! test -f run/agents/a.json; do sleep 5; done", "tail -f run/agents/a.log", "watch -n 2 ls run/agents/"]) {
      expect(refusal(cmd, 0, 1, cfg).refuse, cmd).toBe(true);
    }
    expect(refusal("cat run/agents/a.json", 500, 1, cfg)).toEqual({ refuse: false, addWaited: 0 });
  });

  it("refuses a wait-for helper only on what its pattern names", () => {
    const cfg = { ...CFG, waitForPattern: /candidates\.json|agents\// };
    expect(refusal("node wait-for.cjs run-1/agents/w1-h01/result.json", 0, 1, cfg).refuse).toBe(true);
    expect(refusal("node wait-for.cjs http://localhost:8080/health", 0, 1, cfg).refuse).toBe(false);
    expect(refusal("node wait-for.cjs run-1/agents/w1-h01/result.json", 0, 1, CFG).refuse).toBe(false);
  });

  it("appends the configured hint to the reason", () => {
    const r = refusal("sleep 999", 0, 1, { ...CFG, refusalHint: "Then merge what returned." });
    expect(r.refuse && r.reason.endsWith("Then merge what returned.")).toBe(true);
  });
});

describe("runClock", () => {
  it("counts a frozen stretch as one poll", () => {
    let t = 0;
    const clock = runClock(5000, 30000, () => t);
    t += 5000;
    clock.tick();
    t += 4 * 3600_000; // a peak-hours freeze
    clock.tick();
    expect(clock.ran).toBe(5000 + 35000);
    expect(clock.frozen).toBe(4 * 3600_000 - 35000);
  });
});

describe("readHoldConfig", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("reads the scan runtime's VAB_* names and lets PI_SUBAGENTS_* win", () => {
    process.env.VAB_HOLD_MAX_MS = "1000";
    process.env.VAB_HOLD_POLL_MS = "250";
    process.env.PI_SUBAGENTS_HOLD_POLL_MS = "100";
    const cfg = readHoldConfig();
    expect(cfg.maxHoldMs).toBe(1000);
    expect(cfg.pollMs).toBe(100);
    expect(cfg.enabled).toBe(true);
    process.env.PI_SUBAGENTS_HOLD = "0";
    expect(readHoldConfig().enabled).toBe(false);
  });
});

// ---- wiring through the real extension ----

let booted: BootedPi | undefined;
let hermetic: Hermetic | undefined;
const savedEnv = { ...process.env };

afterEach(async () => {
  await booted?.lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  vi.mocked(runAgent).mockReset();
  process.env = { ...savedEnv };
});

async function boot(mode = "print", env: Record<string, string> = {}) {
  Object.assign(process.env, { PI_SUBAGENTS_HOLD_POLL_MS: "20", ...env });
  hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
  booted = makePi();
  subagentsExtension(booted.pi);
  // As in pi: at agent_before_settle the run is over, so ctx.signal is undefined and the outbox's own timer would
  // send a completion into pi's steer queue (which no extension can see) unless the hold keeps it.
  const parentCtx = ctx({ mode, hasPendingMessages: vi.fn(() => false) });
  Object.defineProperty(parentCtx, "signal", { get: () => undefined });
  await booted.lifecycle.get("session_start")({ type: "session_start" }, parentCtx);
  return { ...booted, parentCtx };
}

function controllableRuns() {
  const finishers = new Map<string, () => void>();
  vi.mocked(runAgent).mockImplementation((_c: any, _t: any, prompt: any) =>
    new Promise<any>(resolve => {
      finishers.set(prompt, () => resolve({
        responseText: `${prompt} done`, session: { dispose: vi.fn(), messages: [] }, aborted: false, steered: false,
      }));
    }) as any,
  );
  return { settle: (prompt: string) => finishers.get(prompt)!() };
}

const spawn = async (b: BootedPi, parentCtx: any, prompt: string) =>
  /Agent ID: (\S+)/.exec(textOf(await b.tools.get("Agent").execute(
    `call-${prompt}`,
    { prompt, description: prompt, subagent_type: "general-purpose", run_in_background: true },
    undefined, undefined, parentCtx,
  )))![1];

const settleBoundary = (b: BootedPi, parentCtx: any, extra: Record<string, unknown> = {}) =>
  b.lifecycle.get("agent_before_settle")(
    { type: "agent_before_settle", entries: [], continue: false, outcome: "completed", context: { pendingMessages: [] }, ...extra },
    parentCtx,
  );
const eventHandler = (b: BootedPi, name: string) => b.pi.events.on.mock.calls.find((c: any[]) => c[0] === name)?.[1];

describe("the hold at the run's last boundary", () => {
  it.each(["toolUse", "queued", "continuing", "tui"])("delivers a burst at turn end when Pi can use it immediately (%s)", async mode => {
    const runs = controllableRuns();
    const b = await boot(mode === "tui" ? "tui" : "json");
    for (const name of ["alpha", "beta", "gamma"]) await spawn(b, b.parentCtx, name);
    runs.settle("alpha");
    runs.settle("beta");
    await new Promise(resolve => setImmediate(resolve));
    const turn = await b.lifecycle.get("turn_end")({
      message: { role: "assistant", stopReason: mode === "toolUse" ? "toolUse" : "stop" },
      entries: [], continue: mode === "continuing", context: { pendingMessages: mode === "queued" ? [{ role: "user" }] : [] },
    }, b.parentCtx);
    expect(turn.entries).toHaveLength(1);
    expect(turn.entries[0].content).toContain("alpha done");
    expect(turn.entries[0].content).toContain("beta done");
    runs.settle("gamma");
  });

  it("batches a burst that landed during the parent's reply with a final result arriving just after it", async () => {
    const runs = controllableRuns();
    const b = await boot();
    for (const name of ["alpha", "beta", "gamma"]) await spawn(b, b.parentCtx, name);
    vi.useFakeTimers();
    try {
      runs.settle("alpha");
      runs.settle("beta");
      await vi.advanceTimersByTimeAsync(0);
      const turn = await b.lifecycle.get("turn_end")({
        message: { role: "assistant", stopReason: "stop" }, entries: [], continue: false, context: { pendingMessages: [] },
      }, b.parentCtx);
      expect(turn).toBeUndefined();
      const delivered = vi.fn();
      void settleBoundary(b, b.parentCtx).then(delivered);
      await vi.advanceTimersByTimeAsync(50);
      expect(delivered).not.toHaveBeenCalled();
      runs.settle("gamma");
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toHaveBeenCalledOnce();
      const { entries } = delivered.mock.calls[0][0];
      expect(entries).toHaveLength(1);
      for (const name of ["alpha", "beta", "gamma"]) expect(entries[0].content).toContain(`${name} done`);
      await vi.advanceTimersByTimeAsync(500);
      expect(b.pi.sendMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["before", "poll", "batch"] as const)("delivers the last answer without waiting for a timer (%s)", async phase => {
    const runs = controllableRuns();
    const b = await boot("print", { PI_SUBAGENTS_HOLD_POLL_MS: "500" });
    await spawn(b, b.parentCtx, "alpha");
    await spawn(b, b.parentCtx, "beta");
    vi.useFakeTimers();
    try {
      if (phase === "before") {
        runs.settle("alpha");
        runs.settle("beta");
        await vi.advanceTimersByTimeAsync(0);
      }
      const delivered = vi.fn();
      void settleBoundary(b, b.parentCtx).then(delivered);
      if (phase !== "before") {
        runs.settle("alpha");
        // A partial batch keeps the normal poll and coalescing window.
        await vi.advanceTimersByTimeAsync(phase === "poll" ? 400 : 600);
        expect(delivered).not.toHaveBeenCalled();
        runs.settle("beta");
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toHaveBeenCalledOnce();
      const { entries } = delivered.mock.calls[0][0];
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toContain("alpha done");
      expect(entries[0].content).toContain("beta done");
      await vi.advanceTimersByTimeAsync(1000);
      expect(b.pi.sendMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("yields to a queued shell notice for this session while the child keeps running", async () => {
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    const held = settleBoundary(b, b.parentCtx);
    const notify = eventHandler(b, "background-run:notice-queued");
    notify({ sessionId: "other" });
    const ended = vi.fn();
    void held.then(ended);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(ended).not.toHaveBeenCalled();
    notify({ sessionId: b.parentCtx.sessionManager.getSessionId() });
    expect(await held).toBeUndefined();
    runs.settle("alpha");
    await vi.waitFor(() => expect(b.pi.events.emit).toHaveBeenCalledWith("subagents:notice-queued", { sessionId: "s1" }));
    expect(b.pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(b.pi.sendMessage.mock.invocationCallOrder[0]).toBeLessThan(b.pi.events.emit.mock.invocationCallOrder.at(-1));
  });

  it("hands over a completion while another agent still runs (no wait for all)", async () => {
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    await spawn(b, b.parentCtx, "beta");

    const held = settleBoundary(b, b.parentCtx);
    let result: any;
    void held.then((r: any) => { result = r; });
    await new Promise(r => setTimeout(r, 100));
    expect(result).toBeUndefined(); // both running: held

    runs.settle("alpha");
    result = await held;
    expect(result.continue).toBe(true);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: "subagent-notification" });
    expect(result.entries[0].content).toContain("alpha done");
    expect(result.entries[0].content).not.toContain("beta done");
    // Taken, not also sent: the outbox does not deliver it a second time.
    expect(b.pi.sendMessage).not.toHaveBeenCalled();

    // The next settle holds again for beta and hands it over the same way.
    const next = settleBoundary(b, b.parentCtx);
    runs.settle("beta");
    const second: any = await next;
    expect(second.entries[0].content).toContain("beta done");
  });

  it("takes a completion that landed before the hold, before the outbox's timer sends it", async () => {
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    await spawn(b, b.parentCtx, "beta");
    runs.settle("alpha");
    await new Promise(r => setImmediate(r)); // alpha is in the outbox, its send timer armed (the parent is idle)
    const result: any = await settleBoundary(b, b.parentCtx);
    expect(result.entries[0].content).toContain("alpha done");
    await new Promise(r => setTimeout(r, 400)); // well past the outbox window
    expect(b.pi.sendMessage).not.toHaveBeenCalled();
    runs.settle("beta");
  });

  it("does not hold when the run already continues or messages are queued", async () => {
    controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    expect(await settleBoundary(b, b.parentCtx, { continue: true })).toBeUndefined();
    expect(await settleBoundary(b, b.parentCtx, { context: { pendingMessages: [{ role: "custom" }] } })).toBeUndefined();
  });

  it("ends the hold when pi-second-opinion queues its held notice", async () => {
    controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    const held = settleBoundary(b, b.parentCtx);
    await new Promise(r => setTimeout(r, 60));
    eventHandler(b, "second-opinion:subagent-held")({ sessionId: "child" });
    expect(await held).toBeUndefined();
  });

  it("keeps an earlier handler's entries and still holds for the notice", async () => {
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    const earlier = { type: "custom", customType: "other-ext", data: {} };
    const held = settleBoundary(b, b.parentCtx, { entries: [earlier] });
    runs.settle("alpha");
    const result: any = await held;
    expect(result.continue).toBe(true);
    expect(result.entries[0]).toBe(earlier);
    expect(result.entries[1].content).toContain("alpha done");
  });

  it("is not woken later by a second-opinion event that fired outside a hold", async () => {
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    eventHandler(b, "second-opinion:subagent-held")({ sessionId: "child" });
    const held = settleBoundary(b, b.parentCtx);
    let done = false;
    void held.then(() => { done = true; });
    await new Promise(r => setTimeout(r, 120));
    expect(done).toBe(false);
    runs.settle("alpha");
    expect(((await held) as any).entries[0].content).toContain("alpha done");
  });

  it("settles at once when no background agent runs", async () => {
    const b = await boot();
    expect(await settleBoundary(b, b.parentCtx)).toBeUndefined();
  });

  it("lets pi continue with a message another extension queued", async () => {
    controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    b.parentCtx.hasPendingMessages = vi.fn(() => true);
    expect(await settleBoundary(b, b.parentCtx)).toBeUndefined();
  });

  it("never holds in the TUI or RPC mode, or when switched off", async () => {
    controllableRuns();
    let b = await boot("tui");
    await spawn(b, b.parentCtx, "alpha");
    expect(await settleBoundary(b, b.parentCtx)).toBeUndefined();
    b.parentCtx.mode = "rpc";
    expect(await settleBoundary(b, b.parentCtx)).toBeUndefined();
    await b.lifecycle.get("session_shutdown")?.();
    delete (globalThis as any)[MANAGER_KEY];
    hermetic?.restore();

    b = await boot("print", { PI_SUBAGENTS_HOLD: "0" });
    await spawn(b, b.parentCtx, "beta");
    expect(await settleBoundary(b, b.parentCtx)).toBeUndefined();
  });

  it("gives up after the safety valve with agents still running", async () => {
    controllableRuns();
    const b = await boot("print", { PI_SUBAGENTS_HOLD_MAX_MS: "150" });
    await spawn(b, b.parentCtx, "alpha");
    const started = Date.now();
    expect(await settleBoundary(b, b.parentCtx)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("the main-session wait refusal", () => {
  const bash = (b: BootedPi, parentCtx: any, command: string) =>
    b.lifecycle.get("tool_call")({ toolName: "bash", input: { command } }, parentCtx);

  it("refuses a long sleep only while agents run in print mode", async () => {
    const runs = controllableRuns();
    const b = await boot("print", { PI_SUBAGENTS_HOLD_REFUSAL_HINT: "Then merge what returned." });
    expect(bash(b, b.parentCtx, "sleep 600")).toBeUndefined(); // nothing runs yet
    await spawn(b, b.parentCtx, "alpha");
    const refused = bash(b, b.parentCtx, "sleep 600");
    expect(refused).toMatchObject({ block: true, terminate: true });
    expect(refused.reason).toContain("Then merge what returned.");
    expect(bash(b, b.parentCtx, "sleep 5")).toBeUndefined();
    runs.settle("alpha");
  });

  it("skips an idle delay only while a report awaits delivery in the headless parent", async () => {
    const runs = controllableRuns();
    const b = await boot("json");
    const cmd = "sleep 20; echo waited";
    await spawn(b, b.parentCtx, "alpha");
    expect(bash(b, b.parentCtx, cmd)).toBeUndefined();
    runs.settle("alpha");
    await new Promise(resolve => setImmediate(resolve));
    expect(bash(b, b.parentCtx, cmd)).toMatchObject({ block: true, terminate: true });
    expect(bash(b, b.parentCtx, "sleep 2 && make test")).toBeUndefined();
    for (const mode of ["tui", "rpc"]) expect(bash(b, ctx({ mode }), cmd)).toBeUndefined();
    expect(bash(b, ctx({ mode: "print", sessionManager: { getHeader: () => ({ parentSession: "parent" }) } }), cmd)).toBeUndefined();
    b.lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" } });
    expect(b.pi.sendMessage).toHaveBeenCalledOnce();
    expect(bash(b, b.parentCtx, cmd)).toBeUndefined();
  });

  it("never refuses in the TUI", async () => {
    controllableRuns();
    const b = await boot("tui");
    await spawn(b, b.parentCtx, "alpha");
    expect(bash(b, b.parentCtx, "sleep 600")).toBeUndefined();
  });
});

describe("get_subagent_result wait under the hold", () => {
  const read = (b: BootedPi, parentCtx: any, agent_id: string) =>
    b.tools.get("get_subagent_result").execute("r", { agent_id, wait: true }, undefined, undefined, parentCtx);

  it("returns at once for a headless lead instead of blocking on one agent while others run", async () => {
    const runs = controllableRuns();
    const b = await boot();
    const id = await spawn(b, b.parentCtx, "alpha");
    await spawn(b, b.parentCtx, "beta");
    const started = Date.now();
    const text = textOf(await read(b, b.parentCtx, id));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(text).toContain("still running");
    expect(text).toContain("end your turn");
    runs.settle("alpha");
    runs.settle("beta");
  });

  it("still waits when it is the only agent running (nothing else to merge)", async () => {
    const runs = controllableRuns();
    const b = await boot();
    const id = await spawn(b, b.parentCtx, "alpha");
    const pending = read(b, b.parentCtx, id);
    setTimeout(() => runs.settle("alpha"), 50);
    expect(textOf(await pending)).toContain("alpha done");
  });

  it("still waits in the TUI", async () => {
    const runs = controllableRuns();
    const b = await boot("tui");
    const id = await spawn(b, b.parentCtx, "alpha");
    let done = false;
    const pending = read(b, b.parentCtx, id).then((r: any) => { done = true; return r; });
    await new Promise(r => setTimeout(r, 100));
    expect(done).toBe(false);
    runs.settle("alpha");
    expect(textOf(await pending)).toContain("alpha done");
  });
});
