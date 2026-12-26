/**
 * headless-hold.ts — keep a headless (`pi -p` / JSON) parent's run open while
 * its background agents work, and hand each completion to it as it lands.
 *
 * In print mode pi exits once the main agent ends its turn: background agents
 * still running are stopped at `session_shutdown` and their notifications,
 * which in the TUI would start a new turn, never arrive. The hold waits at the
 * run's `agent_before_settle` boundary. As soon as a completion is in the
 * outbox (debounced by the outbox's own window so near-simultaneous ones share
 * a turn) it takes it and returns it as an entry that continues the run; the
 * model reacts in a turn of its own while the remaining agents keep working,
 * and the next settle holds again. A message another extension queued for the
 * parent (pi's pending messages) also ends the hold, so pi continues with it.
 *
 * Merged from the OpenSec scan runtime's `headless-hold.ts` extension. That
 * extension held at the same boundary but could only see a notice once pi
 * delivered it, and the outbox delivers on the parent's turn or run end —
 * which never comes while the hold blocks the settle — so finished agents'
 * notices waited until every agent had ended. Upstream pi-subagents 0.26.3
 * (#452) drains inside the extension but waits for all background work before
 * delivering anything; this delivers each completion as it lands instead.
 *
 * The safety valve counts only time this process ran: a cgroup-frozen
 * container (a peak-hours pause, a disk guard) stops the process while the
 * wall clock runs on, and a poll that returns far later than it slept counts
 * as one poll.
 *
 * While the hold applies, a bash call of the MAIN session that does nothing but
 * sleep for a long time, or polls for what the user's own pattern names, is
 * refused, and the reason says the run is held, not ended, when the agent ends
 * its turn. Subagent sessions and the TUI are never refused.
 *
 * Configuration (environment; the `VAB_*` names are the scan runtime's and
 * keep working):
 *   PI_SUBAGENTS_HOLD                     "0"/"off" disables the hold and the refusal (default on)
 *   PI_SUBAGENTS_HOLD_POLL_MS             VAB_HOLD_POLL_MS               poll interval (5000)
 *   PI_SUBAGENTS_HOLD_GRACE_MS            VAB_HOLD_GRACE_MS              wait for a last notice after the last agent ended (45000)
 *   PI_SUBAGENTS_HOLD_MAX_MS              VAB_HOLD_MAX_MS                safety valve, unfrozen time (6 h)
 *   PI_SUBAGENTS_HOLD_FREEZE_SLACK_MS     VAB_HOLD_FREEZE_SLACK_MS       a poll this late was frozen (30000)
 *   PI_SUBAGENTS_MAIN_WAIT_LIMIT_SECONDS  VAB_MAIN_WAIT_LIMIT_SECONDS    longest single wait allowed (60)
 *   PI_SUBAGENTS_MAIN_TURN_WAIT_LIMIT_SECONDS VAB_MAIN_TURN_WAIT_LIMIT_SECONDS waits that poll may add up to between notices (120)
 *   PI_SUBAGENTS_HOLD_POLL_PATTERN        a regex: commands matching it count as polling for subagents (default: none)
 *   PI_SUBAGENTS_HOLD_WAITFOR_PATTERN     a regex: a wait-for.cjs call matching it is refused (default: the poll pattern)
 *   PI_SUBAGENTS_HOLD_REFUSAL_HINT        text appended to the refusal reason (default: none)
 */

const num = (names: string[], fallback: number): number => {
  for (const name of names) {
    const raw = process.env[name];
    if (raw !== undefined && raw !== "" && Number.isFinite(Number(raw))) return Number(raw);
  }
  return fallback;
};

export interface HoldConfig {
  enabled: boolean;
  pollMs: number;
  graceMs: number;
  maxHoldMs: number;
  freezeSlackMs: number;
  waitLimitS: number;
  turnWaitLimitS: number;
  pollPattern?: RegExp;
  /** What a wait-for helper may not wait on (polling for a subagent); defaults to `pollPattern`. */
  waitForPattern?: RegExp;
  refusalHint?: string;
}

