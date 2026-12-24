/**
 * process-identity.ts — which Pi process wrote a `subagents:running` entry, and whether that process still runs.
 *
 * A session can be open in two Pi processes at once (`pi -c` in a second terminal, or a resume started while the
 * first process still runs). The second one must not take the first one's running agents for crashed: it would record
 * them as stopped and tell its model to resume them, and two processes would then run the same agent on the same
 * session file. A process is identified by host, pid and start time; the start time tells a live process from a later
 * one that reused the pid.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

export interface ProcessIdentity {
  host: string;
  pid: number;
  /** Start time, epoch milliseconds, or null where the platform does not show it. */
  start: number | null;
}

/** Linux clock ticks per second (USER_HZ): 100 on every build Pi runs on. */
const TICKS = 100;

let bootMs: number | null | undefined;
function linuxBootMs(): number | null {
  if (bootMs !== undefined) return bootMs;
  try {
    const m = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    bootMs = m ? Number(m[1]) * 1000 : null;
  } catch {
    bootMs = null;
  }
  return bootMs;
}

/** A process's start time (epoch ms) and whether it is a zombie; undefined when it does not exist. */
export function processState(pid: number): { start: number | null; zombie: boolean } | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === "linux") {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return undefined;
    }
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const boot = linuxBootMs();
    // rest[0] is field 3 (state); field 22 (starttime, ticks since boot) is rest[19].
    const ticks = Number(rest[19]);
    return { start: boot !== null && Number.isFinite(ticks) ? boot + Math.round((ticks * 1000) / TICKS) : null, zombie: rest[0] === "Z" };
  }
  if (process.platform === "darwin") {
    // Avoid spawning ps for each record left by a dead writer. Live PIDs
    // still need the zombie and start-time checks, even on permission errors.
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return undefined;
    }
    const r = spawnSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8" });
    const line = (r.stdout ?? "").trim();
    if (!line) return undefined;
    const [stat, ...when] = line.split(/\s+/);
    const start = Date.parse(when.join(" "));
    return { start: Number.isFinite(start) ? start : null, zombie: (stat ?? "").startsWith("Z") };
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return undefined;
  }
  return { start: null, zombie: false };
}

let self: ProcessIdentity | undefined;
/**
 * This process. On macOS its start time comes from the process's own uptime, floored to the second as `ps -o lstart`
 * shows it to the other processes that check it (isOtherLiveProcess() allows a second either way): running `ps` here
 * blocked Pi's event loop for 10-180 ms at the first subagent of a session, while the others were starting.
 */
export function selfIdentity(): ProcessIdentity {
  self ??= {
    host: hostname(),
    pid: process.pid,
    start:
      process.platform === "darwin"
        ? Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000
        : (processState(process.pid)?.start ?? null),
  };
  return self;
}

/**
 * Whether `writer` names another Pi process that is still running on this host. False for an entry without one (written
 * before 0.20.12), for another host (it cannot be checked from here), for this process, for a zombie, and for a live
 * process whose start time shows it reused the pid.
 */
export function isOtherLiveProcess(writer: unknown): boolean {
  const w = writer as Partial<ProcessIdentity> | null | undefined;
  if (!w || typeof w.pid !== "number" || typeof w.host !== "string") return false;
  const me = selfIdentity();
  if (w.host !== me.host) return false;
  if (w.pid === me.pid && w.start === me.start) return false;
  const now = processState(w.pid);
  if (!now || now.zombie) return false;
  if (typeof w.start === "number" && now.start !== null && Math.abs(now.start - w.start) > 1000) return false;
  return true;
}
