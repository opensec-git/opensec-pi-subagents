/**
 * headless-hold-print-mode-e2e.test.ts — the headless hold through real pi
 * (faux model), with no host patch: only the extension keeps the run open.
 *
 * Regression for the stall the scan runtime's external hold had (found in
 * review by reproducing it in real pi): a finished agent's notice must reach the
 * parent while another agent still runs, not after every agent has ended.
 */
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { agentCall, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 60_000 });
let run: PrintModeRun | undefined;
const savedPoll = process.env.PI_SUBAGENTS_HOLD_POLL_MS;
afterEach(async () => {
  await run?.dispose();
  run = undefined;
  if (savedPoll === undefined) delete process.env.PI_SUBAGENTS_HOLD_POLL_MS;
  else process.env.PI_SUBAGENTS_HOLD_POLL_MS = savedPoll;
});

it("delivers a workflow that finished during model generation instead of sleeping through the notice", async () => {
  const sessionManager = SessionManager.inMemory();
  // Keep this result late even when Pi catches short scripts at launch.
  let releaseChild!: () => void;
  const childGate = new Promise<void>(resolve => { releaseChild = resolve; });
  let turn = 0;
  run = await runPrintMode({
    prompt: "go", live: false, hold: "extension", sessionManager,
    respond: async ctx => {
      if (!ctx.tools?.some(tool => tool.name === "SubagentWorkflow")) {
        await childGate;
        return "ready";
      }
      if (++turn === 1) {
        return fauxToolCall("SubagentWorkflow", { script: 'export const meta = { name: "probe", description: "probe" }; await agent("probe"); return 17;' });
      }
      if (turn === 2) {
        releaseChild();
        await vi.waitFor(() => expect(sessionManager.getEntries().some(entry =>
          entry.type === "custom" && entry.customType === "subagents:workflow-run" &&
          (entry.data as { status: string }).status === "finished")).toBe(true), { timeout: 5000 });
        return fauxToolCall("bash", { command: "sleep 20; echo waited" });
      }
      const transcript = JSON.stringify(ctx.messages);
      return transcript.includes("Skipped idle wait") && transcript.includes("<result>17</result>") ? "received" : "missing";
    },
  });
  expect(run.responseText).toBe("received");
  expect(turn).toBe(3);
});

it("delivers alpha's notice to the parent while beta still runs", async () => {
  process.env.PI_SUBAGENTS_HOLD_POLL_MS = "100";
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const t0 = Date.now();
  let betaDoneAt = 0;
  const parentSaw: Array<{ t: number; alpha: boolean; beta: boolean }> = [];
  const respond = async (ctx: Context) => {
    const isParent = (ctx.tools ?? []).some((t) => t.name === "Agent");
    const all = JSON.stringify(ctx.messages);
    if (!isParent) {
      if (all.includes("BETA_TASK")) {
        await sleep(3000);
        betaDoneAt = Date.now() - t0;
        return "BETA_RESULT";
      }
      await sleep(300);
      return "ALPHA_RESULT";
    }
    const spawned = ctx.messages.some((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent");
    if (!spawned) {
      return [
        agentCall({ description: "alpha", prompt: "ALPHA_TASK", run_in_background: true }, { id: "c1" }),
        agentCall({ description: "beta", prompt: "BETA_TASK", run_in_background: true }, { id: "c2" }),
      ] as never;
    }
    parentSaw.push({ t: Date.now() - t0, alpha: all.includes("ALPHA_RESULT"), beta: all.includes("BETA_RESULT") });
    return "noted";
  };
  run = await runPrintMode({ prompt: "go", respond, hold: "extension", maxModelCalls: 20 });
  const firstAlpha = parentSaw.find((p) => p.alpha);
  expect(firstAlpha).toBeTruthy();
  expect(firstAlpha?.beta).toBe(false);
  expect(firstAlpha?.t).toBeLessThan(betaDoneAt);
  // And beta's notice still arrives afterwards: nothing is lost.
  expect(parentSaw.some((p) => p.beta)).toBe(true);
});
