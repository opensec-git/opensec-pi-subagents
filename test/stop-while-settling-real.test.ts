/**
 * Stopping an agent whose extension holds it in `agent_before_settle`, with the
 * REAL runAgent, a real pi session, a faux model and a real extension
 * (test/fixtures/ext-settle-wait.mjs). No network.
 *
 * Pi passes that handler no abort signal, so without a word from the runner the
 * wait outlives the stop: the agent holds its slot until the stop grace runs out,
 * and its session (with the jobs its extensions started) stays alive after that.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentConfig } from "../src/types.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

const WAIT_EXT = resolve(fileURLToPath(new URL("./fixtures/ext-settle-wait.mjs", import.meta.url)));
const probe = { waiting: 0, released: 0, aborted: [] as boolean[], early: false, proceed: undefined as (() => void) | undefined, starts: 0, stops: 0 };

describe("an agent stopped while an extension holds it before it settles (real session)", () => {
  let faux: ReturnType<typeof registerFauxProvider>;
  let ctx: ExtensionContext;
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false }) } as unknown as ExtensionAPI;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "stop-while-settling-"));
    for (const key of ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "HOME"]) saved[key] = process.env[key];
    process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
    process.env.PI_CODING_AGENT_SESSION_DIR = join(dir, "sessions");
    process.env.HOME = dir;
    (globalThis as { __extSettleWait?: typeof probe }).__extSettleWait = probe;
    faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
    const model = faux.getModel();
    const { modelRegistry, modelRuntime } = fauxModelBackend(model);
    (modelRegistry as { runtime?: unknown }).runtime = modelRuntime;
    faux.setResponses(Array.from({ length: 8 }, () => () => fauxAssistantMessage([fauxText("the answer")], { stopReason: "stop" })));
    ctx = { cwd: dir, getSystemPrompt: () => "", model, modelRegistry } as unknown as ExtensionContext;
    registerAgents(new Map([["holder", {
      name: "holder", description: "holder", builtinToolNames: [], skills: false,
      extensions: [WAIT_EXT], systemPrompt: "x", promptMode: "replace",
      inheritContext: false, runInBackground: false, isolated: false,
    } as unknown as AgentConfig]]));
  });
  beforeEach(() => { Object.assign(probe, { waiting: 0, released: 0, aborted: [], early: false, proceed: undefined, starts: 0, stops: 0 }); });

  afterAll(() => {
    faux.unregister();
    delete (globalThis as { __extSettleWait?: typeof probe }).__extSettleWait;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops jobs even before the wait starts and reactivates them on resume", async () => {
    probe.early = true;
    const manager = new AgentManager(undefined, 1);
    try {
      const id = manager.spawn(pi, ctx, "holder", "go", { description: "early", isBackground: true });
      await vi.waitFor(() => expect(probe.proceed).toBeDefined(), { timeout: 10_000 });
      manager.abort(id, "parent");
      probe.proceed?.();
      await vi.waitFor(() => expect(manager.isRunActive(id)).toBe(false), { timeout: 3_000 });
      expect(probe).toMatchObject({ starts: 1, stops: 1, waiting: 0, aborted: [true] });
      const resumed = await manager.resume(id, "continue");
      expect(resumed?.status).toBe("completed");
      expect(probe).toMatchObject({ starts: 2, stops: 1, aborted: [true, false] });
    } finally {
      probe.proceed?.();
      await manager.dispose();
    }
  }, 20_000);

  it("settles at once, keeps its answer, and leaves a held sibling alone", async () => {
    const manager = new AgentManager(undefined, 5);
    try {
      const stopped = manager.spawn(pi, ctx, "holder", "go", { description: "A", isBackground: true });
      const sibling = manager.spawn(pi, ctx, "holder", "go", { description: "B", isBackground: true });
      await vi.waitFor(() => expect(probe.waiting).toBe(2), { timeout: 10_000 });

      manager.abort(stopped, "parent");
      // Well inside the 20 s grace after which a run that never settles is abandoned.
      await vi.waitFor(() => expect(manager.isRunActive(stopped)).toBe(false), { timeout: 3_000 });
      expect(manager.getRecord(stopped)).toMatchObject({ status: "stopped", result: "the answer" });
      expect(probe).toMatchObject({ released: 1, aborted: [true] });
      expect(manager.isRunActive(sibling)).toBe(true);

      manager.abort(sibling, "parent");
      await vi.waitFor(() => expect(manager.isRunActive(sibling)).toBe(false), { timeout: 3_000 });
      expect(probe).toMatchObject({ released: 2, aborted: [true, true] });
    } finally {
      await manager.dispose();
    }
  }, 30_000);
});
