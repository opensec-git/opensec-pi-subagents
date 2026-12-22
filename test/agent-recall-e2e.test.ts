// Snapshot of actual Pi tool responses. Scripted local model, no live provider.
import { fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { agentCall, agentToolResults, runPrintMode, toolResultsNamed } from "./helpers/print-mode-runner.js";

it("traces exactly which conversation a parent reaches by name", async () => {
  const plan = [
    agentCall({
      prompt: "Review module Alpha",
      description: "Initial alpha review",
      name: "audit",
      run_in_background: false,
    }),
    agentCall({
      prompt: "Review module Beta",
      description: "Initial beta review",
      name: "audit",
      run_in_background: false,
    }),
    fauxToolCall("list_subagents", {}),
    fauxToolCall("get_subagent_result", { agent_id: "@general-purpose-2" }),
    fauxToolCall("get_subagent_result", { agent_id: "audit" }),
    fauxToolCall("get_subagent_result", { agent_id: "audit-2" }),
    fauxToolCall("Agent", { resume: "audit-2", prompt: "Follow up" }),
    agentCall({
      resume: "@general-purpose-2",
      prompt: "Review tests",
      description: "Test beta changes",
      run_in_background: false,
    }),
    agentCall({
      resume: "audit-2",
      prompt: "Review tests",
      description: "Test beta changes",
      run_in_background: false,
    }),
    fauxToolCall("list_subagents", {}),
    fauxToolCall("get_subagent_result", { agent_id: "general-purpose-2" }),
  ];
  let i = 0;
  const run = await runPrintMode({
    prompt: "Run recall check",
    live: false,
    maxModelCalls: 25,
    respond(ctx) {
      if (ctx.tools?.some((t) => t.name === "Agent")) return plan[i++] ?? "done";
      const history = JSON.stringify(ctx.messages);
      if (history.includes("Review tests"))
        return history.includes("BETA_RESULT") ? "BETA_CONTINUED" : "NO_BETA_MEMORY";
      return history.includes("module Alpha") ? "ALPHA_RESULT" : "BETA_RESULT";
    },
  });
  try {
    const a = agentToolResults(run.parentSession);
    const lists = toolResultsNamed(run.parentSession, "list_subagents");
    const gets = toolResultsNamed(run.parentSession, "get_subagent_result");
    expect(a[1]).toContain("audit2");
    expect(lists[0]).toContain("audit2");
    expect(gets[0]).toContain("BETA_RESULT");
    expect(a[2]).toContain("Agent resumed in background");
    expect(gets[1]).toContain("ALPHA_RESULT");
    expect(gets[2]).toContain("BETA_RESULT");
    expect(gets[3]).toContain("BETA_CONTINUED");
    expect(a.at(-1)).toContain("BETA_CONTINUED");
    expect(a.at(-1)).toContain(/Agent ID: (\S+)/.exec(a[1])![1]);
  } finally {
    await run.dispose();
  }
}, 60000);

it("resumes a completed Explore by name after reading its result, with the same context and tools", async () => {
  const plan = [
    agentCall({
      subagent_type: "Explore",
      name: "review",
      description: "Trace parser",
      prompt: "Trace the parser",
      run_in_background: false,
    }),
    fauxToolCall("get_subagent_result", { agent_id: "@review" }),
    fauxToolCall("list_subagents", { status: "finished" }),
    fauxToolCall("Agent", { resume: "review1", prompt: "Check caller coverage", run_in_background: false }),
    fauxToolCall("list_subagents", { status: "finished" }),
  ];
  let i = 0;
  const childTools: string[][] = [];
  const run = await runPrintMode({
    prompt: "Check completed Explore resume",
    live: false,
    maxModelCalls: 12,
    respond(ctx) {
      if (ctx.tools?.some((t) => t.name === "Agent")) return plan[i++] ?? "done";
      childTools.push((ctx.tools ?? []).map((t) => t.name).sort());
      const history = JSON.stringify(ctx.messages);
      if (history.includes("Check caller coverage"))
        return history.includes("PARSER_NOTE") ? "CALLER_VERIFIED" : "MISSING_CONTEXT";
      return "PARSER_NOTE";
    },
  });
  try {
    const [first, continued] = agentToolResults(run.parentSession);
    const id = /Agent ID: (\S+)/.exec(first)?.[1];
    expect(id).toBeTruthy();
    expect(toolResultsNamed(run.parentSession, "get_subagent_result")[0]).toContain("PARSER_NOTE");
    expect(toolResultsNamed(run.parentSession, "list_subagents")[0]).toContain("review1");
    expect(toolResultsNamed(run.parentSession, "list_subagents")[1]).toContain("review1 | Explore | completed | Check caller coverage");
    expect(continued).toContain("CALLER_VERIFIED");
    expect(continued).toContain(`Agent ID: ${id}`);
    const readOnly = ["find", "grep", "ls", "read"];
    expect(childTools).toEqual([readOnly, readOnly]);
  } finally {
    await run.dispose();
  }
}, 60000);