export function readHoldConfig(): HoldConfig {
  const flag = (process.env.PI_SUBAGENTS_HOLD ?? "").trim().toLowerCase();
  const regex = (name: string): RegExp | undefined => {
    const raw = process.env[name];
    if (!raw) return undefined;
    try {
      return new RegExp(raw);
    } catch {
      process.stderr.write(`[pi-subagents] ${name} is not a valid regex; ignored\n`);
      return undefined;
    }
  };
  const pollPattern = regex("PI_SUBAGENTS_HOLD_POLL_PATTERN");
  return {
    enabled: !(flag === "0" || flag === "off" || flag === "false"),
    pollMs: num(["PI_SUBAGENTS_HOLD_POLL_MS", "VAB_HOLD_POLL_MS"], 5_000),
    graceMs: num(["PI_SUBAGENTS_HOLD_GRACE_MS", "VAB_HOLD_GRACE_MS"], 45_000),
    maxHoldMs: num(["PI_SUBAGENTS_HOLD_MAX_MS", "VAB_HOLD_MAX_MS"], 6 * 60 * 60 * 1000),
    freezeSlackMs: num(["PI_SUBAGENTS_HOLD_FREEZE_SLACK_MS", "VAB_HOLD_FREEZE_SLACK_MS"], 30_000),
    waitLimitS: num(["PI_SUBAGENTS_MAIN_WAIT_LIMIT_SECONDS", "VAB_MAIN_WAIT_LIMIT_SECONDS"], 60),
    turnWaitLimitS: num(["PI_SUBAGENTS_MAIN_TURN_WAIT_LIMIT_SECONDS", "VAB_MAIN_TURN_WAIT_LIMIT_SECONDS"], 120),
    pollPattern,
    waitForPattern: regex("PI_SUBAGENTS_HOLD_WAITFOR_PATTERN") ?? pollPattern,
    refusalHint: process.env.PI_SUBAGENTS_HOLD_REFUSAL_HINT || undefined,
  };
}

/**
 * Time the process ran since creation, not wall time: each step is capped at
 * the poll interval plus a slack, so a frozen stretch counts as one poll.
 */
export function runClock(pollMs: number, slackMs: number, now: () => number = Date.now) {
  let last = now();
  let ran = 0;
  let frozen = 0;
  return {
    tick() {
      const t = now();
      const step = Math.max(0, t - last);
      last = t;
      const counted = Math.min(step, pollMs + slackMs);
      ran += counted;
      frozen += step - counted;
      return ran;
    },
    get ran() {
      return ran;
    },
    get frozen() {
      return frozen;
    },
  };
}

const UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

const seconds = (n: string, unit: string): number => (/^inf/i.test(n) ? Infinity : Number(n) * UNIT[unit]);

/** Seconds of a standalone delay, optionally followed by a literal marker; 0 for a command that does work. */
function idleSeconds(command: string): number {
  const match = /^(?:\/(?:usr\/)?bin\/)?sleep[ \t]+(\d*\.?\d+|inf(?:inity)?)([smhd]?)(?:[ \t]*(?:;|&&)[ \t]*echo[ \t]+[\w.-]+)?;?$/.exec(command.trim());
  return match ? seconds(match[1], match[2]) : 0;
}

/** A standalone delay. Leave commands that do work alone. */
export function isIdleSleep(command: string): boolean {
  return idleSeconds(command) > 0;
}

/**
 * Seconds a command that polls what the user's poll pattern names waits: the
 * sum of its sleeps, without limit in a loop or for a follow. 0 when it only looks.
 */
function pollSeconds(command: string): number {
  const sleeps = [...command.matchAll(/\bsleep\s+(\S+)/g)];
  if (/\bwatch\s|\btail\b[^\n|;&]*\s-(?:-follow\b|[A-Za-z]*[fF])/.test(command)) return Infinity;
  if (sleeps.length > 0 && /\b(?:while|until|for)\b/.test(command)) return Infinity;
  return sleeps.reduce((total, [, arg]) => {
    const n = /^(\d*\.?\d+|inf(?:inity)?)([smhd]?)(?=$|[;&|)'"])/.exec(arg);
    return total + (n ? seconds(n[1], n[2]) : Infinity);
  }, 0);
}

/**
 * Whether a main-session bash command must be refused while agents run, and
 * why: a standalone delay of `waitLimitS` or more, or polling for what the
 * user's own patterns name. Everything else may be work, however long it waits.
 * `waited` is the seconds of allowed polling waits since the last notice.
 */
export function refusal(
  cmd: string,
  waited: number,
  running: number,
  cfg: HoldConfig,
): { refuse: false; addWaited: number } | { refuse: true; reason: string; log: string } {
  const waitFor = cfg.waitForPattern;
  const helper = waitFor !== undefined && [...cmd.matchAll(/wait-for\.cjs[^\n;|&]*/g)].some((m) => waitFor.test(m[0]));
  const polled = helper ? Infinity : cfg.pollPattern?.test(cmd) ? pollSeconds(cmd) : 0;
  const wait = Math.max(polled, idleSeconds(cmd));
  if (wait < cfg.waitLimitS && (polled === 0 || waited + polled < cfg.turnWaitLimitS)) return { refuse: false, addWaited: polled };
  const what =
    wait === Infinity
      ? "an unbounded wait"
      : wait < cfg.waitLimitS
        ? `${Math.round(waited + wait)} s of sleep since the last subagent notice`
        : `${wait} s of sleep`;
  return {
    refuse: true,
    log: `[headless-hold] refused ${what} in the main session (${running} subagents running)\n`,
    reason:
      `Not run: ${running} background subagents are running, so do not wait in a command (${what}). If nothing else ` +
      "is left to do now, end your turn: this run is held, not ended, while subagents run, and the next subagent " +
      `notice starts your next turn with its result.${cfg.refusalHint ? ` ${cfg.refusalHint}` : ""}`,
  };
}
