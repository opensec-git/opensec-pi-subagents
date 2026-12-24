import { readFileSync } from "node:fs";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import { agentCall, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 45_000 });
let run: PrintModeRun | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
});
afterEach(async () => {
  vi.useRealTimers();
  await run?.dispose();
  run = undefined;
});

function registry() {
  return (globalThis as Record<symbol, AgentManager>)[Symbol.for("pi-subagents:manager")];
}
function ageOut(id: string) {
  registry().getRecord(id)!.completedAt = Date.now() - 11 * 60_000;
  vi.advanceTimersByTime(60_000);
}

for (const evict of [false, true]) {
  it(`foreground resume appends to transcript, evict=${evict}`, async () => {
    let file = "";
    let phase = 0;
    let id = "";
    run = await runPrintMode({
      live: false,
      prompt: "review",
      respond(ctx) {
        if (!ctx.tools?.some((t) => t.name === "Agent")) return phase === 1 ? "FIRST-ANSWER" : "SECOND-ANSWER";
        if (++phase === 1)
          return agentCall({ name: "probe", prompt: "first", description: "task", run_in_background: false });
        if (phase === 2) {
          const record = registry().getRecord("probe")!;
          file = record.outputFile!;
          id = record.id;
          if (evict) ageOut(id);
          return agentCall({ resume: id, prompt: "second", description: "resume", run_in_background: false });
        }
        return "done";
      },
    });
    expect(registry().getRecord(id)?.result).toBe("SECOND-ANSWER");
    expect(readFileSync(file, "utf8")).toContain("FIRST-ANSWER");
    expect(readFileSync(file, "utf8")).toContain("SECOND-ANSWER");
  });

  it(`one-run override keeps the first run's turn limit for the next resume, evict=${evict}`, async () => {
    let phase = 0;
    let id = "";
    let turns = 0;
    run = await runPrintMode({
      live: false,
      prompt: "review",
      maxModelCalls: 32,
      respond(ctx) {
        if (!ctx.tools?.some((t) => t.name === "Agent")) {
          if (phase < 3) return "ok";
          return ++turns <= 7 ? fauxToolCall("ls", { path: "." }) : "THIRD-DONE";
        }
        if (++phase === 1)
          return agentCall({ name: "probe", prompt: "first", description: "task", max_turns: 10, run_in_background: false });
        if (phase === 2) {
          id = registry().getRecord("probe")!.id;
          if (evict) ageOut(id);
          return agentCall({ resume: id, prompt: "second", description: "resume", max_turns: 1, run_in_background: false });
        }
        if (phase === 3) return agentCall({ resume: id, prompt: "third", description: "resume", run_in_background: false });
        return "done";
      },
    });
    const rec = registry().getRecord(id)!;
    expect({ turns, status: rec.status, maxTurns: rec.maxTurns, result: rec.result }).toEqual({
      turns: 8,
      status: "completed",
      maxTurns: 10,
      result: "THIRD-DONE",
    });
  });
}
