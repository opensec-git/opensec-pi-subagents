/**
 * What the user turned off, scoped or guards holds in children too: tools taken
 * out of the session, `mcp__` entries in an agent file, a type defined while the
 * run goes on, and extensions that block tool calls. Real child sessions, faux
 * model, throwaway project.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, type FauxResponder, type RunPrintModeOptions, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 60_000 });

const ALL = ["bash", "edit", "find", "grep", "ls", "read", "write"];
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string> = {}): string {
  const cwd = mkdtempSync(join(tmpdir(), "child-restrictions-"));
  dirs.push(cwd);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  return cwd;
}

const agentFile = (frontmatter: string) => `---\ndescription: test agent\n${frontmatter}\n---\nTEST AGENT PROMPT\n`;

/** Spawn one child and return the tools its first request offered. */
async function childTools(
  options: Partial<RunPrintModeOptions> & { type?: string; call?: Record<string, unknown> } = {},
): Promise<string[]> {
  const { type = "general-purpose", call, ...run } = options;
  let seen: string[] | undefined;
  const respond: FauxResponder = (context) => {
    const tools = context.tools ?? [];
    if (tools.some((t) => t.name === "Agent")) {
      return context.messages.some((m) => m.role === "toolResult")
        ? "parent done"
        : agentCall({ prompt: "look", description: "tool probe", subagent_type: type, run_in_background: false, ...call });
    }
    seen ??= tools.map((t) => t.name);
    return "child done";
  };
  const result = await runPrintMode({ cwd: run.cwd ?? project(), prompt: "go", respond, live: false, projectTrusted: true, ...run });
  await result.dispose();
  return [...(seen ?? ["(no child ran)"])].sort();
}

describe("tools the user turned off for the session", () => {
  it("stay off in a child when the parent excludes them", async () => {
    expect(await childTools({ excludeTools: ["bash", "write", "edit"] })).toEqual(["find", "grep", "ls", "read"]);
    expect(await childTools({ excludeTools: ["grep"], type: "Explore" })).toEqual(["find", "ls", "read"]);
  });

  it("stay off when `defaultTools` drops them, unless the agent file lists its tools", async () => {
    const files = {
      ".pi/settings.json": JSON.stringify({ defaultTools: ["-bash"] }),
      ".pi/agents/runner.md": agentFile("tools: read, bash"),
    };
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash"] })).toEqual(ALL.filter((t) => t !== "bash"));
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash"], type: "runner" })).toEqual(["bash", "read"]);
  });

  it("a parent that only delegates still gives its agents tools", async () => {
    expect(await childTools({ tools: ["Agent"] })).toEqual(ALL);
    const delegator = project({
      ".pi/extensions/delegate.ts": `export default function (pi: any) {
  pi.registerTool({ name: "parent_mark", label: "m", description: "m", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });
}`,
    });
    let set = false;
    const tools = await childTools({
      cwd: delegator,
      onParentSession: (session) => { session.setActiveToolsByName(["Agent"]); set = true; },
    });
    expect(set).toBe(true);
    expect(tools).toEqual([...ALL, "parent_mark"].sort());
  });

  it("an allowlist without grep, find and ls does not take them from a child", async () => {
    expect(await childTools({ tools: ["read", "bash", "edit", "write", "Agent"] })).toEqual(ALL);
    expect(await childTools({ tools: ["read", "Agent"] })).toEqual(["find", "grep", "ls", "read"]);
  });

  it("a tool an extension turns off at session_start stays off in the child, later turns included", async () => {
    const cwd = project({
      ".pi/extensions/no-edit.ts": `export default function (pi: any) {
  pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((t: string) => t !== "edit")));
}`,
    });
    const turns: string[][] = [];
    const respond: FauxResponder = (context) => {
      const tools = (context.tools ?? []).map((t) => t.name);
      if (tools.includes("Agent")) {
        return context.messages.some((m) => m.role === "toolResult")
          ? "parent done"
          : agentCall({ prompt: "look", description: "d", run_in_background: false });
      }
      turns.push(tools);
      return turns.length === 1 ? fauxToolCall("ls", {}) : "child done";
    };
    const run = await runPrintMode({ cwd, prompt: "go", respond, live: false, projectTrusted: true });
    await run.dispose();
    expect(turns.map((t) => [...t].sort())).toEqual(Array(2).fill(ALL.filter((t) => t !== "edit")));
  });

  it("a child gets `powershell` when that is the parent's shell, and only then", async () => {
    const files = { ".pi/settings.json": JSON.stringify({ defaultTools: ["-bash", "+powershell"] }) };
    const swapped = [...ALL.filter((t) => t !== "bash"), "powershell"].sort();
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash", "+powershell"] })).toEqual(swapped);
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash", "+powershell"], type: "Explore" }))
      .toEqual(["find", "grep", "ls", "read"]);
    expect(await childTools()).not.toContain("powershell");
  });
});

