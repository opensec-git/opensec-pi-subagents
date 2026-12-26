import { afterEach, beforeEach, expect, it, vi } from "vitest";
import subagentsExtension from "../src/index.js";
import * as runtime from "../src/workflow/runtime.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

let hermetic: Hermetic;
beforeEach(() => {
  hermetic = hermeticDir({ settings: { workflowsEnabled: true } });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  hermetic.restore();
});

// Control the worker clock independently of Pi's tool-batch boundary.
function boot() {
  const { pi, tools, lifecycle } = makePi();
  subagentsExtension(pi);
  const parent = new AbortController();
  const context = ctx({ cwd: hermetic.dir, signal: parent.signal });
  const worker = vi.spyOn(runtime, "runWorkflow");
  async function launch(toolCallId: string) {
    let finish!: () => void;
    let startChild!: () => void;
    worker.mockImplementationOnce(options => new Promise(resolve => {
      startChild = () => options.onProgress?.([{ type: "workflow_agent", index: 0, label: "child", state: "start" }]);
      finish = () => resolve({
        status: "completed", meta: { name: "probe", description: "probe" }, value: toolCallId,
        progress: [], agentCount: 0, replayedCount: 0,
      });
    }));
    const script = 'export const meta = { name: "probe", description: "probe" }; return 17;';
    const { details } = await tools.get("SubagentWorkflow").execute(toolCallId, { script }, undefined, undefined, context);
    return { finish, startChild, result: { toolName: "SubagentWorkflow", toolCallId, details } };
  }
  const boundary = (toolResults: unknown[]) => {
    const nextRequest = vi.fn();
    const end = lifecycle.get("turn_end")({ message: { role: "assistant", stopReason: "toolUse" }, toolResults }, context);
    Promise.resolve(end).then(nextRequest);
    return nextRequest;
  };
  return { launch, boundary, parent, send: pi.sendMessage };
}

it("sends a quick result once, before the very next request, without waiting out the deadline", async () => {
  const { launch, boundary, send } = boot();
  const quick = await launch("quick");
  const next = boundary([quick.result]);
  await vi.advanceTimersByTimeAsync(5);
  expect(next).not.toHaveBeenCalled();
  quick.finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(send.mock.calls[0][0].content).toContain("<result>quick</result>");
  expect(send).toHaveBeenCalledBefore(next);
  boundary([]);
  await vi.advanceTimersByTimeAsync(250);
  expect(send).toHaveBeenCalledOnce();
});

it("shares 25 ms across launches and keeps late completions deliverable", async () => {
  const { launch, boundary, send } = boot();
  const first = await launch("first");
  const slow = await launch("slow");
  const next = boundary([first.result, slow.result]);
  await vi.advanceTimersByTimeAsync(10);
  first.finish();
  await vi.advanceTimersByTimeAsync(14);
  expect(next).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(next).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0].content).toContain("<result>first</result>");
  slow.finish();
  await vi.advanceTimersByTimeAsync(0);
  boundary([]);
  expect(send.mock.calls[1][0].content).toContain("<result>slow</result>");
});

it("skips ordinary tools and releases each workflow as soon as its first child starts", async () => {
  const { launch, boundary, send } = boot();
  const running = await launch("running");
  const ordinary = boundary([{ toolName: "Agent" }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(ordinary).toHaveBeenCalledOnce();
  running.startChild();
  const launching = await launch("launching");
  const next = boundary([running.result, launching.result]);
  await vi.advanceTimersByTimeAsync(1);
  expect(next).not.toHaveBeenCalled();
  launching.startChild();
  await vi.advanceTimersByTimeAsync(0);
  expect(next).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it("delivers a queued result immediately even if the batch has another launch", async () => {
  const { launch, boundary, send } = boot();
  const quick = await launch("quick");
  const slow = await launch("slow");
  quick.finish();
  await vi.advanceTimersByTimeAsync(0);
  const next = boundary([quick.result, slow.result]);
  await vi.advanceTimersByTimeAsync(0);
  expect(next).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledBefore(next);
});

it("releases an interrupted parent without flushing into the cancelled turn", async () => {
  const { launch, boundary, parent, send } = boot();
  const quick = await launch("quick");
  const slow = await launch("slow");
  const next = boundary([quick.result, slow.result]);
  quick.finish();
  await vi.advanceTimersByTimeAsync(1);
  parent.abort();
  await vi.advanceTimersByTimeAsync(0);
  expect(next).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});
