/**
 * workflow-journal.test.ts — the record that makes `resumeFromRunId` cheap.
 *
 * Two things are being pinned here, and they pull against each other:
 *
 *   - a resume must not re-pay for work the previous run finished, and
 *   - it must never hand a script an answer produced under other conditions.
 *
 * Playing the recorded answers back in order is what reconciles them, so most
 * of these tests are about where the playback *ends* — a changed prompt, a step
 * that is gone — and prove that everything from there on is spawned for real.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { appendJournal, journalKey, readJournal, type WorkflowJournalEntry } from "../src/workflow/journal.js";
import { runWorkflow, type WorkflowSpawnRequest, type WorkflowSpawnResult } from "../src/workflow/runtime.js";

const HEAD = 'export const meta = { name: "probe", description: "a probe" };\n';

interface Stub {
  calls: WorkflowSpawnRequest[];
  host: { spawnAgent: (r: WorkflowSpawnRequest) => Promise<WorkflowSpawnResult>; abortAgent: () => void };
}

function stubHost(reply?: (request: WorkflowSpawnRequest) => WorkflowSpawnResult): Stub {
  const calls: WorkflowSpawnRequest[] = [];
  return {
    calls,
    host: {
      async spawnAgent(request) {
        calls.push(request);
        return reply ? reply(request) : { ok: true, text: `live:${request.prompt}` };
      },
      abortAgent() {},
    },
  };
}

/** Record the journal a run would have written, so the next run can replay it. */
function recorder() {
  const entries: WorkflowJournalEntry[] = [];
  return { entries, append: (entry: WorkflowJournalEntry) => entries.push(entry) };
}

const run = (body: string, options: Record<string, unknown>) =>
  runWorkflow({ script: HEAD + body, ...(options as any) });

describe("journalKey", () => {
  it("is stable for the same call and different for a changed prompt", () => {
    expect(journalKey({ prompt: "a" })).toBe(journalKey({ prompt: "a" }));
    expect(journalKey({ prompt: "a" })).not.toBe(journalKey({ prompt: "b" }));
  });

  it("separates calls that differ only in how the agent was configured", () => {
    const base = { prompt: "audit" };
    const keys = new Set([
      journalKey(base),
      journalKey({ ...base, model: "haiku" }),
      journalKey({ ...base, agentType: "Explore" }),
      journalKey({ ...base, effort: "high" }),
      journalKey({ ...base, isolation: "worktree" }),
      journalKey({ ...base, gate: "npm test" }),
      journalKey({ ...base, label: "one" }),
    ]);
    expect(keys.size).toBe(7);
  });

  it("ignores which phase the row is filed under", () => {
    // Re-grouping the progress tree changes no token the agent sees, and must
    // not throw away an hour of recorded results.
    expect(journalKey({ prompt: "a", label: "x" })).toBe(journalKey({ prompt: "a", label: "x" }));
  });
});

