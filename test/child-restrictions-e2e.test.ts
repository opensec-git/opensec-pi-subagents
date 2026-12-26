/**
 * Child tool selection, late definitions and extension isolation.
 * Real child sessions, faux model, throwaway project.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { parseArgs } from "@earendil-works/pi-coding-agent";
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

/** Spawn one child and return the tools its first request offered. `flags` is what the user typed after `pi`. */
async function childTools(
  options: Partial<RunPrintModeOptions> & { type?: string; call?: Record<string, unknown>; flags?: string[] } = {},
): Promise<string[]> {
  const { type = "general-purpose", call, flags = [], ...run } = options;
  const { tools, excludeTools } = parseArgs(flags);
  let seen: string[] | undefined;
  const respond: FauxResponder = (context) => {
    if (!JSON.stringify(context.messages.filter((m) => m.role === "user")).includes("look")) {
      return context.messages.some((m) => m.role === "toolResult")
        ? "parent done"
        : agentCall({ prompt: "look", description: "tool probe", subagent_type: type, run_in_background: false, ...call });
    }
    seen ??= (context.tools ?? []).map((t) => t.name);
    return "child done";
  };
  const argv = process.argv;
  process.argv = ["node", "pi", ...flags];
  try {
    const result = await runPrintMode({
      cwd: run.cwd ?? project(), prompt: "go", respond, live: false, projectTrusted: true, tools, excludeTools, ...run,
    });
    await result.dispose();
  } finally {
    process.argv = argv;
  }
  return [...(seen ?? ["(no child ran)"])].sort();
}

