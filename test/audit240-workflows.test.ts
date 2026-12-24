import { expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import type { WorkflowJournalEntry } from "../src/workflow/journal.js";
import { runWorkflow, type WorkflowControl } from "../src/workflow/runtime.js";
import { ctx, hermeticDir, makePi } from "./helpers/boot-extension.js";

vi.mock("../src/agent-runner.js", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));
const header = 'export const meta = { name: "probe", description: "a probe" };\n';

it("honors a skip accepted during the agent's gate", async () => {
  const root = hermeticDir();
  registerAgents(new Map());
  const manager = new AgentManager();
  try {
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: { dispose: vi.fn() } as never,
      aborted: false,
      steered: false,
    });
    const { pi } = makePi();
    let control: WorkflowControl;
    let accepted: boolean | undefined;
    let aborted: boolean | undefined;
    pi.exec.mockImplementation(async (_cmd: string, args: string[], options: { signal: AbortSignal }) => {
      if (args.at(-1) === "mockGate") {
        accepted = control.skip(0);
        aborted = options.signal.aborted;
      }
      return { stdout: "", stderr: "", code: 0, killed: false };
    });
    const entries: WorkflowJournalEntry[] = [];
    const result = await runWorkflow({
      script: header + 'return await agent("test", { gate: "mockGate" });',
      host: createWorkflowHost({ pi, ctx: ctx(), manager, workflowId: "wf_123456abcdef" }),
      onControl: (c) => {
        control = c;
      },
      journal: { append: (entry) => entries.push(entry) },
    });
    expect(accepted).toBe(true);
    expect({ value: result.value, aborted, journaledSuccess: entries[0].ok }).toEqual({
      value: null,
      aborted: true,
      journaledSuccess: false,
    });
  } finally {
    await manager.dispose();
    root.restore();
  }
});

it("keeps the original slot of a successful identical call when a sibling is interrupted", async () => {
  const script = header + 'return await parallel([() => agent("same"), () => agent("same")]);';
  const controller = new AbortController();
  const entries: WorkflowJournalEntry[] = [];
  const first = await runWorkflow({
    script,
    signal: controller.signal,
    concurrency: 2,
    host: {
      async spawnAgent({ index, signal }) {
        if (index === 0) await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
        return { ok: true, text: "original-" + index };
      },
      abortAgent() {},
    },
    journal: {
      append(entry) {
        entries.push(entry);
        queueMicrotask(() => controller.abort());
      },
    },
  });
  expect(first.status).toBe("killed");
  expect(entries.map((e) => e.index)).toEqual([1]);
  const reran: number[] = [];
  const second = await runWorkflow({
    script,
    journal: { entries },
    host: {
      async spawnAgent({ index }) {
        reran.push(index);
        return { ok: true, text: "fresh-" + index };
      },
      abortAgent() {},
    },
  });
  expect({ reran, value: second.value }).toEqual({ reran: [0], value: ["fresh-0", "original-1"] });
});