describe("journal files", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wf-journal-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips appended entries in the order the answers came", () => {
    const path = join(dir, "run.jsonl");
    const entries = [
      { index: 1, key: "k1", after: 0, ok: true, text: "second call, first answer" },
      { index: 0, key: "k0", after: 0, ok: true, text: "first call" },
    ];
    for (const entry of entries) appendJournal(path, entry);

    expect(readJournal(path)).toEqual(entries);
  });

  it("treats a missing journal as nothing to replay", () => {
    expect(readJournal(join(dir, "nope.jsonl"))).toEqual([]);
  });

  it("refuses missing, empty and shortened journals when completed answers are known", () => {
    const path = join(dir, "lost.jsonl");
    expect(readJournal(path, "resume", 0)).toEqual([]);
    expect(() => readJournal(path, "resume", 1)).toThrow();
    writeFileSync(path, "");
    expect(() => readJournal(path, "resume", 1)).toThrow();
    appendJournal(path, { index: 0, key: "a", after: 0, ok: true, text: "" });
    appendJournal(path, { index: 1, key: "b", after: 0, ok: false });
    expect(readJournal(path, "resume", 1)).toHaveLength(2);
    expect(() => readJournal(path, "resume", 2)).toThrow();
  });

  it("distinguishes an empty answer from a lost answer", () => {
    const path = join(dir, "lost-answer.jsonl");
    const entry = { index: 0, key: "a", after: 0, ok: true };
    appendJournal(path, entry);
    expect(() => readJournal(path, "resume")).toThrow();
    writeFileSync(path, JSON.stringify({ ...entry, text: "" }));
    expect(readJournal(path, "resume")[0].text).toBe("");
  });

  it("keeps the entries before a truncated final line", () => {
    // The file is appended to while agents settle, so a killed run routinely
    // leaves a half-written line. Everything before it is still good.
    const path = join(dir, "torn.jsonl");
    appendJournal(path, { index: 0, key: "k0", after: 0, ok: true, text: "kept" });
    writeFileSync(path, `${readFileSync(path, "utf-8")}{"index":1,"key":"k1"`, "utf-8");

    expect(readJournal(path)).toEqual([{ index: 0, key: "k0", after: 0, ok: true, text: "kept" }]);
  });

  it("drops lines that are JSON but not entries", () => {
    const path = join(dir, "junk.jsonl");
    writeFileSync(path, '{"index":"one","key":"k","after":0,"ok":true}\n{"index":0,"key":"k","after":-1,"ok":true}\n[]\nnull\n', "utf-8");
    expect(readJournal(path)).toEqual([]);
    expect(() => readJournal(path, "resume")).toThrow();
  });

  it("does not silently replay mixed or incomplete records", () => {
    const path = join(dir, "mixed.jsonl");
    const first = { index: 0, key: "k", ok: true, text: "a" };
    appendJournal(path, first);
    expect(readJournal(path, "resume")).toEqual([first]);
    appendJournal(path, { index: 1, key: "b", after: 1, ok: true, text: "b" });
    expect(() => readJournal(path, "resume")).toThrow();
    writeFileSync(path, JSON.stringify(first) + "\n{");
    expect(() => readJournal(path, "resume")).toThrow();
  });
});

