/**
 * session-files-e2e.test.ts — where subagent session files go, through REAL
 * pi sessions.
 *
 * - A persisted child is saved in a folder named after its parent session, so
 *   `pi --continue` and `/resume` (one level deep) see only the parent.
 * - After `/clone` copies the parent, a resume from the copy forks the child
 *   into the copy's folder instead of appending to the original's file, and
 *   later resumes from the copy continue that fork in place.
 *
 * Each run is one print-mode host on a persisted parent session; the faux
 * backend answers every model call. No network.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeCwd } from "../src/output-file.js";
import { agentCall, type FauxReply, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 90_000 });

const textOf = (m: { content?: unknown }): string =>
  typeof m.content === "string"
    ? m.content
    : ((m.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");

function lastUser(ctx: Context): string {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i];
    if (m.role === "user") return textOf(m as { content?: unknown });
  }
  return "";
}

/** `Agent` results after the last user message reading `prompt`: this turn's only. */
function agentResultsSince(ctx: Context, prompt: string): string[] {
  let start = 0;
  ctx.messages.forEach((m, i) => {
    if (m.role === "user" && textOf(m as { content?: unknown }) === prompt) start = i;
  });
  return ctx.messages.slice(start)
    .filter((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent")
    .map((m) => textOf(m as { content?: unknown }));
}

const agentIdIn = (text: string) => [...text.matchAll(/Agent ID: (\S+)/g)].at(-1)?.[1];
const jsonlIn = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
const headerOf = (file: string) => JSON.parse(readFileSync(file, "utf-8").split("\n", 1)[0]);

let home: string;
let cwd: string;
let sessionsDir: string;
let prev: { agentDir?: string; home?: string; cwd: string };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-files-home-"));
  cwd = mkdtempSync(join(tmpdir(), "subagents-files-cwd-"));
  sessionsDir = join(home, "parent-sessions");
  prev = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME, cwd: process.cwd() };
  process.env.PI_CODING_AGENT_DIR = home;
  new ProjectTrustStore(home).set(cwd, true);
  process.env.HOME = home;
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ outputTranscript: false }));
  writeFileSync(join(cwd, ".pi", "agents", "helper.md"), "---\ndescription: helper\ntools: read\n---\nYou are helper.\n");
});