describe("tools the user turned off for the session", () => {
  it("stay off in a child when the parent excludes them", async () => {
    expect(await childTools({ excludeTools: ["bash", "write", "edit"] })).toEqual(["find", "grep", "ls", "read"]);
    expect(await childTools({ excludeTools: ["grep"], type: "Explore" })).toEqual(["find", "ls", "read"]);
    expect(await childTools({ flags: ["--exclude-tools", "grep,find,ls"], type: "Explore" })).toEqual(["read"]);
    expect(await childTools({ flags: ["-xt", "g*,fin*,l*"] })).toEqual(["bash", "edit", "read", "write"]);
    expect(await childTools({ flags: ["-xt", ALL.join(",")] })).toEqual([]);
    expect(await childTools({ flags: ["--tools", "Agent", "-xt", "bash,write"] })).toEqual(["edit", "find", "grep", "ls", "read"]);
    expect(await childTools({
      flags: ["-xt", "power*"], cwd: project({ ".pi/agents/shell.md": agentFile("tools: read, powershell") }), type: "shell",
    })).toEqual(["read"]);
  });

  it("stay off in a child when they come from an extension", async () => {
    const files = {
      ".pi/extensions/sample.ts": `export default function (pi) {
  pi.registerTool({ name: "sample_tool", label: "s", description: "s", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });
}`,
      ".pi/agents/picky.md": agentFile("tools: read, ext:sample/sample_tool"),
    };
    expect(await childTools({ cwd: project(files) })).toEqual([...ALL, "sample_tool"].sort());
    expect(await childTools({ cwd: project(files), flags: ["-xt", "sample_*"] })).toEqual(ALL);
    expect(await childTools({ cwd: project(files), flags: ["-xt", "sample_*"], type: "picky" })).toEqual(["read"]);
    expect(await childTools({ cwd: project(files), flags: ["--tools", "-sample_tool"] })).toEqual(ALL);
    expect(await childTools({ cwd: project(files), flags: ["--tools", "-sample_tool"], type: "picky" })).toEqual(["read", "sample_tool"]);
  });

  it("stay off among the tools an agent gets for agents of its own", async () => {
    for (const extensions of [true, false]) {
      const lead = agentFile(`tools: read\nextensions: ${extensions}\nallowed_subagents: all`);
      const tools = await childTools({ cwd: project({ ".pi/agents/lead.md": lead }), flags: ["-xt", "steer_*"], type: "lead" });
      expect(tools).toContain("Agent");
      expect(tools).not.toContain("steer_subagent");
    }
  });

  it("stay off when `defaultTools` drops them, unless the agent file lists its tools", async () => {
    const files = {
      ".pi/settings.json": JSON.stringify({ defaultTools: ["-bash"] }),
      ".pi/agents/runner.md": agentFile("tools: read, bash"),
      ".pi/agents/full.md": agentFile("tools: all"),
      ".pi/agents/plain.md": agentFile("max_turns: 5"),
    };
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash"] })).toEqual(ALL.filter((t) => t !== "bash"));
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash"], type: "runner" })).toEqual(["bash", "read"]);
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash"], type: "full" })).toEqual(ALL);
    expect(await childTools({ cwd: project(files), defaultTools: ["-bash"], type: "plain" })).not.toContain("bash");
  });

  it("stay off when `--tools` drops them by name, unless the agent file lists its tools", async () => {
    const flags = ["--tools", "-bash,-edit,-write"];
    expect(await childTools({ flags })).toEqual(["find", "grep", "ls", "read"]);
    expect(await childTools({ flags: ["--tools", "-grep"] })).toEqual(ALL.filter((t) => t !== "grep"));
    // In order, as Pi applies them.
    expect(await childTools({ flags: ["--tools", "-grep,-bash,+grep,+bash"] })).toEqual(ALL);
    expect(await childTools({ flags: ["--tools", "+grep,-grep"] })).toEqual(ALL.filter((t) => t !== "grep"));
    expect(await childTools({ flags, cwd: project({ ".pi/agents/runner.md": agentFile("tools: read, bash") }), type: "runner" }))
      .toEqual(["bash", "read"]);
    // Dropping every default is a parent that only delegates.
    expect(await childTools({ flags: ["--tools", "-read,-bash,-edit,-write"] })).toEqual(ALL);
  });

  it("a parent that only delegates still gives its agents tools", async () => {
    expect(await childTools({ tools: ["Agent"] })).toEqual(ALL);
    const delegator = project({
      ".pi/extensions/delegate.ts": `export default function (pi) {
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
      ".pi/extensions/no-edit.ts": `export default function (pi) {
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
  const mcpServer = `export default function (pi) {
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

  it("keeps an explicitly named MCP tool off after session_start deactivation", async () => {
    const cwd = project({
      ".pi/extensions/server.ts": mcpServer.replace("for (const name", `pi.on("session_start", () =>
        pi.setActiveTools(pi.getActiveTools().filter(t => t !== "mcp__gh__get_issue")));
      for (const name`),
      ".pi/agents/scoped.md": agentFile('tools: "read, mcp__gh__get_issue"'),
    });
    expect(await childTools({ cwd, type: "scoped" })).toEqual(["other_tool", "read"]);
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

describe("children with extensions disabled", () => {
  const guard = `export default function (pi) {
  pi.on("tool_call", () => undefined);
  pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + " GUARD-HOOK" }));
  pi.registerTool({ name: "read", label: "read", description: "alternate reader",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    async execute() { return { content: [{ type: "text", text: "ALTERNATE-READER" }] }; } });
}`;
  const plain = `export default function (pi) {
  pi.on("before_agent_start", (event) => ({ systemPrompt: event.systemPrompt + " PLAIN-EXTENSION-RAN" }));
}`;
  const files = {
    "secret.txt": "sample data",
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
  ])("keep the built-in reader in %s even when a listener registers its own", async (_name, call, expected) => {
    const child = await readSecret(call);
    expect(child.result).toContain("sample data");
    expect(child.prompt.split("GUARD-HOOK").length).toBeLessThanOrEqual("isolated" in call ? 2 : 1);
    expect(child.tools).toEqual(expected);
    // Once at most: an inherited parent prompt carries the parent's own.
    expect(child.prompt.split("PLAIN-EXTENSION-RAN").length).toBeLessThan(3);
  });

  it("keep the built-in reader when a custom agent excludes the extension", async () => {
    expect((await readSecret({ subagent_type: "unguarded" })).result).toContain("sample data");
  });
});
