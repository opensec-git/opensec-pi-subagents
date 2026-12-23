/**
 * model-facing-text.test.ts — what the tools tell the model, through the real
 * extension (src/index.ts) with the runner mocked.
 *
 *   - an `@handle` as list_subagents prints it resolves in get_subagent_result,
 *     steer_subagent and resume, live or released;
 *   - a spawn's `name` appears in its receipt, its list row and its
 *     completion notification;
 *   - a run that never got a session, or a released agent whose session file
 *     is gone, is not offered for resume;
 *   - the Agent tool's description, guideline and parameters follow the agent
 *     types available now and `backgroundByDefault`, and the tool is
 *     re-registered only when one of those changes;
 *   - the `list_subagents.status` parameter is a string enum.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { RECORD_ENTRY_TYPE } from "../src/agent-manager.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { setDefaultsDisabled } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { type BootedPi, ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
let booted: BootedPi | undefined;
let hermetic: Hermetic | undefined;

afterEach(async () => {
  await booted?.lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  setDefaultsDisabled(false);
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
});

async function boot(settings: Record<string, unknown> = {}, branch: unknown[] = []) {
  hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false, ...settings } });
  booted = makePi();
  subagentsExtension(booted.pi);
  const parentCtx = ctx({ sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch), getEntries: vi.fn(() => branch) } });
  await booted.lifecycle.get("session_start")({ type: "session_start" }, parentCtx);
  const b = booted;
  const call = async (tool: string, params: Record<string, unknown>) =>
    textOf(await b.tools.get(tool).execute(`call-${tool}`, params, undefined, undefined, parentCtx));
  return { ...b, parentCtx, call };
}

/** A valid saved session file, as resume and get_subagent_result read it. */
function sessionFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "model-facing-text-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: name, timestamp: new Date(0).toISOString(), cwd: dir })}\n`);
  return path;
}

function released(id: string, handle: string, sessionFilePath: string, over: Record<string, unknown> = {}) {
  const state = { id, type: "Explore", description: `saved ${id}`, sessionFile: sessionFilePath, completedAt: 1, handle, status: "completed", ...over };
  return { type: "custom", customType: RECORD_ENTRY_TYPE, data: { id, type: "Explore", description: `saved ${id}`, status: state.status, resume: state } };
}

/** Runs that settle when the test says so, each with a live session. */
function controllableRuns() {
  const finishers = new Map<string, (text: string) => void>();
  vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, prompt: string, o: any) => {
    const session = { messages: [], subscribe: vi.fn(() => vi.fn()), steer: vi.fn(async () => {}), dispose: vi.fn(), sessionManager: { getSessionFile: () => undefined } } as any;
    o.onSessionCreated?.(session);
    const text = await new Promise<string>(resolve => finishers.set(prompt, resolve));
    return { responseText: text, session, aborted: false, steered: false } as any;
  });
  return { settle: (prompt: string, text = `${prompt} done`) => finishers.get(prompt)!(text) };
}

const idOf = (text: string) => /Agent ID: (\S+)/.exec(text)![1];
const rowOf = (list: string, id: string) => list.split("\n").find(l => l.startsWith(`${id} | `)) ?? "";

it("still requires a description when starting a new agent", async () => {
  const b = await boot();
  expect(await b.call("Agent", { prompt: "scan", subagent_type: "Explore" })).toContain("requires a description");
  expect(runAgent).not.toHaveBeenCalled();
});

describe("a short ID from list_subagents", () => {
  it("resolves in get_subagent_result, steer_subagent and resume", async () => {
    const runs = controllableRuns();
    vi.mocked(resumeAgent).mockResolvedValue({ responseText: "resumed", aborted: false, steered: false } as any);
    const b = await boot();
    const id = idOf(await b.call("Agent", { prompt: "scan", description: "scan", subagent_type: "Explore", run_in_background: true }));
    await flush();
    const handle = /^(\S+) \|/.exec(rowOf(await b.call("list_subagents", {}), id))![1];

    expect(await b.call("get_subagent_result", { agent_id: `@${handle}` })).toContain(`Agent: ${id}`);
    expect(await b.call("steer_subagent", { agent_id: `@${handle}`, message: "focus" })).toContain("Steering message sent");

    runs.settle("scan");
    await flush();
    const resumed = await b.call("Agent", { prompt: "more", description: "more", subagent_type: "Explore", resume: `@${handle}`, run_in_background: false });
    expect(resumed).not.toContain("Agent not found");
    expect(resumeAgent).toHaveBeenCalled();
  });

  it("resolves a released agent by @handle and by @id", async () => {
    const b = await boot({}, [released("agent-7", "explore", sessionFile("agent-7"))]);
    expect(await b.call("get_subagent_result", { agent_id: "@explore" })).toContain("Agent: agent-7");
    expect(await b.call("get_subagent_result", { agent_id: "@agent-7" })).toContain("Agent: agent-7");
  });

  it("resumes a released agent by @handle", async () => {
    // A released agent is reopened from its session file by a fresh run.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as any);
    const b = await boot({}, [released("agent-8", "explore", sessionFile("agent-8"))]);
    const receipt = await b.call("Agent", { prompt: "more", description: "more", subagent_type: "Explore", resume: "@explore", run_in_background: true });
    expect(receipt).toContain("Agent ID: agent-8");
    expect(receipt).not.toContain("Agent not found");
  });
});

