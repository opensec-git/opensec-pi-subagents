/**
 * A headless restart through the real extension (src/index.ts), mocked runner: what the last process left behind goes
 * on by itself, once, and the parent is told by id.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/mention-clone.js", () => ({ runMentionClone: vi.fn() }));

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runAgent } from "../src/agent-runner.js";
import { getAgentConfig } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { isOtherLiveProcess, selfIdentity } from "../src/process-identity.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
let hermetic: Hermetic | undefined;
const booted: Array<Map<string, any>> = [];
/** The parent session's entries, as its file would hold them across restarts. */
let entries: unknown[] = [];
/** The short id the parent sees, by internal id. */
const names = new Map<string, string>();
let runs: { id: string; prompt: string; options: any; finish: (text?: string) => void }[] = [];

const parent = () => join(process.cwd(), "parent.jsonl");
const sessionOf = (id: string) => join(process.cwd(), `${id}.jsonl`);
const leaves = new Map<string, string>();
let nextMessage = 0;
function line(file: string, message: unknown) {
  const parentId = leaves.get(file) ?? null;
  const id = String(++nextMessage);
  leaves.set(file, id);
  return JSON.stringify({ type: "message", id, parentId, timestamp: new Date(0).toISOString(), message }) + "\n";
}

beforeEach(() => {
  vi.stubEnv("PI_SUBAGENTS_AUTO_RESUME", "1");
  vi.stubEnv("PI_SUBAGENTS_RESUME_FILTER", undefined);
  names.clear();
  leaves.clear();
  entries = [];
  runs = [];
  vi.mocked(runAgent).mockReset();
  vi.mocked(runAgent).mockImplementation(
    (_c: any, _t: any, prompt: any, options: any) =>
      new Promise((resolve) => {
        const id = options.agentId as string;
        const file = sessionOf(id);
        if (!options.resumeSessionFile) {
          writeFileSync(
            file,
            `${JSON.stringify({ type: "session", version: 3, id: "0b9f3c1e-2a4d-4c8e-9f10-1a2b3c4d5e6f", timestamp: new Date(0).toISOString(), cwd: process.cwd() })}\n`,
          );
        }
        const session = {
          steer: vi.fn(async () => {}),
          dispose: vi.fn(),
          subscribe: () => () => {},
          messages: [],
          sessionManager: { getSessionFile: () => file, getLeafId: () => leaves.get(file) },
          model: { provider: "p", id: "m", name: "M" },
        } as any;
        options.onSessionCreated?.(session);
        appendFileSync(file, line(file, { role: "user", content: [{ type: "text", text: prompt }] }));
        const finish = (text = "done") => resolve({ responseText: text, session, aborted: false, steered: false } as any);
        options.signal?.addEventListener("abort", () => finish("half"));
        runs.push({ id, prompt, options, finish });
      }) as any,
  );
});

afterEach(async () => {
  for (const lifecycle of booted.splice(0)) await lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  vi.unstubAllEnvs();
  hermetic?.restore();
  hermetic = undefined;
});

const sessionCtx = (mode: string) =>
  ctx({
    mode,
    sessionManager: { getSessionId: () => "s1", getBranch: () => [...entries], getSessionFile: parent },
  });

