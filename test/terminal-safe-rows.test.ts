/**
 * terminal-safe-rows.test.ts — text a model, a script or an agent file wrote
 * reaches the main screen's rows without escape sequences, control characters
 * or line breaks, and every row stays within the width it was given.
 *
 * The theme here is the identity, so any ESC in the output came from the input.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import subagentsExtension from "../src/index.js";
import type { AgentRecord } from "../src/types.js";
import { createMentionProvider, mentionRoster } from "../src/ui/agent-mention.js";
import { type AgentActivity, AgentWidget, describeActivity } from "../src/ui/agent-widget.js";
import { FleetList } from "../src/ui/fleet-list.js";
import { sanitizeTerminalLine } from "../src/ui/terminal-text.js";
import { type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

/** An OSC 52 clipboard write, a screen clear, a carriage return, a tab and a line break. */
const HOSTILE = "evil\u001b]52;c;aGk=\u0007 x\u001b[2J\r\tsecond\nline";
const UNSAFE = /[\u0000-\u001f\u007f-\u009f]/;
/** SGR sequences: `truncateToWidth` writes a reset before its ellipsis, and none came from the input. */
const SGR = /\u001b\[[\d;]*m/g;
const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

function expectSafeRows(lines: string[], width: number): void {
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line.replace(SGR, "")).not.toMatch(UNSAFE);
    expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
}

function record(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "a1",
    type: "general-purpose",
    description: HOSTILE,
    status: "running",
    toolUses: 1,
    startedAt: Date.now() - 1000,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    session: {},
    isBackground: true,
    ...over,
  } as AgentRecord;
}

describe("sanitizeTerminalLine", () => {
  it("drops escape sequences and folds tabs and line breaks to spaces", () => {
    expect(sanitizeTerminalLine(HOSTILE)).toBe("evil x second line");
  });

  it("returns clean text unchanged", () => {
    expect(sanitizeTerminalLine("plain name")).toBe("plain name");
  });
});

describe("fleet list rows", () => {
  // At 30 columns the stats leave no room for the name at all.
  it.each([[80, true], [30, false]])("cleans a workflow's meta.name and an agent's description at width %i", (width, nameFits) => {
    const fleet = new FleetList({ listAgents: () => [record()] } as unknown as AgentManager, new Map());
    let factory: any;
    fleet.setUICtx({
      setWidget: (_k: string, f: any) => { factory = f; },
      onTerminalInput: () => () => {},
      getEditorText: () => "",
      notify() {},
      custom: async () => undefined,
    } as any);
    fleet.setWorkflowSource(
      () => [{ id: "wf_1", name: HOSTILE, status: "running", doneCount: 0, totalCount: 1, startedAt: Date.now(), tokens: 0 }],
      () => {},
    );
    fleet.update();
    const lines: string[] = factory({ requestRender() {} }, theme).render(width);
    expectSafeRows(lines, width);
    if (nameFits) expect(lines.join("\n")).toContain("evil x");
    fleet.dispose();
  });
});

describe("agent widget rows", () => {
  it.each([100, 40])("cleans descriptions, the activity preview and errors at width %i", width => {
    const now = Date.now();
    const records = [
      record({ id: "run" }),
      record({ id: "err", status: "error", error: HOSTILE, completedAt: now }),
    ];
    const activity = new Map<string, AgentActivity>([
      ["run", { activeTools: new Map(), toolUses: 0, responseText: `${HOSTILE.replace("\n", " ")}\nnext`, turnCount: 1 }],
    ]);
    const widget = new AgentWidget({ listAgents: () => records } as unknown as AgentManager, activity, () => "all");
    let factory: any;
    widget.setUICtx({ setStatus() {}, setWidget: (_k, c) => { factory = c; } });
    widget.markFinished("err");
    widget.update();
    const lines: string[] = factory({ terminal: { columns: width }, requestRender() {} }, theme).render();
    expectSafeRows(lines, width);
    expect(lines.join("\n")).toContain("evil x");
    widget.dispose();
  });

  it("describeActivity's preview carries no escape sequence", () => {
    expect(describeActivity(new Map(), `${HOSTILE.replace("\n", " ")}\nnext`)).not.toMatch(UNSAFE);
  });
});