describe("a spawn's name", () => {
  it("appears in its receipt, its list row and its completion notification", async () => {
    const runs = controllableRuns();
    const b = await boot();
    const receipt = await b.call("Agent", { prompt: "p", description: "named one", subagent_type: "Explore", name: "auth-audit", run_in_background: true });
    const id = idOf(receipt);
    await flush();
    expect(idOf(receipt)).toBe("auth1");
    expect(rowOf(await b.call("list_subagents", {}), id)).toContain("auth1 | Explore |");

    runs.settle("p");
    await flush();
    await b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } }, b.parentCtx);
    const notes = vi.mocked(b.pi.sendMessage).mock.calls.map((c: any) => String(c[0]?.content ?? "")).join("\n");
    expect(notes).toContain(`<task-id>${id}</task-id>`);
    expect(notes).not.toContain("<alias>");
  });

  it("remains usable for a legacy released agent", async () => {
    const b = await boot({}, [released("agent-5", "explore", sessionFile("agent-5"), { alias: "auth-audit" })]);
    expect(rowOf(await b.call("list_subagents", {}), "agent-5")).toContain("agent-5 |");
    expect(await b.call("get_subagent_result", { agent_id: "@auth-audit" })).toContain("Agent: agent-5");
  });

  it("appears in a background resume's receipt", async () => {
    const runs = controllableRuns();
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}) as any);
    const b = await boot();
    const id = idOf(await b.call("Agent", { prompt: "p", description: "named one", subagent_type: "Explore", name: "auth-audit", run_in_background: true }));
    await flush();
    runs.settle("p");
    await flush();
    const receipt = await b.call("Agent", { prompt: "more", description: "more", subagent_type: "Explore", resume: id, run_in_background: true });
    expect(receipt).toContain("resumed in background");
    expect(idOf(receipt)).toBe("auth1");
  });
});

describe("resume is offered only for an agent that has something to resume", () => {
  it("not for a foreground run that failed before it had a session", async () => {
    vi.mocked(runAgent).mockRejectedValue(new Error("extension load failed"));
    const b = await boot();
    const result = await b.call("Agent", { prompt: "p", description: "fails early", subagent_type: "general-purpose", run_in_background: false });
    const id = idOf(result);
    expect(result).toContain("Agent failed: extension load failed");
    expect(result).toContain("no session to resume");
    expect(result).not.toContain("pass it as");
    const row = rowOf(await b.call("list_subagents", {}), id);
    expect(row).toContain("error (no resume)");
    expect(row).not.toContain("Agent({ resume");
  });

  it("not for a released agent whose session file is gone", async () => {
    const b = await boot({}, [released("agent-2", "gp", "/nonexistent/agent-2.jsonl", { status: "stopped" })]);
    const row = rowOf(await b.call("list_subagents", {}), "agent-2");
    expect(row).toContain("stopped by user (no resume)");
    expect(row).not.toContain("Agent({ resume");
    expect(row).not.toContain("get_subagent_result reads it");
  });

  it("detects a missing type without losing access to the saved result", async () => {
    const b = await boot({}, [released("old", "alias", sessionFile("old"), { shortId: "auth7", type: "removed-type" })]);
    expect(await b.call("list_subagents", {})).toContain("completed (no resume)");
    expect(await b.call("get_subagent_result", { agent_id: "auth7" })).toContain("Agent: auth7");
  });

  it("still for a released agent whose session file is readable", async () => {
    const b = await boot({}, [released("agent-3", "explore", sessionFile("agent-3"), { status: "stopped" })]);
    expect(rowOf(await b.call("list_subagents", {}), "agent-3")).toContain("| stopped by user |");
  });
});

