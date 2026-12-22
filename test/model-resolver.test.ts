import { describe, expect, it } from "vitest";
import { describeModel, type ModelRegistry, resolveModel, resolveModelDetailed, splitThinkingSuffix, unresolvedModelNote, unresolvedReason } from "../src/model-resolver.js";

// Mock model entries matching typical pi model registry shape
const MODELS = [
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
  { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
  { id: "gpt-4o", name: "GPT-4o", provider: "openai" },
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
];

function makeRegistry(models = MODELS, available?: typeof MODELS): ModelRegistry {
  return {
    find(provider: string, modelId: string) {
      return models.find(m => m.provider === provider && m.id === modelId);
    },
    getAll() {
      return models;
    },
    getAvailable: available ? () => available : undefined,
  };
}

describe("resolveModel", () => {
  describe("exact match (provider/modelId)", () => {
    it("resolves exact provider/modelId", () => {
      const result = resolveModel("anthropic/claude-opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("resolves another exact provider/modelId", () => {
      const result = resolveModel("openai/gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });

    it("falls through to fuzzy when exact provider/modelId not found", () => {
      // "anthropic/haiku" is not an exact match, but fuzzy should find it
      const result = resolveModel("anthropic/haiku", makeRegistry());
      expect(result).toEqual(MODELS[2]); // haiku
    });
  });

  describe("fuzzy match — exact id", () => {
    it("matches exact model id without provider", () => {
      const result = resolveModel("claude-opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("is case-insensitive", () => {
      const result = resolveModel("Claude-Opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches exact id for non-anthropic models", () => {
      const result = resolveModel("gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });
  });

  describe("fuzzy match — substring", () => {
    it("matches 'haiku' to claude-haiku model", () => {
      const result = resolveModel("haiku", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });

    it("matches 'sonnet' to claude-sonnet model", () => {
      const result = resolveModel("sonnet", makeRegistry());
      expect(result).toEqual(MODELS[1]);
    });

    it("matches 'opus' to claude-opus model", () => {
      const result = resolveModel("opus", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'gemini' to gemini model", () => {
      const result = resolveModel("gemini", makeRegistry());
      expect(result).toEqual(MODELS[4]);
    });

    it("is case-insensitive for substring", () => {
      const result = resolveModel("HAIKU", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("fuzzy match — separator equivalence (dash vs dot)", () => {
    // id uses dashes and the name carries no version number — the case that
    // failed before separators were normalized (the "4.5" token couldn't be
    // found anywhere, so the dotted query matched nothing).
    const HAIKU = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };
    const dashReg = makeRegistry([HAIKU]);

    it("matches a dotted query to a dashed id", () => {
      expect(resolveModel("claude-haiku-4.5", dashReg)).toEqual(HAIKU);
    });

    it("matches a dotted provider/id query to a dashed id", () => {
      expect(resolveModel("anthropic/claude-haiku-4.5", dashReg)).toEqual(HAIKU);
    });

    it("matches a dashed query to a dotted id", () => {
      expect(resolveModel("gemini-2-5-pro", makeRegistry())).toEqual(MODELS[4]);
    });
  });

  describe("fuzzy match — trailing date-stamp is optional", () => {
    // A date-pinned config (e.g. an agent's frontmatter, or a shipped default)
    // should still resolve when the registry lists the model without the stamp.
    const HAIKU_DASH = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };
    const HAIKU_DOT = { id: "claude-haiku-4.5", name: "Claude Haiku", provider: "anthropic" };

    it("matches a dated provider/id config to an undated registry id", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([HAIKU_DASH]))).toEqual(HAIKU_DASH);
    });

    it("matches a dated config to an undated *dotted* registry id (date + separator)", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([HAIKU_DOT]))).toEqual(HAIKU_DOT);
    });

    it("still prefers an exact dated id when the registry has it", () => {
      const dated = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([dated]))).toEqual(dated);
    });
  });

  describe("provider fallback (prefer named provider, else any)", () => {
    const gatewayHaiku = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" };
    const anthropicHaiku = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };

    it("falls back to another provider when the named one lacks the model", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([gatewayHaiku]))).toEqual(gatewayHaiku);
    });

    it("prefers the named provider when it has the model", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([gatewayHaiku, anthropicHaiku]))).toEqual(anthropicHaiku);
    });

    it("still errors when no provider has the model", () => {
      expect(typeof resolveModel("anthropic/nonexistent-xyz", makeRegistry([gatewayHaiku]))).toBe("string");
    });
  });

  describe("fuzzy match — name contains", () => {
    it("matches 'Opus 4.6' via model name", () => {
      const result = resolveModel("Opus 4.6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'Haiku 4.5' via model name", () => {
      const result = resolveModel("Haiku 4.5", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("fuzzy match — multi-part", () => {
    it("matches 'anthropic opus' across provider and id", () => {
      const result = resolveModel("anthropic opus", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'google pro' across provider and id", () => {
      const result = resolveModel("google pro", makeRegistry());
      expect(result).toEqual(MODELS[4]);
    });
  });

  describe("fuzzy match — prefers tighter matches", () => {
    it("prefers exact id over substring", () => {
      const result = resolveModel("gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });

    it("substring match prefers shorter model id (tighter fit)", () => {
      // Both opus and sonnet contain their query as substring, but "opus" is a tighter match
      // for "opus" than "sonnet" is for "sonnet" — each should resolve to itself
      expect(resolveModel("opus", makeRegistry())).toEqual(MODELS[0]);
      expect(resolveModel("sonnet", makeRegistry())).toEqual(MODELS[1]);
    });
  });

  describe("no match", () => {
    it("returns error string for unknown model", () => {
      const result = resolveModel("nonexistent-model", makeRegistry());
      expect(typeof result).toBe("string");
      expect(result).toContain('Model not found: "nonexistent-model"');
      expect(result).toContain("Available models:");
    });

    it("error lists available models", () => {
      const result = resolveModel("xyz", makeRegistry());
      expect(result).toContain("anthropic/claude-opus-4-6");
      expect(result).toContain("openai/gpt-4o");
    });

    it("empty string matches every model, so it is ambiguous rather than a pick", () => {
      // Callers guard against empty input; if one slips through, it must not
      // land on whichever model happens to come first.
      const result = resolveModel("", makeRegistry());
      expect(typeof result).toBe("string");
      expect(result).toContain("is ambiguous");
    });
  });

  describe("getAvailable filtering", () => {
    it("uses getAvailable when present (filters to configured models)", () => {
      const available = [MODELS[0], MODELS[2]]; // only opus and haiku
      const result = resolveModel("sonnet", makeRegistry(MODELS, available));
      // sonnet is in getAll but not in getAvailable — should not fuzzy match
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("exact match fails when model is not in getAvailable (no auth)", () => {
      const available = [MODELS[0]]; // only opus available
      const result = resolveModel("anthropic/claude-sonnet-4-6", makeRegistry(MODELS, available));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("fuzzy matches against available models only", () => {
      const available = [MODELS[2]]; // only haiku available
      const result = resolveModel("haiku", makeRegistry(MODELS, available));
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("ambiguous matches", () => {
    const SIMILAR_MODELS = [
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
      { id: "claude-sonnet-4-5-20241022", name: "Claude Sonnet 4.5", provider: "anthropic" },
      { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
    ];

    it("'sonnet' within one provider takes the tightest id match (shorter id)", () => {
      const result = resolveModel("sonnet", makeRegistry(SIMILAR_MODELS));
      // "sonnet" is a larger fraction of "claude-sonnet-4-6" than "claude-sonnet-4-5-20241022"
      expect(result).toEqual(SIMILAR_MODELS[0]);
    });

    it("'sonnet 4.5' resolves to the 4.5 model via name", () => {
      const result = resolveModel("sonnet 4.5", makeRegistry(SIMILAR_MODELS));
      expect(result).toEqual(SIMILAR_MODELS[1]);
    });

    it("'4-6' picks the 4.6 model", () => {
      const result = resolveModel("4-6", makeRegistry(SIMILAR_MODELS));
      expect(result).toEqual(SIMILAR_MODELS[0]);
    });
  });

  describe("ambiguity is an error, never a silent pick", () => {
    it("still resolves an exact provider/id, case-insensitively", () => {
      const SIMILAR = [
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
      ];
      expect(resolveModel("Anthropic/Claude-Sonnet-4-5", makeRegistry(SIMILAR))).toEqual(SIMILAR[1]);
    });

    it("refuses an exact id that two providers serve", () => {
      const twice = [
        { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" },
        { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" },
      ];
      const result = resolveModelDetailed("claude-haiku-4-5", makeRegistry(twice));
      expect(result).toMatchObject({
        ok: false,
        reason: "ambiguous",
        candidates: ["anthropic/claude-haiku-4-5", "openrouter/claude-haiku-4-5"],
      });
      // Naming the provider settles it.
      expect(resolveModel("openrouter/claude-haiku-4-5", makeRegistry(twice))).toEqual(twice[1]);
    });

    it("prefers a unique exact id over looser matches of others", () => {
      const models = [
        { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" },
        { id: "claude-haiku-4-5-thinking", name: "Claude Haiku Thinking", provider: "anthropic" },
      ];
      expect(resolveModel("claude-haiku-4-5", makeRegistry(models))).toEqual(models[0]);
    });

    it("names at most five candidates, and how many more there are", () => {
      const many = Array.from({ length: 8 }, (_, i) => ({ id: `gpt-5-variant-${i}`, name: `GPT 5 ${i}`, provider: `gateway-${i}` }));
      const result = resolveModelDetailed("gpt-5", makeRegistry(many));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.candidates).toHaveLength(5);
      expect(result.message).toContain("(and 3 more)");
    });

    it("reports an ambiguous bare name after the provider fallback as ambiguous, not missing", () => {
      const twice = [
        { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "bedrock" },
        { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" },
      ];
      const result = resolveModelDetailed("anthropic/claude-haiku-4-5", makeRegistry(twice));
      expect(result).toMatchObject({ ok: false, reason: "ambiguous" });
    });

    it("words the run's note with the candidates and the model used instead", () => {
      const failure = resolveModelDetailed("sonnet", makeRegistry([
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "openrouter" },
      ]), "openai");
      if (failure.ok) throw new Error("expected ambiguity");
      expect(unresolvedModelNote("sonnet", unresolvedReason(failure), { provider: "openai", id: "gpt-5" })).toBe(
        'Note: model "sonnet" from the agent file is ambiguous (candidates: anthropic/claude-sonnet-4-6, '
          + "openrouter/claude-sonnet-4-6); ran on openai/gpt-5 instead.",
      );
      expect(unresolvedModelNote("nope", unresolvedReason({ reason: "not-found", candidates: [] }), undefined, "the scheduled job"))
        .toBe('Note: model "nope" from the scheduled job was not found among the available models; ran on the default model instead.');
    });
  });

  describe("the parent's provider, then the tightest match within one provider", () => {
    const ANTHROPIC = [
      { id: "claude-3-5-haiku-20241022", name: "Claude Haiku 3.5", provider: "anthropic" },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
    ];
    const OPENROUTER = [
      { id: "anthropic/claude-3-5-haiku", name: "Claude Haiku 3.5", provider: "openrouter" },
      { id: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "openrouter" },
    ];

    it("'haiku' with only anthropic models resolves to the tightest", () => {
      expect(resolveModel("haiku", makeRegistry(ANTHROPIC))).toEqual(ANTHROPIC[1]);
    });

    it("breaks a score tie by the highest version, not by registry order", () => {
      const tied = [
        { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
        { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "anthropic" },
      ];
      expect(resolveModel("haiku", makeRegistry(tied))).toEqual(tied[1]);
      expect(resolveModel("haiku", makeRegistry([...tied].reverse()))).toEqual(tied[1]);
    });

    it("still takes the tightest match before the highest version", () => {
      const sonnets = [
        { id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "anthropic" },
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic" },
      ];
      expect(resolveModel("sonnet", makeRegistry(sonnets))).toEqual(sonnets[0]);
    });

    it("'haiku' across anthropic and openrouter follows an anthropic parent", () => {
      const result = resolveModel("haiku", makeRegistry([...OPENROUTER, ...ANTHROPIC]), "anthropic");
      expect(result).toEqual(ANTHROPIC[1]);
    });

    it("the same with a deepseek parent is ambiguous", () => {
      const result = resolveModelDetailed("haiku", makeRegistry([...OPENROUTER, ...ANTHROPIC]), "deepseek");
      expect(result).toMatchObject({ ok: false, reason: "ambiguous" });
      if (result.ok) return;
      expect(result.candidates).toEqual(expect.arrayContaining(["anthropic/claude-haiku-4-5", "openrouter/anthropic/claude-haiku-4-5"]));
    });

    it("an exact id served by two providers follows the parent's provider", () => {
      const twice = [
        { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" },
        { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" },
      ];
      expect(resolveModel("claude-haiku-4-5", makeRegistry(twice), "openrouter")).toEqual(twice[1]);
      expect(resolveModel("claude-haiku-4-5", makeRegistry(twice), "anthropic")).toEqual(twice[0]);
      expect(resolveModelDetailed("claude-haiku-4-5", makeRegistry(twice), "deepseek")).toMatchObject({ ok: false, reason: "ambiguous" });
    });
  });

  describe("a registered model id resolves only to that model", () => {
    // The catalog the audit's probe used: the pinned provider is registered but
    // has no auth, and the available models only look like the pins.
    const GLM = { id: "glm-5.3", name: "GLM 5.3", provider: "opencode-go" };
    const GLM_FLASH = { id: "glm-5.3-flash:cloud", name: "GLM 5.3 Flash", provider: "ollama-cloud" };
    const BEDROCK_OPUS_41 = { id: "us.anthropic.claude-opus-4-1-20250805-v1:0", name: "Claude Opus 4.1 (US)", provider: "amazon-bedrock" };
    const probe = makeRegistry([GLM, GLM_FLASH, BEDROCK_OPUS_41], [GLM_FLASH, BEDROCK_OPUS_41]);

    it.each([
      "opencode-go/glm-5.3",
      "glm-5.3",
      "anthropic/claude-opus-4-5",
      "claude-opus-5",
    ])("does not run a lookalike for %s", (pin) => {
      expect(resolveModelDetailed(pin, probe)).toMatchObject({ ok: false, reason: "not-found" });
    });

    it("says why a registered pin did not resolve", () => {
      expect(resolveModel("opencode-go/glm-5.3", probe)).toContain(
        'Model not found: "opencode-go/glm-5.3".\n\n"opencode-go/glm-5.3" is a registered model, but no provider with auth configured serves it '
          + "(or auth was configured after this session started). A similarly named model is not used in its place.",
      );
    });

    it("does not swap gpt-4o for gpt-4o-mini", () => {
      const gpt4o = { id: "gpt-4o", name: "GPT-4o", provider: "openai" };
      const mini = { id: "gpt-4o-mini", name: "GPT-4o mini", provider: "openai" };
      expect(typeof resolveModel("openai/gpt-4o", makeRegistry([gpt4o, mini], [mini]))).toBe("string");
    });

    it("keeps two dated snapshots apart", () => {
      const june = { id: "claude-3-5-sonnet-20240620", name: "Claude Sonnet 3.5", provider: "anthropic" };
      const october = { id: "claude-3-5-sonnet-20241022", name: "Claude Sonnet 3.5", provider: "anthropic" };
      expect(typeof resolveModel("anthropic/claude-3-5-sonnet-20240620", makeRegistry([june, october], [october]))).toBe("string");
    });

    it("keeps Bedrock ids that differ only by a revision apart", () => {
      const v20 = { id: "anthropic.claude-v2", name: "Claude 2", provider: "amazon-bedrock" };
      const v21 = { id: "anthropic.claude-v2:1", name: "Claude 2.1", provider: "amazon-bedrock" };
      expect(typeof resolveModel("amazon-bedrock/anthropic.claude-v2", makeRegistry([v20, v21], [v21]))).toBe("string");
    });

    it("resolves the same model under Bedrock's spelling, preferring an id not bound to a region", () => {
      const anthropic = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
      // "au." sorts before "global.", so only the region rule puts global first.
      const au = { id: "au.anthropic.claude-opus-4-6-v1", name: "Claude Opus 4.6 (AU)", provider: "amazon-bedrock" };
      const global = { id: "global.anthropic.claude-opus-4-6-v1", name: "Claude Opus 4.6 (Global)", provider: "amazon-bedrock" };
      expect(resolveModel("anthropic/claude-opus-4-6", makeRegistry([anthropic, au, global], [au, global]))).toEqual(global);
      const haiku = { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" };
      const bedrockHaiku = { id: "eu.anthropic.claude-haiku-4-5-20251001-v1:0", name: "Claude Haiku 4.5 (EU)", provider: "amazon-bedrock" };
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([haiku, bedrockHaiku], [bedrockHaiku]))).toEqual(bedrockHaiku);
    });

    it("prefers the exact spelling over the same model from another provider", () => {
      const anthropic = { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" };
      const bedrock = { id: "global.anthropic.claude-opus-4-6-v1", name: "Claude Opus 4.6", provider: "amazon-bedrock" };
      expect(resolveModel("claude-opus-4-6", makeRegistry([anthropic, bedrock]), "openai")).toEqual(anthropic);
    });
  });

  describe("empty registry", () => {
    it("returns error with empty available list", () => {
      const result = resolveModel("haiku", makeRegistry([]));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });
  });
});

describe("splitThinkingSuffix", () => {
  it("splits a valid level off a pin", () => {
    expect(splitThinkingSuffix("anthropic/claude-sonnet-4-6:high")).toEqual({ model: "anthropic/claude-sonnet-4-6", thinking: "high" });
    expect(splitThinkingSuffix("claude-opus-4-6:max")).toEqual({ model: "claude-opus-4-6", thinking: "max" });
  });

  it("leaves a tag or revision that is not a level in the id", () => {
    expect(splitThinkingSuffix("ollama-cloud/glm-5.3-flash:cloud")).toEqual({ model: "ollama-cloud/glm-5.3-flash:cloud" });
    expect(splitThinkingSuffix("amazon-bedrock/us.anthropic.claude-opus-4-1-20250805-v1:0")).toEqual({
      model: "amazon-bedrock/us.anthropic.claude-opus-4-1-20250805-v1:0",
    });
    expect(splitThinkingSuffix("haiku")).toEqual({ model: "haiku" });
  });
});

describe("describeModel", () => {
  it("gives a short label and a canonical id", () => {
    expect(describeModel({ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }))
      .toEqual({ modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6" });
  });

  it("falls back to the id when the model has no display name", () => {
    expect(describeModel({ provider: "openai-codex", id: "gpt-5.6-sol" }))
      .toEqual({ modelName: "gpt-5.6-sol", modelId: "openai-codex/gpt-5.6-sol" });
  });
});

// Upstream #480. The requested model exists in the catalog but is unavailable.
it("does not replace a registered model with its flash variant on another provider", () => {
  const pinned = { provider: "opencode-go", id: "glm-5.3", name: "GLM 5.3" };
  const variant = { provider: "ollama-cloud", id: "glm-5.3-flash:cloud", name: "GLM 5.3 Flash" };
  const catalog = [pinned, variant];
  const result = resolveModel("opencode-go/glm-5.3", {
    getAll: () => catalog,
    getAvailable: () => [variant],
    find: (provider, id) => catalog.find(m => m.provider === provider && m.id === id),
  });
  expect(typeof result === "string" ? "unresolved" : result.id).toBe("unresolved");
});

it("does not substitute another vendor's same-named gateway model", () => {
  const a = { provider: "gateway", id: "vendorA/reviewer-7b", name: "Reviewer A" };
  const b = { provider: "other", id: "vendorB/reviewer-7b", name: "Reviewer B" };
  expect(resolveModelDetailed(a.id, makeRegistry([a, b], [b])).ok).toBe(false);
  for (const catalog of [[a, b], [b]]) {
    expect(resolveModelDetailed("gateway/vendorA/reviewer-7b", makeRegistry(catalog, [b])).ok).toBe(false);
  }
});