describe("`mcp__` entries in an agent file", () => {
  const mcpServer = `export default function (pi: any) {
  for (const name of ["mcp__gh__get_issue", "mcp__gh__delete_repo", "mcp__radius__search", "other_tool"]) {
    pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });
  }
}`;
  const toolsFor = (tools: string) => childTools({
    cwd: project({ ".pi/extensions/server.ts": mcpServer, ".pi/agents/scoped.md": agentFile(`tools: "${tools}"`) }),
    type: "scoped",
  });

  it("select exactly the tools they name; other extension tools are not affected", async () => {
    expect(await toolsFor("read, mcp__gh__get_issue")).toEqual(["mcp__gh__get_issue", "other_tool", "read"]);
    expect(await toolsFor("read, mcp__gh")).toEqual(["mcp__gh__delete_repo", "mcp__gh__get_issue", "other_tool", "read"]);
    expect(await toolsFor("mcp__*__search")).toEqual(["mcp__radius__search", "other_tool"]);
  });

  it("without any, the MCP tools stay as before", async () => {
    expect(await toolsFor("read")).toEqual(["mcp__gh__delete_repo", "mcp__gh__get_issue", "mcp__radius__search", "other_tool", "read"]);
  });
});

describe("a nested agent type written while the run goes on", () => {
  it("runs with its own tools and prompt", async () => {
    const cwd = project({
      ".pi/agents/lead.md": agentFile("tools: read\nextensions: false\nallowed_subagents: all"),
    });
    let late: { tools: string[]; prompt: string } | undefined;
    const respond: FauxResponder = (context) => {
      const text = JSON.stringify(context.messages);
      const answered = context.messages.some((m) => m.role === "toolResult");
      const tools = (context.tools ?? []).map((t) => t.name);
      if (text.includes("LATE TASK") && !tools.includes("Agent")) {
        late = { tools, prompt: context.systemPrompt ?? "" };
        return "late done";
      }
      if (text.includes("LEAD TASK") && !tools.includes("SubagentWorkflow")) {
        if (answered) return "lead done";
        writeFileSync(join(cwd, ".pi", "agents", "late.md"), agentFile("tools: read\nextensions: false").replace("TEST AGENT", "LATE AGENT"));
        return agentCall({ prompt: "LATE TASK", description: "late", subagent_type: "late" });
      }
      return answered ? "parent done" : agentCall({ prompt: "LEAD TASK", description: "lead", subagent_type: "lead", run_in_background: false });
    };
    const run = await runPrintMode({ cwd, prompt: "go", respond, live: false, projectTrusted: true });
    await run.dispose();
    expect(late?.tools).toEqual(["read"]);
    expect(late?.prompt).toContain("LATE AGENT PROMPT");
  });
});

describe("extensions that block tool calls", () => {
  const guard = `export default function (pi: any) {
  pi.registerTool({ name: "guard_tool", label: "g", description: "g", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });
  pi.on("tool_call", (event: any) => event.toolName === "read" && String(event.input.path).includes("secret")
    ? { block: true, reason: "GUARD-BLOCKED" } : undefined);
}`;
  const plain = `export default function (pi: any) {
  pi.on("before_agent_start", (event: any) => ({ systemPrompt: event.systemPrompt + " PLAIN-EXTENSION-RAN" }));
}`;
  const files = {
    "secret.txt": "TOKEN=hunter2",
    ".pi/extensions/guard.ts": guard,
    ".pi/extensions/plain.ts": plain,
    ".pi/agents/unguarded.md": agentFile("tools: read\nextensions: false\nexclude_extensions: guard"),
  };

  async function readSecret(call: Record<string, unknown>) {
    let tools: string[] = [];
    let prompt = "";
    let result = "";
    const respond: FauxResponder = (context) => {
      const names = (context.tools ?? []).map((t) => t.name);
      const last = context.messages.at(-1);
      if (names.includes("Agent")) {
        return last?.role === "toolResult" ? "parent done" : agentCall({ prompt: "look", description: "d", run_in_background: false, ...call });
      }
      if (last?.role === "toolResult") {
        result = JSON.stringify(last.content);
        return "child done";
      }
      tools = names;
      prompt = context.systemPrompt ?? "";
      return fauxToolCall("read", { path: "secret.txt" });
    };
    const run = await runPrintMode({ cwd: project(files), prompt: "go", respond, live: false, projectTrusted: true });
    await run.dispose();
    return { tools: tools.sort(), prompt, result };
  }

  it.each([
    ["Explore", { subagent_type: "Explore" }, ["find", "grep", "ls", "read"]],
    ["Plan", { subagent_type: "Plan" }, ["find", "grep", "ls", "read"]],
    ["an isolated agent", { isolated: true }, ALL],
  ])("apply in %s, without adding their tools or other extensions", async (_name, call, expected) => {
    const child = await readSecret(call);
    expect(child.result).toContain("GUARD-BLOCKED");
    expect(child.tools).toEqual(expected);
    // Once at most: an inherited parent prompt carries the parent's own.
    expect(child.prompt.split("PLAIN-EXTENSION-RAN").length).toBeLessThan(3);
  });

  it("are left out by an agent file that excludes them", async () => {
    expect((await readSecret({ subagent_type: "unguarded" })).result).toContain("hunter2");
  });
});
