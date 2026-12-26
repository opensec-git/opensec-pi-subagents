/** A reservation precedes the first run, even if the agent never leaves the queue. */
export const REFERENCE_ENTRY = "subagents:reference";
const fallback = ["river", "tiger", "cloud", "stone", "lemon", "horse", "clock", "train", "fox", "wind", "apple", "drum"];
const generic = new Set(["agent", "explore", "general", "purpose", "review", "audit", "check", "fix", "the", "and", "for"]);

/** Prefer a short label supplied by the caller. Never mine prompts for identifiers. */
function topicOf(name: string | undefined, index: number): string {
  const words = typeof name === "string" ? name.toLowerCase().match(/[a-z]+/g)?.filter(w => w.length >= 2) : undefined;
  const word = words?.find(w => !generic.has(w)) ?? words?.[0];
  return word?.slice(0, 16) ?? fallback[(index - 1) % fallback.length];
}

export function validShortId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z]{2,16}[1-9]\d{0,12}$/.test(value) ? value : undefined;
}

/** Session-local, synchronous allocation. Replaying reservations also covers unsaved and evicted runs. */
export class AgentReferences {
  private counters = new Map<string | undefined, number>();
  private issued = new Map<string | undefined, Set<string>>();

  observe(value: unknown, owner?: string): void {
    const ref = validShortId(value);
    if (!ref) return;
    this.counters.set(owner, Math.max(this.counters.get(owner) ?? 0, Number(ref.replace(/^[a-z]+/, ""))));
    let names = this.issued.get(owner);
    if (!names) {
      names = new Set();
      this.issued.set(owner, names);
    }
    names.add(ref);
  }

  restore(entries: readonly unknown[], owner?: string): void {
    for (const entry of entries) {
      const e = entry as { type?: unknown; customType?: unknown; data?: { shortId?: unknown } } | null;
      if (e?.type === "custom" && e.customType === REFERENCE_ENTRY) this.observe(e.data?.shortId, owner);
    }
  }

  reserved(owner?: string): ReadonlySet<string> | undefined {
    return this.issued.get(owner);
  }

  allocate(name: string | undefined, owner: string | undefined, taken: ReadonlySet<string>): string {
    let n = (this.counters.get(owner) ?? 0) + 1;
    const topic = topicOf(name, n);
    while (taken.has(topic + n)) n++;
    if (!Number.isSafeInteger(n) || n > 9_999_999_999_999) throw new Error("Agent reference space exhausted");
    const id = topic + n;
    this.observe(id, owner);
    return id;
  }

  clear(): void {
    this.counters.clear();
    this.issued.clear();
  }
}
