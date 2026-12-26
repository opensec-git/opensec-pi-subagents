/**
 * A steer that reaches a running agent after pi's last read of its steering
 * queue, with the REAL runAgent, a real pi session and a faux model. No
 * network, no provider keys.
 *
 * pi reads the queue after each turn and once more before the run settles; a
 * steer queued from `agent_settled` on is never read, while `steer()` has
 * already reported it delivered. The run must answer it before it settles.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { setRememberAgents } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentConfig } from "../src/types.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

const LATE = "LATE STEER: also say banana";

function userTexts(context: { messages: Array<{ role: string; content: unknown }> }): string {
  return context.messages
    .filter(m => m.role === "user")
    .map(m => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

describe("a steer that arrives after the final turn's queue read (real session)", () => {
  let faux: ReturnType<typeof registerFauxProvider>;
  let ctx: any;
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const pi: any = { exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) };
  let manager: AgentManager | undefined;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "late-steer-"));
    for (const key of ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "HOME"]) saved[key] = process.env[key];
    process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
    process.env.PI_CODING_AGENT_SESSION_DIR = join(dir, "sessions");
    process.env.HOME = dir;
    setRememberAgents(true);
    faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
    const model = faux.getModel();
    const { modelRegistry, modelRuntime } = fauxModelBackend(model);
    (modelRegistry as { runtime?: unknown }).runtime = modelRuntime;
    faux.setResponses(Array.from({ length: 8 }, () => (context: any) =>
      fauxAssistantMessage([fauxText(userTexts(context).includes(LATE) ? "banana" : "done")], { stopReason: "stop" })));
    ctx = { cwd: dir, getSystemPrompt: () => "", model, modelRegistry };
    registerAgents(new Map([["plain", {
      name: "plain", description: "plain", builtinToolNames: [], skills: false,
      extensions: false, systemPrompt: "x", promptMode: "replace",
      inheritContext: false, runInBackground: true, isolated: false,
    } as unknown as AgentConfig]]));
  });

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
  });

  afterAll(() => {
    faux.unregister();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is answered in the same run instead of being left in pi's queue", async () => {
    manager = new AgentManager(undefined, 5);
    let delivered: boolean | undefined;
    const id = manager.spawn(pi, ctx, "plain", "go", {
      description: "late",
      isBackground: true,
      // `agent_settled` comes after pi's last read of the steering queue.
      onSessionCreated: (session) => {
        const unsub = session.subscribe((event) => {
          if (event.type !== "agent_settled" || delivered !== undefined) return;
          unsub();
          delivered = manager!.steer(id, LATE);
        });
      },
    });
    await manager.getRecord(id)!.promise;
    const record = manager.getRecord(id)!;
    expect(delivered).toBe(true);
    expect(record.status).toBe("completed");
    // The first answer is kept; the reply to the steer follows it.
    expect(record.result).toBe("done\n\nbanana");
    expect(record.session?.getSteeringMessages?.() ?? []).toEqual([]);
  }, 30_000);
});