async function boot(opts: { mode?: string; maxConcurrent?: number } = {}) {
  hermetic ??= hermeticDir({
    settings: { outputTranscript: false, schedulingEnabled: false, maxConcurrent: opts.maxConcurrent ?? 10 },
  });
  const b = makePi();
  b.pi.appendEntry.mockImplementation((customType: string, data: unknown) => {
    entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) });
  });
  subagentsExtension(b.pi);
  booted.push(b.lifecycle);
  const c = sessionCtx(opts.mode ?? "print");
  await b.lifecycle.get("session_start")({ reason: "startup" }, c);
  return {
    ...b,
    c,
    begin: async () =>
      (await b.lifecycle.get("before_agent_start")({ prompt: "continue" }, c))?.message as
        | { content: string; details: { ids: string[] } }
        | undefined,
    /** Return the internal ID used in the journal and the child session. */
    spawn: async (description: string, extra: Record<string, unknown> = {}) => {
      const answer = textOf(
        await b.tools
          .get("Agent")
          .execute(
            `tc-${description}`,
            { prompt: `task ${description}`, description, subagent_type: "Explore", run_in_background: true, ...extra },
            undefined,
            undefined,
            c,
          ),
      );
      const name = /Agent ID: (\S+)/.exec(answer)![1];
      const id = (globalThis as any)[MANAGER_KEY].getRecord(name).id as string;
      names.set(id, name);
      return id;
    },
  };
}

/** SIGKILL: nothing more is written, whatever runs is gone. */
function kill() {
  booted.length = 0;
  runs = [];
  delete (globalThis as any)[MANAGER_KEY];
}
const named = (type: string) => entries.filter((e: any) => e.customType === type).map((e: any) => e.data);

// Simulate a second process by giving its entries the identity of a real live process.
function markNewestLaunchAlive() {
  const launch = named("subagents:launch").at(-1);
  const running = named("subagents:running").at(-1);
  const owner = { host: launch.writer.host, pid: process.ppid, start: null };
  expect(isOtherLiveProcess(owner)).toBe(true);
  launch.writer = owner;
  running.writer = owner;
}

