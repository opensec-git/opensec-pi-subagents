import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { sessionTaskDir } from "../src/output-file.js";
import { isOtherLiveProcess, selfIdentity } from "../src/process-identity.js";
import { journalKey } from "../src/workflow/journal.js";
import { ctx, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

vi.mock("../src/agent-runner.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

it("rejects explicit resume of a workflow another live process still owns", async () => {
  const root = hermeticDir({ settings: { workflowsEnabled: true, outputTranscript: false } });
  const boot = makePi();
  try {
    const id = "wf_123456abcdef";
    const writer = { host: selfIdentity().host, pid: process.ppid, start: null };
    expect(isOtherLiveProcess(writer)).toBe(true);
    const entries = [
      {
        type: "custom",
        customType: "subagents:workflow-run",
        data: { id, owner: "s1", name: "example", status: "running", hasArgs: false, writer },
      },
    ];
    const context = ctx({
      sessionManager: {
        getSessionId: () => "s1",
        getBranch: () => entries,
        getEntries: () => entries,
      },
    });
    const dir = sessionTaskDir(context.cwd, "s1");
    writeFileSync(
      join(dir, id + ".workflow.js"),
      'export const meta = { name: "example", description: "a probe" };\nawait agent("first"); return await agent("still in progress");',
    );
    writeFileSync(
      join(dir, id + ".workflow.jsonl"),
      JSON.stringify({
        index: 0,
        after: 0,
        key: journalKey({ prompt: "first" }),
        ok: true,
        text: "cached",
      }) + "\n",
    );
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: { dispose: vi.fn() } as never,
      aborted: false,
      steered: false,
    });
    subagentsExtension(boot.pi);
    await boot.lifecycle.get("session_start")({ reason: "startup" }, context);
    expect(await boot.lifecycle.get("before_agent_start")({}, context)).toBeUndefined();
    const reply = await boot.tools
      .get("SubagentWorkflow")
      .execute("call", { resumeFromRunId: id }, undefined, undefined, context);
    if (reply.details?.taskId) await vi.waitFor(() => expect(runAgent).toHaveBeenCalled(), { timeout: 2000 });
    expect({ reply: textOf(reply).split("\n")[0], calls: vi.mocked(runAgent).mock.calls.map((c) => c[2]) }).toEqual({
      reply: expect.stringMatching(/still running|active/i),
      calls: [],
    });
  } finally {
    await boot.lifecycle.get("session_shutdown")?.({ reason: "quit" });
    root.restore();
  }
});
