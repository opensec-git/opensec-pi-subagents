/**
 * subagent-error-status-e2e.test.ts — a subagent whose final assistant turn
 * failed must be reported as a failure, not as "completed" with an empty (or
 * stale) result. Covers a provider error (#144), and a run cut short from
 * inside the child: its own extension aborted it (upstream #494), or it died
 * right after a tool call (upstream #355).
 *
 * Full-stack: real pi loader + real extension + real runAgent + real child
 * sessions on a faux model. Faux is the point, not a shortcut — the scenario is
 * a provider error with zero content, which no live model will produce on
 * request. Each run pins `live: false` so the pre-publish smoke's global
 * `PI_E2E_LIVE=1` can't swap a real model in and turn this suite red.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import {
  agentCall,
  type PrintModeRun,
  routeBySession,
  runPrintMode,
} from "./helpers/print-mode-runner.js";

/** Text of the parent's Agent tool result — what the orchestrator LLM sees. */
function agentToolResult(session: AgentSession): string {
  const msg = [...session.messages].reverse().find(
    (m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent",
  );
  return ((msg?.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
}

/** Whether the parent's Agent tool result was delivered as an error result. */
function agentToolResultIsError(session: AgentSession): boolean {
  const msg = [...session.messages].reverse().find(
    (m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent",
  );
  return (msg as { isError?: boolean } | undefined)?.isError === true;
}

vi.setConfig({ testTimeout: 30_000 });

// Not matched by pi's transient-error patterns → no auto-retry, deterministic.
const FATAL = "invalid request: provider rejected the prompt";

describe("issue #144 — empty-error final turns must not be 'completed'", () => {
  let run: PrintModeRun | undefined;
  afterEach(async () => {
    await run?.dispose();
    run = undefined;
  });

  it("a run whose ONLY turn errors with no output is a failure, not an empty success", async () => {
    run = await runPrintMode({
      prompt: "Delegate.",
      respond: routeBySession({
        parentInitial: agentCall({ run_in_background: false, description: "doomed", prompt: "Do work." }),
        parentFinal: "parent done",
        // The child's one and only turn: provider error, zero content.
        subagent: () => fauxAssistantMessage([], { stopReason: "error", errorMessage: FATAL }),
      }),
      live: false,
    });

    // DESIRED: the orchestrator sees a failure naming the provider error —
    // not a clean success reading "No output.".
    const toolResult = agentToolResult(run.parentSession);
    expect(toolResult).toContain(FATAL);
    expect(toolResult).not.toContain("No output.");
  });

  it("an earlier turn's text must not mask a failed final turn as a fresh success", async () => {
    run = await runPrintMode({
      prompt: "Delegate.",
      respond: routeBySession({
        parentInitial: agentCall({ run_in_background: false, description: "masked", prompt: "Do work." }),
        parentFinal: "parent done",
        subagent: (ctx) => {
          const hasToolResult = ctx.messages.some((m) => m.role === "toolResult");
          // Turn 1: real text + a tool call. Turn 2 (after the tool result):
          // provider error with zero content.
          return hasToolResult
            ? fauxAssistantMessage([], { stopReason: "error", errorMessage: FATAL })
            : fauxAssistantMessage([
                fauxText("EARLIER-PARTIAL-TEXT"),
                fauxToolCall("bash", { command: "echo hi" }),
              ]);
        },
      }),
      live: false,
    });

    // The orchestrator sees the failure (not the earlier text as a clean
    // answer), AND the partial output is salvaged, clearly labeled as
    // pre-failure so it can't be mistaken for the final answer.
    const toolResult = agentToolResult(run.parentSession);
    expect(toolResult).toContain(FATAL);
    expect(toolResult).toContain("Partial output before the failure:");
    expect(toolResult).toContain("EARLIER-PARTIAL-TEXT");
    // The failure headline comes before the salvaged partial output.
    expect(toolResult.indexOf(FATAL)).toBeLessThan(toolResult.indexOf("EARLIER-PARTIAL-TEXT"));
  });

  it("a pure empty-error run shows no 'partial output' section", async () => {
    run = await runPrintMode({
      prompt: "Delegate.",
      respond: routeBySession({
        parentInitial: agentCall({ run_in_background: false, description: "empty", prompt: "Do work." }),
        parentFinal: "parent done",
        subagent: () => fauxAssistantMessage([], { stopReason: "error", errorMessage: FATAL }),
      }),
      live: false,
    });

    const toolResult = agentToolResult(run.parentSession);
    expect(toolResult).toContain(FATAL);
    expect(toolResult).not.toContain("Partial output before the failure:");
  });

  it("is delivered as an error result naming the session file that holds every turn", async () => {
    run = await runPrintMode({
      prompt: "Delegate.",
      respond: routeBySession({
        parentInitial: agentCall({ run_in_background: false, description: "doomed", prompt: "Do work." }),
        parentFinal: "parent done",
        subagent: () => fauxAssistantMessage([], { stopReason: "error", errorMessage: FATAL }),
      }),
      live: false,
    });

    expect(agentToolResultIsError(run.parentSession)).toBe(true);
    const path = agentToolResult(run.parentSession).match(/Session file \(every turn of this agent\): (\S+)/)?.[1];
    expect(path).toBeDefined();
    expect(existsSync(path!)).toBe(true);
  });
});

const ABORT_GUARD_FIXTURE = resolve(fileURLToPath(new URL("./fixtures/e2e-abort-guard-ext.mjs", import.meta.url)));

// #494 — an extension inside the child calls ctx.abort(): no parent stop, no
// turn limit. The guard is a real extension running pi's real abort path, not a
// scripted "aborted" message.
describe("issue #494 — a child aborted by its own extension must not be 'completed'", () => {
  let run: PrintModeRun | undefined;
  let cwd: string | undefined;
  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    // Temporary fixtures are removed by test global teardown.
    cwd = undefined;
  });

  it("ctx.abort() from the child's extension fails the run with the abort reason", async () => {
    cwd = mkdtempSync(join(tmpdir(), "abort-guard-e2e-"));
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "agents", "guarded.md"),
      `---\ndescription: Guarded worker\ntools: read\nextensions: ${ABORT_GUARD_FIXTURE}\n---\nDo the work.\n`,
    );
    const agentCwd = cwd;
    run = await runPrintMode({
      prompt: "Delegate.",
      cwd,
      respond: routeBySession({
        parentInitial: agentCall({ subagent_type: "guarded", run_in_background: false, description: "guarded", prompt: "Do work." }),
        parentFinal: "parent done",
        // Queued so the faux provider reaches its abort check; never streamed.
        subagent: () => "SHOULD-NEVER-ARRIVE",
      }),
      live: false,
      beforeRun: () => { registerAgents(loadCustomAgents(agentCwd)); },
    });

    const toolResult = agentToolResult(run.parentSession);
    expect(toolResult).toContain("Request was aborted");
    expect(toolResult).not.toContain("SHOULD-NEVER-ARRIVE");
    expect(toolResult).not.toContain("No output.");
  });
});