afterEach(() => {
  process.chdir(prev.cwd);
  if (prev.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prev.agentDir;
  if (prev.home === undefined) delete process.env.HOME;
  else process.env.HOME = prev.home;
  rmSync(join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`, encodeCwd(cwd)), { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

/**
 * One run on the parent session, ended as quitting pi ends it. The parent
 * spawns `helper` with `helper-task`, or resumes `resume` with `childPrompt`;
 * the helper answers `answer`. Returns the helper's id.
 */
async function turn(
  sessionManager: SessionManager,
  root: string,
  childPrompt: string,
  answer: string,
  resume?: string,
): Promise<string | undefined> {
  let id: string | undefined;
  const run = await runPrintMode({
    prompt: root,
    cwd,
    live: false,
    isolateGlobals: false,
    maxModelCalls: 16,
    sessionManager,
    respond: (ctx): FauxReply => {
      // A headless restart resumes an interrupted helper itself, before the parent's first turn.
      if (lastUser(ctx) === childPrompt || lastUser(ctx).includes("has been started again")) return answer;
      const results = agentResultsSince(ctx, root);
      if (results.length === 0) {
        return agentCall({ subagent_type: "helper", description: "help", prompt: childPrompt, run_in_background: false, ...(resume ? { resume } : {}) });
      }
      id = agentIdIn(results[0]);
      return "Done.";
    },
  });
  await run.dispose();
  return id;
}

describe("subagent session files (real sessions)", () => {
  it("saves a child in its parent's folder, out of pi --continue and /resume", async () => {
    const parent = SessionManager.create(cwd, sessionsDir);
    const id = await turn(parent, "root-1", "helper-task", "HELPER-FIRST");
    expect(id).toBeDefined();
    const parentFile = parent.getSessionFile() as string;

    const children = jsonlIn(join(sessionsDir, parent.getSessionId()));
    expect(children).toHaveLength(1);
    expect(readFileSync(children[0], "utf-8")).toContain("helper-task");
    expect(headerOf(children[0]).parentSession).toBe(parentFile);

    // The child wrote last, as when the process dies mid-run: the newest
    // session pi can find must still be the parent's.
    const later = new Date(Date.now() + 60_000);
    utimesSync(children[0], later, later);
    expect(SessionManager.continueRecent(cwd, sessionsDir).getSessionFile()).toBe(parentFile);
    expect((await SessionManager.list(cwd, sessionsDir)).map((s) => s.path)).toEqual([parentFile]);
  });

  it.each(["torn", "advanced"])("resumes the saved branch after finding a %s session", async mode => {
    const parent = SessionManager.create(cwd, sessionsDir);
    const id = await turn(parent, "root-1", "helper-task", "HELPER-FIRST");
    expect(id).toBeDefined();
    const parentFile = parent.getSessionFile()!;
    const folder = join(sessionsDir, parent.getSessionId());
    const [original] = jsonlIn(folder);
    const child = SessionManager.open(original);
    child.appendCustomEntry("subagents:continuation");
    child.appendMessage({ role: "user", content: "SAVED-STEER", timestamp: 2 });
    if (mode === "torn") appendFileSync(original, '{"type":"message",');
    else child.appendMessage({ role: "user", content: "UNRELATED", timestamp: 3 });
    const before = readFileSync(original, "utf8");

    // Simulate losing the process just before the parent records completion.
    const lines = readFileSync(parentFile, "utf8").trimEnd().split("\n");
    const running = lines.findIndex(line => JSON.parse(line).customType === "subagents:running");
    expect(running).toBeGreaterThan(0);
    writeFileSync(parentFile, lines.slice(0, running + 1).join("\n") + "\n");
    await turn(SessionManager.open(parentFile), "root-2", "helper-again", "HELPER-SECOND", id);
    const copies = jsonlIn(folder).filter(file => file !== original);
    if (mode === "advanced") {
      expect(readFileSync(original, "utf8")).toBe(before);
      expect(copies).toHaveLength(1);
    } else {
      // Pi repairs a missing newline when it opens the file for appending.
      expect(copies).toHaveLength(0);
    }
    const restored = SessionManager.open(copies[0] ?? original).buildSessionContext().messages.map(textOf);
    expect(restored).toContain("HELPER-FIRST");
    expect(restored).toContain("SAVED-STEER");
    expect(restored).not.toContain("UNRELATED");
    // Asked to go on once, by the restart: the parent's own resume does not run it a second time at once.
    expect(restored.filter(text => text.includes("has been started again"))).toHaveLength(1);
    expect(restored).toContain("HELPER-SECOND");
  });

  it("forks a child resumed from a cloned parent once, and leaves the original's file to its own parent", async () => {
    const original = SessionManager.create(cwd, sessionsDir);
    const id = await turn(original, "root-1", "helper-task", "HELPER-FIRST");
    expect(id).toBeDefined();
    const [originalChild] = jsonlIn(join(sessionsDir, original.getSessionId()));

    // `/clone`: a copy of the parent, saved agent records included.
    const clone = SessionManager.forkFrom(original.getSessionFile() as string, cwd, sessionsDir);
    const cloneFile = clone.getSessionFile() as string;
    const cloneFolder = join(sessionsDir, clone.getSessionId());

    // Advance the original after cloning but before the clone opens the child.
    await turn(SessionManager.open(original.getSessionFile() as string), "original-only", "later-task", "ORIGINAL-ONLY", id);
    expect(readFileSync(originalChild, "utf-8")).toContain("ORIGINAL-ONLY");

    await turn(SessionManager.open(cloneFile), "root-2", "helper-again", "HELPER-SECOND", id);
    expect(readFileSync(originalChild, "utf-8")).not.toContain("helper-again");
    const [copy, ...extra] = jsonlIn(cloneFolder);
    expect(extra).toEqual([]);
    expect(headerOf(copy).parentSession).toBe(cloneFile);
    const copyText = readFileSync(copy, "utf-8");
    expect(copyText).toContain("HELPER-FIRST");
    expect(copyText).not.toContain("ORIGINAL-ONLY");
    expect(copyText).toContain("helper-again");

    // The clone's next resume continues its copy rather than forking again.
    await turn(SessionManager.open(cloneFile), "root-3", "helper-third", "HELPER-THIRD", id);
    expect(jsonlIn(cloneFolder)).toEqual([copy]);
    expect(readFileSync(copy, "utf-8")).toContain("helper-third");

    // The original parent still continues its own file in place.
    await turn(SessionManager.open(original.getSessionFile() as string), "root-4", "helper-fourth", "HELPER-FOURTH", id);
    expect(jsonlIn(join(sessionsDir, original.getSessionId()))).toEqual([originalChild]);
    const originalText = readFileSync(originalChild, "utf-8");
    expect(originalText).toContain("helper-fourth");
    expect(originalText).not.toContain("helper-third");
  });
});
