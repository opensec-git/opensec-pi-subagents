import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { driveSession } from "../src/agent-runner.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

const cut = (text: string) => fauxAssistantMessage(text || [], { stopReason: "length" });
const stop = (text: string) => fauxAssistantMessage(text || [], { stopReason: "stop" });

async function run(steps: FauxResponseStep[], options: { compact?: boolean; steer?: string } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "r5-"));
  const provider = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
  const model = provider.getModel();
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: !!options.compact, keepRecentTokens: 1 },
    retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  try {
    await loader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir: cwd, model, ...fauxModelBackend(model), settingsManager,
      sessionManager: SessionManager.inMemory(cwd), resourceLoader: loader, tools: [],
    });
    try {
      await session.bindExtensions({});
      if (options.compact) {
        provider.setResponses([stop("a prior report from a different request")]);
        await session.prompt("warmup");
      }
      provider.setResponses(steps);
      let retried = false;
      let steered = false;
      session.subscribe((event) => {
        if (event.type === "compaction_end" && event.willRetry) retried = true;
        if (event.type === "agent_settled" && options.steer && !steered) {
          steered = true;
          void session.steer(options.steer);
        }
      });
      const result = await driveSession(session, "Give the measured temperature", {});
      if (options.compact) expect(retried).toBe(true);
      expect(provider.getPendingResponseCount()).toBe(0);
      return result;
    } finally {
      session.dispose();
    }
  } finally {
    provider.unregister();
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("control: a direct continuation works", async () => {
  const result = await run([cut("12."), stop("34 C")]);
  expect(result).toMatchObject({ responseText: "12.34 C", failure: undefined });
});
it("a textless length stop must not clear continuation state", async () => {
  const result = await run([cut("12."), cut(""), stop("")]);
  expect(result.responseText).toBe("12.");
  expect(result.failure).toBeDefined();
});
it("a textless length stop must not split a number", async () => {
  const result = await run([cut("12."), cut(""), stop("34 C")]);
  expect(result).toMatchObject({ responseText: "12.34 C", failure: undefined });
});
it("a successful Pi overflow retry replaces the superseded attempt", async () => {
  const result = await run([cut("It is 12."), stop("History summary"), stop("Turn summary"), stop("It is 12.34 C")], { compact: true });
  expect(result).toMatchObject({ responseText: "It is 12.34 C", failure: undefined });
});
it("a late steer with an empty acknowledgement cannot make a cut reply complete", async () => {
  const result = await run([cut("12."), stop(""), stop(""), stop("")], { steer: "Keep the original units." });
  expect(result.failure).toBe("the model's final reply was empty");
});
