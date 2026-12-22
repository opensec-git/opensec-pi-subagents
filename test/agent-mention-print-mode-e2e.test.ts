/**
 * agent-mention-print-mode-e2e.test.ts — an `@mention` prompt under print mode,
 * through real pi (faux model) with only the extension's own headless hold.
 *
 * `pi -p` reads a leading `@word` argument as a file to attach, but a prompt
 * piped on stdin, or one an SDK host passes to `session.prompt()`, reaches the
 * input hook as typed. The turn has to run there: a claimed (`handled`) prompt
 * starts no run, the hold never engages, and pi exits having printed nothing.
 */
import type { Context } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 60_000 });
const LIVE = /^(1|true|yes)$/i.test(process.env.PI_E2E_LIVE ?? "");

let run: PrintModeRun | undefined;
afterEach(async () => {
  await run?.dispose();
  run = undefined;
});

describe.skipIf(LIVE)("@mention under print mode", () => {
  it("runs the turn, and the mentioned agent's result reaches the printed answer", async () => {
    const respond = (ctx: Context) => {
      const isParent = (ctx.tools ?? []).some((t) => t.name === "Agent");
      const all = JSON.stringify(ctx.messages);
      if (!isParent) return all.includes("FIND_THE_MARKER") ? "MARKER_IS_IN_SRC_A" : "unexpected child prompt";
      const spawned = ctx.messages.some((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent");
      if (!spawned) {
        // The reminder is what tells the main model which agent the user meant.
        if (!all.includes('invoke the agent \\"Explore\\"')) return "no reminder";
        return agentCall({ subagent_type: "Explore", description: "find marker", prompt: "FIND_THE_MARKER", run_in_background: true }) as never;
      }
      return all.includes("MARKER_IS_IN_SRC_A") ? "Answer: MARKER_IS_IN_SRC_A" : "waiting";
    };

    run = await runPrintMode({ prompt: "@explore find the marker", respond, hold: "extension", maxModelCalls: 12 });

    expect(run.responseText).toContain("MARKER_IS_IN_SRC_A");
  });
});
