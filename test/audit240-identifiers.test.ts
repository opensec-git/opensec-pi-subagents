import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import extension from "../src/index.js";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

let fixture: Hermetic;
let b: BootedPi;
let owner: string;
beforeEach(() => {
  fixture = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
  owner = join(fixture.dir, "parent.jsonl");
  b = makePi();
  extension(b.pi);
});
afterEach(async () => {
  await b.lifecycle.get("session_shutdown")?.({ reason: "quit" });
  Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
  fixture.restore();
});
const unpersisted = () => ({
  id: "1234beef-4321-4abc",
  shortId: "abcdef12",
  type: "Explore",
  description: "original",
  owner,
  handle: "explore",
  alias: "abcdef",
  status: "error",
  result: "ORIGINAL",
  pending: true,
  startedAt: 12,
  completedAt: 16,
});
function persisted() {
  const file = join(fixture.dir, "child.jsonl");
  writeFileSync(
    file,
    JSON.stringify({ type: "session", version: 3, id: "first", cwd: fixture.dir, timestamp: new Date().toISOString() }) +
      "\n",
  );
  const resume = {
    id: "abcdef12-1234-4ada",
    shortId: "second13",
    description: "other",
    type: "Explore",
    handle: "explore-2",
    ownerSession: owner,
    sessionFile: file,
    status: "completed",
    completedAt: 20,
  };
  return { ...resume, result: "OTHER", resume };
}
const record = (data: object) => ({ type: "custom", customType: "subagents:record", data });
async function boot(entries: unknown[]) {
  const parent = ctx({
    mode: "print",
    sessionManager: {
      getSessionId: () => "parent",
      getSessionFile: () => owner,
      getBranch: () => entries,
      getEntries: () => entries,
    },
  });
  b.pi.appendEntry.mockImplementation((customType: string, data: unknown) =>
    entries.push({ type: "custom", customType, data }),
  );
  await b.lifecycle.get("session_start")({ reason: "startup" }, parent);
  return (name: string, args: object = {}) => b.tools.get(name).execute("tc", args, undefined, undefined, parent);
}
it("shows a pending result without a child file in the undelivered view", async () => {
  const call = await boot([record(unpersisted())]);
  const list = textOf(await call("list_subagents", { status: "undelivered" }));
  expect(textOf(await call("get_subagent_result", { agent_id: "abcdef12" }))).toContain("ORIGINAL");
  expect(list).toContain("abcdef12 | Explore | error (no resume) (notice pending) | original");
  expect(textOf(await call("list_subagents", { status: "undelivered" }))).not.toContain("abcdef12");
});
it("preserves exact short ID priority over a different agent's prefix after restart", async () => {
  const call = await boot([
    { type: "custom", customType: "subagents:reference", data: { shortId: "abcdef12" } },
    record(unpersisted()),
    record(persisted()),
  ]);
  const result = await call("get_subagent_result", { agent_id: "abcdef12" });
  expect(textOf(result)).toContain("ORIGINAL");
});
it("lists a saved session with a missing checkpoint as unavailable", async () => {
  const saved = persisted();
  const resume = { ...saved.resume, sessionLeafId: "missing", stopCause: "session-end", status: "stopped" };
  expect(SessionManager.open(resume.sessionFile).getEntry(resume.sessionLeafId)).toBeUndefined();
  const call = await boot([record({ ...resume, resume })]);
  const list = textOf(await call("list_subagents"));
  const notice = await b.lifecycle.get("before_agent_start")({}, ctx());
  const read = await call("get_subagent_result", { agent_id: saved.shortId });
  expect(textOf(read)).toContain("saved checkpoint is missing");
  expect.soft(list).toContain("interrupted (no resume)");
  expect.soft(notice.message.content).toContain("no checkpoint, cannot resume");
});
it("shows the same unknown status as get_subagent_result when a legacy record lacks status", async () => {
  const saved = persisted();
  const resume = { ...saved.resume, status: undefined };
  const call = await boot([record({ id: saved.id, resume })]);
  const read = await call("get_subagent_result", { agent_id: saved.shortId });
  expect(read.details.status).toBe("unknown");
  expect(textOf(await call("list_subagents"))).toContain("second13 | Explore | unknown | other");
  for (const status of ["finished", "failed"]) {
    expect(textOf(await call("list_subagents", { status }))).not.toContain("second13");
  }
});
