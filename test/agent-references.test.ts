import { expect, it } from "vitest";
import { AgentReferences, REFERENCE_ENTRY } from "../src/agent-references.js";
import { assignHandle } from "../src/mention.js";

it("allocates short topics synchronously across types, reserving the entire session namespace", () => {
  const refs = new AgentReferences();
  const taken = new Set(["auth1", "parser4"]);
  expect(refs.allocate("auth-audit", "A", taken)).toBe("auth2");
  expect(refs.allocate("AUTH", "A", taken)).toBe("auth3");
  expect(refs.allocate("review-parser", "A", taken)).toBe("parser5");
  expect(refs.allocate(undefined, "B", taken)).toBe("river1");
  expect(assignHandle("auth2", taken, refs.reserved("A"))).toBe("auth2-2");
  expect(assignHandle("auth2", taken, refs.reserved("B"))).toBe("auth2");
});

it("replays reservations for unsaved, queued and forgotten agents without reusing a number", () => {
  const refs = new AgentReferences();
  const entries = ["auth11", "query2", "bad 100", 200, null].map(shortId => ({
    type: "custom", customType: REFERENCE_ENTRY, data: { shortId },
  }));
  refs.restore(entries, "A");
  refs.restore(entries, "A");
  expect(refs.allocate("parser", "A", new Set())).toBe("parser12");
  expect(refs.reserved("A")?.has("query2")).toBe(true);
  expect(refs.allocate("parser", "B", new Set())).toBe("parser1");
});

it("uses readable fallbacks for unusable names and caps long topics", () => {
  const refs = new AgentReferences();
  expect(refs.allocate("123", undefined, new Set())).toBe("river1");
  expect(refs.allocate("x".repeat(100), undefined, new Set())).toBe("x".repeat(16) + "2");
});