describe("tool and message renderers", () => {
  let hermetic: Hermetic | undefined;
  afterEach(() => {
    hermetic?.restore();
    hermetic = undefined;
  });

  function boot() {
    hermetic = hermeticDir({ settings: { schedulingEnabled: false, workflowsEnabled: true } });
    const booted = makePi();
    subagentsExtension(booted.pi);
    const renderers = new Map<string, any>(booted.pi.registerMessageRenderer.mock.calls.map((c: any[]) => [c[0], c[1]]));
    return { tools: booted.tools, renderers };
  }

  const width = 60;
  const agentDetails = {
    displayName: "Agent", description: HOSTILE, subagentType: "general-purpose",
    toolUses: 1, tokens: "", durationMs: 10, agentId: "a1",
  };

  it("cleans the Agent call line", () => {
    const { tools } = boot();
    const lines: string[] = tools.get("Agent").renderCall(
      { subagent_type: "general-purpose", description: HOSTILE, prompt: "p" },
      { ...theme, getBgAnsi: () => "" },
      { isPartial: false, isError: false },
    ).render(200);
    expectSafeRows(lines, 200);
    expect(lines).toHaveLength(1);
  });

  it.each([
    ["an expanded completed result", { status: "completed" }, true, false],
    ["an error", { status: "error", error: HOSTILE }, false, false],
    ["a running row's activity", { status: "running", activity: describeActivity(new Map(), HOSTILE) }, false, false],
    ["a pre-execution failure", {}, false, true],
    ["a status with no rendering of its own", { status: "queued" }, false, false],
  ])("cleans the Agent result for %s", (_name, details, expanded, isError) => {
    const { tools } = boot();
    const lines: string[] = tools.get("Agent").renderResult(
      { content: [{ type: "text", text: HOSTILE }], details: { ...agentDetails, ...details } },
      { expanded, isPartial: false },
      theme,
      { isError },
    ).render(width);
    expectSafeRows(lines, width);
  });

  it("cleans the SubagentWorkflow call line", () => {
    const { tools } = boot();
    const script = `export const meta = { name: ${JSON.stringify(HOSTILE)}, description: "d" };\n`;
    const lines: string[] = tools.get("SubagentWorkflow").renderCall({ script }, theme, { isPartial: false }).render(200);
    expectSafeRows(lines, 200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("evil x");
  });

  it("cleans the SubagentWorkflow error result", () => {
    const { tools } = boot();
    const lines: string[] = tools.get("SubagentWorkflow").renderResult(
      { content: [{ type: "text", text: HOSTILE }], details: {} },
      { expanded: false, isPartial: false },
      theme,
      { isError: true },
    ).render(width);
    expectSafeRows(lines, width);
  });

  it.each([false, true])("cleans a completion notification (expanded: %s)", expanded => {
    const { renderers } = boot();
    const details = {
      id: "a1", description: HOSTILE, status: "completed", toolUses: 1, turnCount: 1,
      totalTokens: 10, durationMs: 10, resultPreview: HOSTILE,
    };
    const lines: string[] = renderers.get("subagent-notification")({ details }, { expanded }, theme).render(width);
    expectSafeRows(lines, width);
    // Line 1 is the description, one row however many breaks it held.
    expect(lines[0]).toContain("evil x second line");
  });
});

describe("@ mention suggestions", () => {
  it("cleans an agent's description in the suggestion text", async () => {
    const manager = { listAgents: () => [record({ handle: "explore" } as Partial<AgentRecord>)], listTombstones: () => [] };
    const current = { getSuggestions: vi.fn().mockResolvedValue(null), applyCompletion: vi.fn(), shouldTriggerFileCompletion: vi.fn() };
    const provider = createMentionProvider(current as any, () => mentionRoster(manager as unknown as AgentManager, []), () => true);
    const result = await provider.getSuggestions(["@ex"], 0, 3, { signal: new AbortController().signal });
    expect(result?.items.length).toBeGreaterThan(0);
    for (const item of result?.items ?? []) expect(item.description ?? "").not.toMatch(UNSAFE);
  });
});
