import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import subagentsExtension from "../src/index.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

let home: Hermetic;
beforeEach(() => {
  home = hermeticDir({ settings: { schedulingEnabled: false } });
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
  home.restore();
});

it("exposes the seven saved partial answers to a ledger once, excluding a deliberate stop", async () => {
  const owner = join(home.dir, "parent.jsonl");
  let firstFile = "";
  const entries: unknown[] = [];
  const append = (customType: string, data: unknown) => entries.push({ type: "custom", customType, data });
  for (let i = 1; i <= 8; i++) {
    const child = SessionManager.create(home.dir, join(home.dir, "sessions"));
    child.appendMessage({ role: "user", content: "Compare rows", timestamp: 1 });
    child.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Report " + i }], provider: "x", model: "y", stopReason: "stop", timestamp: 2,
    } as never);
    child.appendMessage({ role: "user", content: "Check again", timestamp: 3 });
    const info = { id: "internal-" + i, type: "Explore", description: "Job " + i };
    const resume = { ...info, ownerSession: owner, sessionFile: child.getSessionFile(), shortId: "audit" + i };
    if (i === 1) firstFile = resume.sessionFile!;
    append("subagents:running", { ...info, owner, startedAt: 1, resume });
    if (i === 8) append("subagents:record", { ...info, status: "stopped", stopCause: "user", resume });
    if (i === 1) {
      append("subagents:running", { ...info, id: "foreign", owner: "elsewhere", resume: { ...resume, id: "foreign" } });
      append("subagents:running", { ...info, id: "nested", owner, resume: { ...resume, id: "nested", parentAgentId: "parent" } });
    }
  }

  for (const expected of [7, 0]) {
    const b = makePi();
    b.pi.appendEntry.mockImplementation(append);
    const parent = ctx({ sessionManager: { getSessionFile: () => owner, getBranch: () => [...entries], getSessionId: () => "one" } });
    subagentsExtension(b.pi);
    try {
      await b.lifecycle.get("session_start")({ reason: "startup" }, parent);
      const events = b.pi.events.emit.mock.calls.filter(([key]: string[]) => key === "subagents:failed");
      expect(events).toHaveLength(expected);
      expect(b.pi.events.emit).not.toHaveBeenCalledWith("subagents:completed", expect.anything());
      const records = b.pi.appendEntry.mock.calls.filter(([key]: string[]) => key === "subagents:record");
      expect(records).toHaveLength(expected);
      for (let i = 1; i <= expected; i++) {
        const saved = { id: "internal-" + i, shortId: "audit" + i, status: "stopped", stopCause: "session-end", result: "Report " + i };
        expect(records[i - 1][1]).toMatchObject(saved);
        expect(events[i - 1][1]).toMatchObject({ ...saved, recovered: true });
      }
      if (expected) unlinkSync(firstFile);
      for (const agent_id of ["audit1", "internal-1"]) {
        const read = await b.tools.get("get_subagent_result").execute("read", { agent_id }, undefined, undefined, parent);
        expect(read.content[0].text).toContain("Report 1");
      }
    } finally {
      await b.lifecycle.get("session_shutdown")({ reason: "quit" }, parent);
    }
  }
});

