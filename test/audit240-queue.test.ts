import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { AgentManager, managerServices } from "../src/agent-manager.js";
import subagentsExtension from "../src/index.js";
import { ctx, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

for (const evict of [false, true]) {
  it(`stopping a queued resume keeps the earlier conversation resumable, evict=${evict}`, async () => {
    const dir = hermeticDir({ settings: { schedulingEnabled: false, maxConcurrent: 1, outputTranscript: false } });
    const boot = makePi();
    const context = ctx();
    const key = Symbol.for("pi-subagents:manager");
    const globals = globalThis as Record<symbol, AgentManager>;
    const call = async (tool: string, args: Record<string, unknown>) =>
      textOf(await boot.tools.get(tool).execute("tc", args, undefined, undefined, context));
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    try {
      vi.useFakeTimers({ toFake: ["setInterval"] });
      const spy = vi.spyOn(AgentManager.prototype, "setVisibleOwner");
      subagentsExtension(boot.pi);
      await boot.lifecycle.get("session_start")?.({ type: "session_start" }, context);
      const manager = spy.mock.instances[0] as unknown as AgentManager;
      spy.mockRestore();
      const path = join(dir.dir, "child.jsonl");
      writeFileSync(path, JSON.stringify({ type: "session", version: 3, id: "child", cwd: dir.dir }) + "\n");
      manager.useServices({
        ...managerServices(),
        async runAgent(_, __, prompt, opts) {
          const session = { messages: [], dispose() {}, sessionManager: { getSessionFile: () => path } } as unknown as AgentSession;
          opts?.onSessionCreated?.(session);
          if (prompt === "blocker") await hold;
          return { session, responseText: "answered " + prompt, aborted: false, steered: false };
        },
        async resumeAgent(_, prompt) { return { text: "answered " + prompt }; },
      });
      const spawn = (prompt: string, bg: boolean) => call("Agent", { description: prompt, prompt, subagent_type: "general-purpose", run_in_background: bg });
      expect(await spawn("first", false)).toContain("answered first");
      const first = manager.listAgents()[0];
      const resume = first.shortId;
      if (evict) {
        first.completedAt = Date.now() - 11 * 60_000;
        vi.advanceTimersByTime(60_000);
        expect(manager.findTombstone(first.id)?.sessionFile).toBe(path);
      }
      await spawn("blocker", true);
      expect(await call("Agent", { resume, prompt: "second", run_in_background: true })).toContain("queued");
      await call("stop_subagent", { agent_id: resume });
      expect(manager.getRecord(first.id)?.status).toBe("stopped");
      if (evict) expect(manager.findTombstone(first.id)?.sessionFile).toBe(path);
      expect(await call("Agent", { resume, prompt: "third", run_in_background: false })).toContain("answered third");
    } finally {
      vi.useRealTimers();
      release();
      await globals[key]?.waitForAll();
      await boot.lifecycle.get("session_shutdown")?.({}, context);
      delete globals[key];
      dir.restore();
    }
  });
}