describe("interrupted attempts", () => {
  it.each(["malformed", "invalid", "foreign", "non-directory"])("reports blocked claims (%s) without suppressing healthy siblings", async kind => {
    const first = await boot();
    const blocked = await first.spawn("alpha");
    const healthy = await first.spawn("beta");
    await flush();
    kill();
    const next = await boot();
    const key = createHash("sha256").update(JSON.stringify([parent(), blocked])).digest("hex");
    const path = join(tmpdir(), `.pi-recovery-${key}`);
    const token = kind === "non-directory" ? path : join(path, "token");
    const owner = kind === "malformed" ? "{" : JSON.stringify(kind === "invalid"
      ? { host: selfIdentity().host } : { ...selfIdentity(), host: "another-host" });
    if (token !== path) mkdirSync(path);
    try {
      writeFileSync(token, owner);
      const notice = await next.begin();
      await flush();
      expect(runs.map(r => r.id)).toEqual([healthy]);
      expect(notice?.details.ids).toContain(blocked);
      expect(notice?.content).toContain(names.get(blocked));
      expect(notice?.content).toContain("Do NOT restart");
      expect(readFileSync(token, "utf8")).toBe(owner);
      expect(named("subagents:interrupted-notice").flatMap(entry => entry.ids)).not.toContain(blocked);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
    kill();
    await (await boot()).begin();
    await flush();
    expect(runs.filter(r => r.id === blocked)).toHaveLength(1);
  });

  it("never replay a started memory-only agent from scratch", async () => {
    hermetic = hermeticDir({
      settings: { rememberAgents: true, outputTranscript: false, schedulingEnabled: false },
      agentFiles: { ephemeral: "---\ndescription: in memory only\npersist_session: false\n---\nbody" },
    });
    vi.mocked(runAgent).mockImplementation(
      (_ctx, type, prompt, options) =>
        new Promise(() => {
          expect(getAgentConfig(type)?.persistSession).toBe(false);
          const sessionManager = SessionManager.inMemory();
          options.onSessionCreated?.({ sessionManager, model: { provider: "test", id: "test" }, messages: [] } as never);
          sessionManager.appendMessage({ role: "user", content: prompt, timestamp: 0 });
          runs.push({ id: options.agentId!, prompt, options, finish: () => {} });
        }),
    );
    const first = await boot();
    await first.spawn("sort", { subagent_type: "ephemeral" });
    await flush();
    expect(runs).toHaveLength(1);
    kill();
    const next = await boot();
    await next.begin();
    await flush();
    expect(runs).toHaveLength(0);
  });

  it("a second parent must not resume the live retry", async () => {
    const id = await (await boot()).spawn("review");
    await flush();
    kill();
    const retry = await boot();
    await retry.begin();
    await flush();
    expect(runs.map((r) => r.id)).toEqual([id]);
    markNewestLaunchAlive();
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    const concurrent = await boot();
    const notice = await concurrent.begin();
    expect.soft(notice?.content ?? "").not.toContain("resume it with the Agent tool");
    await concurrent.tools
      .get("Agent")
      .execute(
        "other",
        { resume: names.get(id), prompt: "continue review", run_in_background: true },
        undefined,
        undefined,
        concurrent.c,
      )
      .catch(() => {});
    await flush();
    expect(runs.map((r) => r.id)).toEqual([id]);
  });

  it("two parents opening before the first prompt must resume once", async () => {
    const id = await (await boot()).spawn("review");
    await flush();
    kill();
    const first = await boot();
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    const second = await boot();
    await first.begin();
    await flush();
    markNewestLaunchAlive();
    expect(runs.map((r) => r.id)).toEqual([id]);
    await second.begin();
    await flush();

    expect(runs.map((r) => [r.id, r.options.resumeSessionFile])).toEqual([[id, sessionOf(id)]]);
  });

  it("a delayed initialization after a deliberate stop should preserve that stop", async () => {
    let create!: () => void;
    vi.mocked(runAgent).mockImplementationOnce(
      (_ctx, _type, _prompt, options) =>
        new Promise(() => {
          create = () => {
            const file = sessionOf(options.agentId!);
            writeFileSync(file, JSON.stringify({ type: "session", version: 3 }) + "\n");
            options.onSessionCreated?.({
              sessionManager: { getSessionFile: () => file, getLeafId: () => undefined },
              model: { provider: "test", id: "test" },
              messages: [],
            } as never);
          };
        }),
    );
    const first = await boot();
    const id = await first.spawn("review");
    await flush();
    const [, stop] = first.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:stop");
    void stop({ requestId: "1", agentId: id });
    expect(named("subagents:stop-requested")).toEqual([{ id }]);
    expect(named("subagents:running")).toHaveLength(0);
    create();
    expect(named("subagents:running")).toHaveLength(1);
    kill();
    const second = await boot();
    expect((await second.begin())?.content ?? "").not.toContain("resume it with the Agent tool");
    expect(named("subagents:record").at(-1)?.stopCause).not.toBe("session-end");
  });
});
describe("competing Agent calls", () => {
  it("preserves the accepted queued resume when a competing call is rejected", async () => {
    const first = await boot({ maxConcurrent: 1 });
    const id = await first.spawn("first");
    await flush();
    runs[0].finish();
    await flush();
    await first.tools.get("get_subagent_result").execute("get", { agent_id: id }, undefined, undefined, first.c);
    const busy = await first.spawn("busy");
    await flush();
    const calls = await Promise.allSettled(
      ["alpha", "beta"].map((prompt) =>
        first.tools
          .get("Agent")
          .execute(
            prompt,
            { resume: id, prompt, description: prompt, run_in_background: true },
            undefined,
            undefined,
            first.c,
          ),
      ),
    );
    const accepted = calls.filter((c) => c.status === "fulfilled" && !c.value.isError);
    expect(accepted).toHaveLength(1);
    const winner = calls[0] === accepted[0] ? "alpha" : "beta";
    expect(named("subagents:running").at(-1)).toMatchObject({ id, queued: true });
    kill();
    const second = await boot();
    await second.begin();
    await flush();
    expect(runs.map((r) => r.id)).toEqual([busy]);
    runs[0].finish();
    await flush();
    expect(runs.find((r) => r.id === id)?.prompt).toBe(winner);
  });
});
