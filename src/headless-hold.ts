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
 * While the hold applies, a bash call of the MAIN session that would wait a
 * long time (a long `sleep`, a sleep loop, `tail -f`) is refused, and the
 * reason says the run is held, not ended, when the agent ends its turn.
 * Subagent sessions and the TUI are never refused.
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

// A sleep argument: a number with a unit, simple $(( )) arithmetic, or anything else (a variable, infinity): unknown.
function sleepArg(a: string): number {
  const arg = a.replace(/^["']|["']$/g, "");
  const n = /^(\d*\.?\d+)([smhd]?)$/.exec(arg);
  if (n) return Number(n[1]) * UNIT[n[2]];
  if (/^inf(inity)?$/i.test(arg)) return Infinity;
  const ar = /^\$\(\(\s*([\d\s+*\-/()]+)\)\)$/.exec(arg);
  if (ar) {
    try {
      // Digits, whitespace, + - * / ( ) only (the regex above): plain arithmetic.
      const v = Function(`"use strict"; return (${ar[1]});`)();
      if (typeof v === "number" && Number.isFinite(v)) return v;
    } catch {
      /* unknown */
    }
    return Infinity;
  }
  if (/^\$/.test(arg)) return Infinity; // a variable: a real sleep of unknown, possibly long, duration
  return 0; // a bare word after "sleep" is prose ("sleep on it", "sleep while"), not a duration
}

/** A standalone delay, optionally followed by a literal marker. Leave commands that do work alone. */
export function isIdleSleep(command: string): boolean {
  const match = /^(?:\/(?:usr\/)?bin\/)?sleep[ \t]+(\d*\.?\d+[smhd]?|inf(?:inity)?)(?:[ \t]*(?:;|&&)[ \t]*echo[ \t]+[\w.-]+)?;?$/.exec(command.trim());
  return !!match && sleepArg(match[1]) > 0;
}

/**
 * Seconds a shell command makes the caller wait (ported unchanged from the scan
 * runtime, reviewed 2026-11-20). Heredoc bodies that write a file and comments
 * are ignored, and so is a backgrounded `sleep N &`; `/bin/sleep`, `sleep
 * infinity`, `sleep $((..))`, Perl/Python sleeps and `tail -f` count; a
 * while/until loop that sleeps waits as long as its condition holds, a for loop
 * as many times as it iterates.
 */
export function waitSeconds(raw: string, waitForPattern?: RegExp): number {
  // A heredoc fed to an interpreter (python3 - <<EOF, node <<EOF, bash <<EOF) runs its body, so its sleeps count; one
  // that writes a file (cat > x <<EOF, tee x <<EOF) does not, so its body is dropped. The redirection `>` marks a write.
  let cmd = raw.replace(
    /([^\n]*?)<<-?\s*(['"]?)([A-Za-z_][\w-]*)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3[ \t]*(?=\n|$)/g,
    (_full, before: string, _q, _tag, _rest, body: string) => {
      const interp =
        /(?:^|[\s;&|(])(?:command\s+)?(python3?|node|deno|bash|sh|dash|zsh|perl|ruby|php)\b[^\n>]*$/.test(before) &&
        !/>/.test(before);
      return interp ? `${before}; ${body}` : `${before}<<stripped`;
    },
  );
  cmd = cmd.replace(/(^|[\s;&|])#[^\n]*/g, "$1");
  // Inert text: echo/printf arguments are printed, not run, and a search's arguments (grep, rg, ag, git grep or log)
  // are patterns, so a "sleep 900" inside them is not a wait.
  // The strip ends at a command or process substitution: $(sleep 900), `sleep 900` or <(tail -f x) inside them runs.
  cmd = cmd.replace(/(^|[\s;&|(`])(echo|printf|[ef]?grep|rg|ag|git\s+(?:grep|log))\b(?:[^\n;&|`$<>]|\$(?!\()|[<>](?!\())*/g, "$1$2");
  // A wait-for helper pointed at what the pattern names is polling for a subagent: unbounded. Any such call counts.
  if (waitForPattern) {
    for (const m of cmd.matchAll(/wait-for\.cjs[^\n;|&]*/g)) if (waitForPattern.test(m[0])) return Infinity;
  }
  // A real shell loop that sleeps (while/until … ; do … sleep …), not the words appearing in a string or a reason.
  if (
    /(?:^|[;&|(]|\bdo\b|\bthen\b)\s*(while|until)\b[\s\S]*?[;\n]\s*do\b[\s\S]*?\b(sleep|time\.sleep)\b/.test(cmd) ||
    /\bwatch\s+(-n\s*)?\d/.test(cmd)
  )
    return Infinity;
  let total = 0;
  const re = /(?:^|[\s;&|(`'"])(?:\/(?:usr\/)?bin\/)?sleep\s+(\$\(\([^)]*\)\)|"[^"]*"|'[^']*'|[^\s;&|)`'"]+)(\s*&(?!&))?/g;
  for (const m of cmd.matchAll(re)) if (!m[2]) total += sleepArg(m[1]);
  for (const m of cmd.matchAll(/(?:time\.sleep|\bsleep)\(\s*(\d+(?:\.\d+)?)\s*\)/g)) total += Number(m[1]);
  // Node timers (node -e "setTimeout(.., ms)", a Promise around it) and `read -t N`.
  for (const m of cmd.matchAll(/\bset(?:Timeout|Interval)\s*\([^;]*?,\s*(\d+(?:\.\d+)?)\s*\)/g))
    total += /setInterval/.test(m[0]) ? Infinity : Number(m[1]) / 1000;
  for (const m of cmd.matchAll(/(?:^|[\s;&|(])read\s+(?:-\w+\s+)*-t\s*(\d+(?:\.\d+)?)/g)) total += Number(m[1]);
  if (/\btail\b[^\n|;&]*?\s-(?:-follow\b|[A-Za-z]*[fF])/.test(cmd)) {
    const t = /\btimeout\s+(\d+)([smhd]?)\s+tail\b/.exec(cmd);
    total += t ? Number(t[1]) * UNIT[t[2]] : Infinity;
  }
  // A for loop that sleeps: its per-pass sleep (counted only inside its do…done body) times its passes (a word list,
  // {1..N} or $(seq ..)); unknown count: unbounded. Sleeps outside the loop keep their own total. Every such loop: a second loop after a first that does not sleep still counts.
  for (const loop of cmd.matchAll(/\bfor\s+\w+\s+in\s+([^;\n]*?)\s*[;\n]\s*do\b([\s\S]*?)\bdone\b/g)) {
    let body = 0;
    for (const m of loop[2].matchAll(re)) if (!m[2]) body += sleepArg(m[1]);
    for (const m of loop[2].matchAll(/(?:time\.sleep|\bsleep)\(\s*(\d+(?:\.\d+)?)\s*\)/g)) body += Number(m[1]);
    if (body > 0) {
      const list = loop[1].trim();
      const seq = /^\$\(seq\s+(?:(\d+)\s+)?(\d+)\)$/.exec(list) || /^\{(\d+)\.\.(\d+)\}$/.exec(list);
      const passes = seq
        ? Number(seq[2]) - Number(seq[1] ?? 1) + 1
        : /[$`]/.test(list)
          ? Infinity
          : list.split(/\s+/).filter(Boolean).length;
      total += body * (Math.max(passes, 1) - 1); // the body's own pass is already in total
    }
  }
  return total;
}

/**
 * Whether a main-session bash command must be refused while agents run, and
 * why. `waited` is the seconds of allowed polling waits since the last notice.
 */
export function refusal(
  cmd: string,
  waited: number,
  running: number,
  cfg: HoldConfig,
): { refuse: false; addWaited: number } | { refuse: true; reason: string; log: string } {
  const wait = waitSeconds(cmd, cfg.waitForPattern ?? cfg.pollPattern);
  if (wait <= 0) return { refuse: false, addWaited: 0 };
  // Short waits add up only in commands that look at what the poll pattern names (polling for subagents); short
  // sleeps inside the main's own PoC or build work never add up to a refusal.
  const polls = !!cfg.pollPattern?.test(cmd);
  if (wait < cfg.waitLimitS && (!polls || waited + wait < cfg.turnWaitLimitS)) {
    return { refuse: false, addWaited: polls ? wait : 0 };
  }
  const what =
    wait === Infinity
      ? "an unbounded wait (a sleep loop, tail -f, or polling for a subagent's result)"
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
