/**
 * agents-create-wizard.test.ts — `/agents → Create new agent`, through the REAL
 * extension's command handler with a scripted `ctx.ui`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunner from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunner>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import { parseAgentFrontmatter } from "../src/custom-agents.js";
import subagentsExtension from "../src/index.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

let hermetic: Hermetic | undefined;
let booted: Map<string, any> | undefined;

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
  // A generation run that finishes without writing anything.
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
    // Only the members the manager touches before the run settles.
    const session = {
      dispose: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      messages: [],
      getActiveToolNames: vi.fn(() => []),
    } as unknown as AgentRunner.RunResult["session"];
    opts.onSessionCreated?.(session);
    return { responseText: "done", session, aborted: false, steered: false };
  });
});

afterEach(async () => {
  await booted?.get("session_shutdown")?.();
  delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
});

/** Run `/agents` with `select`/`input`/`editor` answered from the given queues. */
async function runWizard(answers: { select: string[]; input: string[]; editor?: string }) {
  hermetic ??= hermeticDir({ settings: { outputTranscript: false } });
  const b = makePi();
  subagentsExtension(b.pi);
  booted = b.lifecycle;
  const notify = vi.fn();
  const ui = {
    ...ctx().ui,
    notify,
    select: vi.fn(async () => answers.select.shift()),
    input: vi.fn(async () => answers.input.shift()),
    confirm: vi.fn(async () => true),
    editor: vi.fn(async () => answers.editor ?? ""),
  };
  await b.commands.get("agents").handler("", ctx({ ui, hasUI: true }));
  return notify.mock.calls.map(c => `${c[1]}: ${c[0]}`);
}

// process.cwd(), not the temp path: on macOS it resolves /var to /private/var, as the wizard does.
const agentsDir = () => join(process.cwd(), ".pi", "agents");

describe("/agents create wizard", () => {
  it("restricts the read-only preset to inspection tools without extensions", async () => {
    await runWizard({
      select: ["Create new agent", "Project (.pi/agents/)", "Manual configuration", "read-only (read, grep, find, ls)", "inherit (parent model)", "inherit"],
      input: ["scout", "Review source"],
      editor: "Report findings.",
    });
    const file = readFileSync(join(agentsDir(), "scout.md"), "utf-8");
    expect(parseAgentFrontmatter<Record<string, unknown>>(file).frontmatter)
      .toMatchObject({ tools: "read, grep, find, ls", extensions: false });
  });

  it("refuses a name that is not one plain filename, and writes nothing", async () => {
    for (const name of ["../escape", "a/b", "code reviewer"]) {
      const notes = await runWizard({
        select: ["Create new agent", "Project (.pi/agents/)", "Manual configuration"],
        input: [name, "desc"],
      });
      expect(notes.join("\n"), name).toContain("Invalid agent name");
      expect(notes.join("\n"), name).not.toContain("Created");
      await booted?.get("session_shutdown")?.();
      delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    }
    expect(existsSync(join(process.cwd(), ".pi", "escape.md"))).toBe(false);
    expect(existsSync(join(agentsDir(), "a"))).toBe(false);
  });

  it("writes custom tools with a # or a colon-space so they read back whole", async () => {
    const notes = await runWizard({
      select: ["Create new agent", "Project (.pi/agents/)", "Manual configuration", "custom...", "inherit (parent model)", "inherit"],
      input: ["scout", "Scout", "read, bash # later"],
      editor: "You scout.",
    });
    const path = join(agentsDir(), "scout.md");
    expect(notes).toContain(`info: Created ${path}`);
    expect(parseAgentFrontmatter<Record<string, unknown>>(readFileSync(path, "utf-8")).frontmatter.tools)
      .toBe("read, bash # later");
  });

  it("does not report Created when generation leaves an existing file unchanged", async () => {
    hermetic = hermeticDir({ settings: { outputTranscript: false } });
    mkdirSync(agentsDir(), { recursive: true });
    const path = join(agentsDir(), "scout.md");
    writeFileSync(path, "---\ndescription: old\n---\nOld.\n");

    const notes = await runWizard({
      select: ["Create new agent", "Project (.pi/agents/)", "Generate with Claude (recommended)"],
      input: ["Scouts the repo", "scout"],
    });

    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runAgent).mock.calls[0][2]).toContain("tools: read, grep, find, ls");
    expect(vi.mocked(runAgent).mock.calls[0][2]).toContain("extensions: false");
    expect(notes).not.toContain(`info: Created ${path}`);
    expect(notes.join("\n")).toContain(`${path} was not changed`);
    expect(readFileSync(path, "utf-8")).toBe("---\ndescription: old\n---\nOld.\n");
  });
});
