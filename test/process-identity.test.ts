import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { describe, expect, it } from "vitest";
import { isOtherLiveProcess, processState, selfIdentity } from "../src/process-identity.js";

describe("process identity", () => {
  it("names this process with a start time", () => {
    const me = selfIdentity();
    expect(me).toMatchObject({ host: hostname(), pid: process.pid });
    if (process.platform === "linux" || process.platform === "darwin") expect(typeof me.start).toBe("number");
  });

  it("this process's start time is the one another process reads for it, to the second", () => {
    const seen = processState(process.pid)?.start;
    if (seen == null) return;
    // (isOtherLiveProcess() takes starts up to a second apart as the same process.)
    expect(Math.abs((selfIdentity().start as number) - seen)).toBeLessThanOrEqual(1000);
  });

  it("another live process is alive; after it exits, or with a different start (pid reused), it is not", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const pid = child.pid as number;
    const writer = { host: hostname(), pid, start: processState(pid)?.start ?? null };
    expect(isOtherLiveProcess(writer)).toBe(true);
    if (writer.start !== null) expect(isOtherLiveProcess({ ...writer, start: writer.start - 60_000 })).toBe(false);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect(isOtherLiveProcess(writer)).toBe(false);
  });

  it("this process, another host, and entries without a writer are not another live process", () => {
    expect(isOtherLiveProcess(selfIdentity())).toBe(false);
    expect(isOtherLiveProcess({ host: `${hostname()}-elsewhere`, pid: process.ppid, start: null })).toBe(false);
    expect(isOtherLiveProcess(undefined)).toBe(false);
    expect(isOtherLiveProcess({ pid: process.ppid })).toBe(false);
  });
});