describe("the Agent tool's text", () => {
  const exploreLine = (b: BootedPi) =>
    (b.tools.get("Agent").promptGuidelines as string[]).find(g => g.startsWith("For broad codebase exploration"));
  const agentRegistrations = (b: BootedPi) => vi.mocked(b.pi.registerTool).mock.calls.filter((c: any) => c[0].name === "Agent").length;

  it("names Explore in the exploration guideline only when it can be spawned", async () => {
    expect(exploreLine(await boot())).toContain("Explore");
    await booted?.lifecycle.get("session_shutdown")?.();
    delete (globalThis as any)[MANAGER_KEY];
    hermetic?.restore();
    const line = exploreLine(await boot({ disableDefaultAgents: true }));
    expect(line).toBeDefined();
    expect(line).not.toContain("Explore");
  });

  it("lists an agent file added mid-session after the next reload, and re-registers only on a change", async () => {
    controllableRuns();
    const b = await boot();
    const before = agentRegistrations(b);
    expect(b.tools.get("Agent").description).not.toContain("fresh-scout");

    await b.call("Agent", { prompt: "unchanged", description: "d", subagent_type: "Explore", run_in_background: true });
    expect(agentRegistrations(b)).toBe(before);

    mkdirSync(join(process.cwd(), ".pi", "agents"), { recursive: true });
    writeFileSync(join(process.cwd(), ".pi", "agents", "fresh-scout.md"), "---\ndescription: freshly added scout\n---\nbody");
    await b.call("Agent", { prompt: "fresh", description: "d", subagent_type: "fresh-scout", run_in_background: true });
    const tool = b.tools.get("Agent");
    expect(agentRegistrations(b)).toBe(before + 1);
    expect(tool.description).toContain("- fresh-scout: freshly added scout");
    expect(tool.parameters.properties.subagent_type.description).toContain("fresh-scout");

    await b.call("Agent", { prompt: "again", description: "d", subagent_type: "fresh-scout", run_in_background: true });
    expect(agentRegistrations(b)).toBe(before + 1);

    writeFileSync(join(process.cwd(), ".pi", "agents", "fresh-scout.md"), "---\ndescription: revised scout\ntools: read\n---\nbody");
    await b.lifecycle.get("before_agent_start")?.({}, b.parentCtx);
    expect(b.tools.get("Agent").description).toContain("- fresh-scout: revised scout");
    expect(agentRegistrations(b)).toBe(before + 2);
  });

  it("says agents block by default under backgroundByDefault: false", async () => {
    const b = await boot({ backgroundByDefault: false });
    const tool = b.tools.get("Agent");
    expect(tool.description).not.toContain("background by default");
    expect(tool.description).toContain("Agents run in the foreground by default");
    expect(tool.parameters.properties.run_in_background.description).toContain("Defaults to false");
  });

  it("says agents block by default in the compact description too", async () => {
    const b = await boot({ backgroundByDefault: false, toolDescriptionMode: "compact" });
    const desc: string = b.tools.get("Agent").description;
    expect(desc).not.toContain("background by default");
    expect(desc).toContain("Agents run in the foreground by default");
  });

  it("follows a backgroundByDefault toggle in /agents → Settings", async () => {
    initTheme(undefined, false);
    const b = await boot();
    const before = agentRegistrations(b);
    // Read right after the toggle: the agents menu re-opens afterwards and reloads the agent types, which would
    // refresh the tool on its own.
    let afterToggle: any;
    let taken = false;
    const menuCtx = ctx({
      ui: {
        notify: vi.fn(),
        select: vi.fn(async (title: string, options: string[]) => {
          if (title !== "Agents" || taken) return undefined;
          taken = true;
          return options.find(o => o === "Settings");
        }),
        custom: vi.fn(async (factory: any) => {
          const view = factory({ requestRender: () => {} }, {}, {}, () => {});
          const lines: string[] = view.render(200);
          // Title and spacer, then one line per setting.
          const row = lines.findIndex(l => l.includes("Background by default")) - 2;
          for (let i = 0; i < row; i++) view.handleInput("\x1b[B");
          view.handleInput(" ");
          afterToggle = b.tools.get("Agent");
          return undefined;
        }),
        input: vi.fn(async () => undefined),
      },
    });
    await b.commands.get("agents").handler("", menuCtx);
    expect(agentRegistrations(b)).toBe(before + 1);
    expect(afterToggle.description).toContain("Agents run in the foreground by default");
    expect(afterToggle.parameters.properties.run_in_background.description).toContain("Defaults to false");
  });
});

describe("list_subagents.status", () => {
  it("is a string enum, not an anyOf of literals", async () => {
    const b = await boot();
    const status = JSON.parse(JSON.stringify(b.tools.get("list_subagents").parameters.properties.status));
    expect(status.type).toBe("string");
    expect(status.enum).toEqual(["all", "running", "finished", "failed", "undelivered"]);
    expect(status).not.toHaveProperty("anyOf");
  });
});