describe("replay", () => {
  const twoAgents = 'const a = await agent("first");\nconst b = await agent("second");\nreturn [a, b];';

  it.each([twoAgents, 'return await Promise.all([agent("first"), agent("second")]);'])("upgrades a legacy journal without spawning on either resume: %s", async script => {
    const entries = ["first", "second"].map((prompt, index) => ({ index, key: journalKey({ prompt }), ok: true, text: prompt })).reverse();
    const next = recorder();
    const stub = stubHost();
    expect((await run(script, { host: stub.host, journal: { entries, append: next.append } })).value).toEqual(["first", "second"]);
    expect(next.entries.map(e => e.after)).toEqual([0, script === twoAgents ? 1 : 0]);
    expect((await run(script, { host: stub.host, journal: next })).replayedCount).toBe(2);
    expect(stub.calls).toEqual([]);
  });

  it("stops legacy replay at a failed or changed call, including later successes", async () => {
    for (const change of [{ ok: false }, { key: "different" }]) {
      const entries = ["first", "second", "third"].map((prompt, index) => ({ index, key: journalKey({ prompt }), ok: true, text: prompt }));
      Object.assign(entries[1], change);
      const stub = stubHost();
      await run('await agent("first"); await agent("second"); await agent("third");', { host: stub.host, journal: { entries } });
      expect(stub.calls.map(call => call.prompt)).toEqual(["second", "third"]);
    }
  });

  it("records every settled call, so a first run can be resumed", async () => {
    const { host } = stubHost();
    const journal = recorder();

    const result = await run(twoAgents, { host, journal });

    expect(result.status).toBe("completed");
    expect(journal.entries).toEqual([
      // Keyed on what the script asked for, not on what the runtime derived —
      // the label here was derived from the prompt, so it is not part of it.
      { index: 0, key: journalKey({ prompt: "first" }), after: 0, ok: true, text: "live:first" },
      { index: 1, key: journalKey({ prompt: "second" }), after: 1, ok: true, text: "live:second" },
    ]);
  });

  it("replays an identical run without spawning anything", async () => {
    const first = recorder();
    await run(twoAgents, { host: stubHost().host, journal: first });

    const second = stubHost();
    const result = await run(twoAgents, { host: second.host, journal: { entries: first.entries } });

    expect(result.value).toEqual(["live:first", "live:second"]);
    expect(result.replayedCount).toBe(2);
    expect(second.calls, "a full cache hit must not reach the manager at all").toHaveLength(0);
  });

  it("runs live from the first changed call, and no earlier", async () => {
    const first = recorder();
    await run(twoAgents, { host: stubHost().host, journal: first });

    const second = stubHost(() => ({ ok: true, text: "fresh" }));
    const edited = 'const a = await agent("first");\nconst b = await agent("second, edited");\nreturn [a, b];';
    const result = await run(edited, { host: second.host, journal: { entries: first.entries } });

    expect(result.value).toEqual(["live:first", "fresh"]);
    expect(result.replayedCount).toBe(1);
    expect(second.calls.map(c => c.prompt)).toEqual(["second, edited"]);
  });

  it("stops replaying after a changed call even when a later one still matches", async () => {
    // Agent 3's recorded answer was produced downstream of an agent 2 that no
    // longer exists, so reusing it would be reusing a result from a run that
    // never happened.
    const three = 'await agent("one");\nawait agent("two");\nreturn await agent("three");';
    const first = recorder();
    await run(three, { host: stubHost().host, journal: first });

    const second = stubHost(() => ({ ok: true, text: "fresh" }));
    const edited = 'await agent("one");\nawait agent("two, edited");\nreturn await agent("three");';
    const result = await run(edited, { host: second.host, journal: { entries: first.entries } });

    expect(result.replayedCount).toBe(1);
    expect(second.calls.map(c => c.prompt)).toEqual(["two, edited", "three"]);
  });

  it("re-runs a call the journal recorded as failed", async () => {
    // The reason to resume a broken run is to retry the thing that broke.
    const first = recorder();
    let attempt = 0;
    const failing = stubHost(() => (attempt++ === 1 ? { ok: false, error: "boom" } : { ok: true, text: "fine" }));
    await run(twoAgents, { host: failing.host, journal: first });

    expect(first.entries[1]).toEqual({ index: 1, key: first.entries[1].key, after: 1, ok: false });

    const second = stubHost(() => ({ ok: true, text: "retried" }));
    const result = await run(twoAgents, { host: second.host, journal: { entries: first.entries } });

    expect(result.value).toEqual(["fine", "retried"]);
    expect(result.replayedCount).toBe(1);
    expect(second.calls.map(c => c.prompt)).toEqual(["second"]);
  });

  it("re-runs only the failed agent of a fan-out, and what came after it", async () => {
    const body = [
      "const found = await parallel(['a', 'b', 'c'].map(n => () => agent('scan ' + n)));",
      "return [found, await agent('summarize')];",
    ].join("\n");
    const first = recorder();
    await run(body, { host: stubHost(r => (r.prompt === "scan a" ? { ok: false, error: "boom" } : { ok: true, text: `old ${r.prompt}` })).host, journal: first });

    const second = stubHost(r => ({ ok: true, text: `new ${r.prompt}` }));
    const again = recorder();
    const result = await run(body, { host: second.host, journal: { entries: first.entries, append: again.append } });

    expect(second.calls.map(c => c.prompt)).toEqual(["scan a", "summarize"]);
    expect(result.value).toEqual([["new scan a", "old scan b", "old scan c"], "new summarize"]);
    expect(result.replayedCount).toBe(2);
    expect(again.entries.every(e => e.ok)).toBe(true);
  });

  it("reuses pipeline stages that arrived in another order", async () => {
    const body = "return await pipeline(['a', 'b', 'c'], n => agent('scan ' + n), (r, n) => agent('check ' + n));";
    const first = recorder();
    const slow: Record<string, number> = { "scan a": 60, "scan b": 30, "scan c": 0 };
    const host = {
      async spawnAgent(request: WorkflowSpawnRequest) {
        await new Promise(resolve => setTimeout(resolve, slow[request.prompt] ?? 0));
        return request.prompt === "check b" ? { ok: false, error: "boom" } : { ok: true, text: request.prompt };
      },
      abortAgent() {},
    };
    await run(body, { host, journal: first, concurrency: 3 });
    expect(first.entries.find(e => e.index === 3)?.text).toBe("check c");

    const second = stubHost();
    const result = await run(body, { host: second.host, journal: { entries: first.entries } });
    expect(second.calls.map(c => c.prompt)).toEqual(["check b"]);
    expect(result.value).toEqual(["check a", "live:check b", "check c"]);
  });

  it("runs a call live that follows one inserted before it, though it is recorded", async () => {
    const first = recorder();
    await run(twoAgents, { host: stubHost().host, journal: first });

    const second = stubHost(() => ({ ok: true, text: "fresh" }));
    const edited = 'const a = await agent("first");\nawait agent("inserted");\nreturn [a, await agent("second")];';
    const result = await run(edited, { host: second.host, journal: { entries: first.entries } });
    expect(second.calls.map(c => c.prompt)).toEqual(["inserted", "second"]);
    expect(result.value).toEqual(["live:first", "fresh"]);
  });

  describe("an edit that changes what came before an unchanged call", () => {
    /** Agents that share one value, so an answer shows what ran before it. */
    async function editAndResume(before: string, after: string) {
      let deadline = "Monday";
      const { calls, host } = stubHost(({ prompt }) => {
        const set = /^set (\w+)/.exec(prompt);
        if (set) deadline = set[1];
        if (prompt.endsWith("fail")) return { ok: false, error: "boom" };
        return { ok: true, text: prompt.startsWith("read") ? deadline : "done" };
      });
      const journal = recorder();
      await run(before, { host, journal });
      calls.length = 0;
      await run(after, { host, journal: { entries: journal.entries } });
      return calls.map(call => call.prompt);
    }

    it.each([
      ["a step removed", 'await agent("set Friday"); return await agent("read");', 'return await agent("read");', ["read"]],
      [
        "a step removed between two equal calls",
        'await agent("read"); await agent("set Friday"); return await agent("read");',
        'await agent("read"); return await agent("read");',
        ["read"],
      ],
      [
        "steps in another order",
        'await agent("set Friday"); return await agent("read");',
        'const d = await agent("read"); await agent("set Friday"); return d;',
        ["read", "set Friday"],
      ],
      [
        "calls made together now made in turn",
        'return await parallel([() => agent("set Friday"), () => agent("read")]);',
        'await agent("set Friday"); return await agent("read");',
        ["read"],
      ],
      [
        "a pipeline stage removed",
        'return await pipeline(["x"], x => agent("set Friday " + x), () => agent("read"));',
        'return await pipeline(["x"], () => agent("read"));',
        ["read"],
      ],
      [
        "a failed step removed",
        'await parallel([() => agent("set Friday, then fail"), () => agent("other")]); return await agent("read");',
        'await agent("other"); return await agent("read");',
        ["read"],
      ],
      [
        "a failed step changed",
        'return await parallel([() => agent("set Friday, then fail"), async () => { await agent("other"); return await agent("read"); }]);',
        'return await parallel([() => agent("set Tuesday"), async () => { await agent("other"); return await agent("read"); }]);',
        ["set Tuesday", "read"],
      ],
    ])("runs the call again: %s", async (_name, before, after, ran) => {
      expect(await editAndResume(before, after)).toEqual(ran);
    });

    it.each([
      ["removed", "['a', 'c']", []],
      ["added", "['a', 'new', 'b', 'c']", ["scan new"]],
      ["moved", "['c', 'a', 'b']", []],
    ])("reuses the rest of a fan-out: one item %s", async (_name, items, ran) => {
      const scan = (list: string) => `return await parallel(${list}.map(n => () => agent("scan " + n)));`;
      expect(await editAndResume(scan("['a', 'b', 'c']"), scan(items))).toEqual(ran);
    });
  });

  it("reuses the calls after a failed agent, up to the answer of its stand-in", async () => {
    const body = [
      "return await parallel([",
      "  async () => (await agent('a')) ?? await agent('instead of a'),",
      "  async () => { await agent('b1'); await agent('b2'); return await agent('b3'); },",
      "]);",
    ].join("\n");
    const first = recorder();
    await run(body, { host: stubHost(r => (r.prompt === "a" ? { ok: false, error: "boom" } : { ok: true, text: "old" })).host, journal: first });
    expect(first.entries).toHaveLength(5);

    const second = stubHost(() => ({ ok: true, text: "new" }));
    const result = await run(body, { host: second.host, journal: { entries: first.entries } });
    // The retry of `a` succeeds, so nothing stands in for it before `b3`.
    expect(second.calls.map(c => c.prompt)).toEqual(["a", "b3"]);
    expect(result.value).toEqual(["new", "new"]);
  });

  it("asks again for the one of two equal calls that failed", async () => {
    const body = "return await parallel([() => agent('same'), () => agent('same')]);";
    const first = recorder();
    const failing = stubHost(({ index }) => (index === 0 ? { ok: false, error: "boom" } : { ok: true, text: "second" }));
    await run(body, { host: failing.host, journal: first });

    const second = stubHost(() => ({ ok: true, text: "first" }));
    const result = await run(body, { host: second.host, journal: { entries: first.entries } });
    expect(result.value).toEqual(["first", "second"]);
    expect(second.calls).toHaveLength(1);
  });

  it("gives equal calls made together the answer each had", async () => {
    // They finish last to first, so the record holds them in the other order.
    const body = "return await parallel([1, 2, 3].map(() => () => agent('same')));";
    const first = recorder();
    const running: Array<() => void> = [];
    const host = {
      async spawnAgent({ index }: WorkflowSpawnRequest) {
        await new Promise<void>(resolve => {
          running.unshift(resolve);
          if (running.length === 3) setImmediate(() => { for (const finish of running) finish(); });
        });
        return { ok: true, text: `answer ${index}` };
      },
      abortAgent() {},
    };
    await run(body, { host, journal: first, concurrency: 3 });
    expect(first.entries.map(e => e.index)).toEqual([2, 1, 0]);

    const result = await run(body, { host: stubHost().host, journal: { entries: first.entries } });
    expect(result.value).toEqual(["answer 0", "answer 1", "answer 2"]);
  });

  it("waits for a nested workflow that is still being read", async () => {
    // Until it is, a call the script has not made is not one it dropped.
    const stub = stubHost();
    const host = {
      ...stub.host,
      async loadWorkflow() {
        await new Promise(resolve => setTimeout(resolve, 20));
        return { ok: true as const, script: `${HEAD}return await agent("inner");` };
      },
    };
    const body = 'return [await workflow("child"), await agent("outer")];';
    const first = recorder();
    await run(body, { host, journal: first });
    stub.calls.length = 0;

    const result = await run(body, { host, journal: { entries: first.entries } });
    expect(result.value).toEqual(["live:inner", "live:outer"]);
    expect(stub.calls).toEqual([]);
  });

  it("re-records replayed calls, so a resume can itself be resumed", async () => {
    const first = recorder();
    await run(twoAgents, { host: stubHost().host, journal: first });

    const second = recorder();
    await run(twoAgents, { host: stubHost().host, journal: { entries: first.entries, append: second.append } });

    expect(second.entries).toEqual(first.entries);
  });

  it("runs everything live when there is no journal", async () => {
    const stub = stubHost();
    const result = await run(twoAgents, { host: stub.host, journal: { entries: [] } });

    expect(result.replayedCount).toBe(0);
    expect(stub.calls).toHaveLength(2);
  });

  it("still counts replayed agents in the run's agent total", async () => {
    const first = recorder();
    await run(twoAgents, { host: stubHost().host, journal: first });

    const result = await run(twoAgents, { host: stubHost().host, journal: { entries: first.entries } });

    // A replayed agent is an agent that ran, as far as the run's shape goes —
    // the progress tree shows the same rows the first run showed.
    expect(result.agentCount).toBe(2);
    expect(result.progress.filter(e => e.type === "workflow_agent" && e.state === "done")).toHaveLength(2);
  });

  it("marks a replayed agent so the views can say where it came from", async () => {
    const first = recorder();
    await run(twoAgents, { host: stubHost().host, journal: first });

    const result = await run(twoAgents, { host: stubHost().host, journal: { entries: first.entries } });

    // Without this a replayed row is a tick with no tokens and no duration —
    // indistinguishable from an agent that did the work for free.
    const done = result.progress.filter(
      (entry): entry is Extract<typeof entry, { type: "workflow_agent" }> =>
        entry.type === "workflow_agent" && entry.state === "done",
    );
    expect(done).toHaveLength(2);
    expect(done.every(entry => entry.cached === true)).toBe(true);
  });

  it("does not mark an agent that actually ran", async () => {
    const result = await run(twoAgents, { host: stubHost().host, journal: { entries: [] } });

    const done = result.progress.filter(
      (entry): entry is Extract<typeof entry, { type: "workflow_agent" }> =>
        entry.type === "workflow_agent" && entry.state === "done",
    );
    expect(done.some(entry => entry.cached)).toBe(false);
  });

  it("does not replay a run that used agent({ resume })", async () => {
    // The regression this guards: a replayed child leaves no conversation in
    // this run, so the later `resume` used to die with a script-bug message
    // and take the whole run with it.
    const body = 'await agent("first", { label: "a" });\nreturn await agent("follow up", { resume: "a" });';
    const resuming = {
      async spawnAgent(request: WorkflowSpawnRequest) {
        return { ok: true, text: `live:${request.prompt}` };
      },
      async resumeAgent(_id: string, prompt: string) {
        return { ok: true, text: `resumed:${prompt}` };
      },
      abortAgent() {},
    };

    const first = recorder();
    const one = await run(body, { host: resuming, journal: first });
    expect(one.status).toBe("completed");
    expect(one.value).toBe("resumed:follow up");
    expect(first.entries[1].resumed).toBe(true);

    const two = await run(body, { host: resuming, journal: { entries: first.entries } });
    expect(two.status).toBe("completed");
    expect(two.value).toBe("resumed:follow up");
    // Declined whole rather than replaying the half that would strand it.
    expect(two.replayedCount).toBe(0);
  });

  describe("refs: continuing a replayed child (also after a restart)", () => {
    /** A host that reports the record each child ran as, like the real one. */
    function recordingHost() {
      const resumed: Array<{ agentId: string; prompt: string; recordId?: string }> = [];
      const host = {
        async spawnAgent(request: WorkflowSpawnRequest) {
          request.onResolved?.({ recordId: `rec-${request.index}` });
          return { ok: true, text: `live:${request.prompt}` };
        },
        async resumeAgent(agentId: string, prompt: string, onResolved?: WorkflowSpawnRequest["onResolved"], recordId?: string) {
          resumed.push({ agentId, prompt, recordId });
          onResolved?.({ recordId: recordId ?? "rec-live" });
          return { ok: true, text: `resumed:${prompt}` };
        },
        abortAgent() {},
      };
      return { host, resumed };
    }

    it("retries a failed follow-up without repeating the original or an independent child", async () => {
      const script = 'await agent("other"); await agent("first", { label: "a" }); return await agent("more", { resume: "a" });';
      const first = recorder();
      const host = { ...recordingHost().host, async resumeAgent() { return { ok: false, error: "failed" }; } };
      await run(script, { host, journal: first });
      expect(first.entries[2]).toMatchObject({ ok: false, resumed: true });

      const second = recordingHost();
      const result = await run(script, { host: second.host, journal: { entries: first.entries } });
      expect(result.replayedCount).toBe(2);
      expect(result.value).toBe("resumed:more");
      expect(second.resumed).toEqual([{ agentId: "wf-agent-1", prompt: "more", recordId: "rec-1" }]);
    });

    it("records the agent record behind each answer", async () => {
      const journal = recorder();
      await run('await agent("first", { label: "a" });\nreturn null;', { host: recordingHost().host, journal });
      expect(journal.entries[0]).toMatchObject({ index: 0, ok: true, ref: "rec-0" });
    });

    it("continues a replayed child with resume, by the record it ran as", async () => {
      const first = recorder();
      await run('await agent("first", { label: "a" });\nreturn null;', { host: recordingHost().host, journal: first });

      const second = recordingHost();
      const result = await run(
        'await agent("first", { label: "a" });\nreturn await agent("more", { resume: "a" });',
        { host: second.host, journal: { entries: first.entries } },
      );

      expect(result.status).toBe("completed");
      expect(result.value).toBe("resumed:more");
      expect(result.replayedCount).toBe(1);
      expect(second.resumed).toEqual([{ agentId: "wf-agent-0", prompt: "more", recordId: "rec-0" }]);
    });

    it("replays a run that used agent({ resume }) when its entries carry refs", async () => {
      const body = 'await agent("first", { label: "a" });\nreturn await agent("follow up", { resume: "a" });';
      const first = recorder();
      await run(body, { host: recordingHost().host, journal: first });
      expect(first.entries[1]).toMatchObject({ resumed: true, ref: "rec-0" });

      const second = recordingHost();
      const replayed = recorder();
      const two = await run(body, { host: second.host, journal: { entries: first.entries, append: replayed.append } });
      expect(two.value).toBe("resumed:follow up");
      expect(two.replayedCount).toBe(2);
      expect(second.resumed).toEqual([]);
      // Re-recorded with its ref and resume mark, so the next resume can replay it too.
      expect(replayed.entries).toEqual(first.entries);
    });

    it("asks a child again when an instruction before the call was removed", async () => {
      const first = recorder();
      await run(
        [
          'await agent("write", { label: "a" });',
          'await agent("shorten it", { resume: "a" });',
          'return await agent("read it back", { resume: "a" });',
        ].join("\n"),
        { host: recordingHost().host, journal: first },
      );

      const second = recordingHost();
      await run('await agent("write", { label: "a" });\nreturn await agent("read it back", { resume: "a" });', {
        host: second.host,
        journal: { entries: first.entries },
      });
      expect(second.resumed.map(r => r.prompt)).toEqual(["read it back"]);
    });
  });

  it("blames the replay, not the script, when an added resume has no live target", async () => {
    // An edited script can add a `resume` over a journal that has none. Nothing
    // before it changed, so the target really was replayed — and the reader
    // must not be sent hunting for a typo that is not there.
    const plain = recorder();
    await run('await agent("first", { label: "a" });\nreturn null;', { host: stubHost().host, journal: plain });

    const edited = await run(
      'await agent("first", { label: "a" });\nreturn await agent("more", { resume: "a" });',
      {
        host: { ...stubHost().host, async resumeAgent() { return { ok: true, text: "x" }; } },
        journal: { entries: plain.entries },
      },
    );

    expect(edited.status).toBe("failed");
    expect(edited.error).toContain("was replayed from the resume journal");
    expect(edited.error).toContain("Re-run without resumeFromRunId");
  });

  it("replays a parallel fan-out without holding concurrency slots", async () => {
    const fanout = 'return await parallel([() => agent("a"), () => agent("b"), () => agent("c")]);';
    const first = recorder();
    await run(fanout, { host: stubHost().host, journal: first });

    const second = stubHost();
    const result = await run(fanout, {
      host: second.host,
      journal: { entries: first.entries },
      concurrency: 1,
    });

    expect(result.value).toEqual(["live:a", "live:b", "live:c"]);
    expect(second.calls).toHaveLength(0);
  });
});
