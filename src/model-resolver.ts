/**
 * Model resolution: exact match ("provider/modelId") with fuzzy fallback.
 */

import type { ThinkingLevel } from "./types.js";

export interface ModelEntry {
  id: string;
  name: string;
  provider: string;
}

export interface ModelRegistry {
  find(provider: string, modelId: string): any;
  getAll(): any[];
  getAvailable?(): any[];
  hasConfiguredAuth?(model: any): boolean;
}

/**
 * Both display forms of a model. The short one goes on tight rows (the widget,
 * the Agent tool result), the canonical one where there is room to disambiguate
 * two providers serving a similarly-named model (the conversation viewer).
 *
 * One function, because `index.ts` labels the model it resolved before the run
 * and `agent-manager.ts` relabels it from the live session afterwards — the two
 * must agree or the label would visibly change the moment the session starts.
 */
export function describeModel(
  model: { provider: string; id: string; name?: string },
): { modelName: string; modelId: string } {
  return {
    modelName: (model.name ?? model.id).replace(/^Claude\s+/i, "").toLowerCase(),
    modelId: `${model.provider}/${model.id}`,
  };
}

/** At most this many candidates are named when a model name is ambiguous. */
const MAX_CANDIDATES = 5;

/** Why a model name did not resolve, with what it came closest to. */
export interface ModelResolutionFailure {
  ok: false;
  reason: "not-found" | "ambiguous";
  /** `provider/id` of the closest matches, best first (at most five); empty when nothing matched. */
  candidates: string[];
  /** The error to show a caller that asked for this model. */
  message: string;
}

export type ModelResolution = { ok: true; model: any } | ModelResolutionFailure;

const THINKING_SUFFIX_RE = /^(.+):(off|minimal|low|medium|high|xhigh|max)$/;

/**
 * A model pin with pi's `:<thinking level>` suffix split off
 * ("anthropic/claude-sonnet-4-6:high"). Any other `:` suffix, such as a
 * `:cloud` tag or a Bedrock `:0` revision, is part of the id.
 */
export function splitThinkingSuffix(model: string): { model: string; thinking?: ThinkingLevel } {
  const match = THINKING_SUFFIX_RE.exec(model);
  return match ? { model: match[1], thinking: match[2] as ThinkingLevel } : { model };
}

const DATE_SUFFIX_RE = /-\d{8}$/;
const BEDROCK_PREFIX_RE = /^(?:[a-z]+\.)+(?=[a-z])/;
const BEDROCK_VERSION_RE = /(\d)-v\d+(?::\d+)?$/;
const GEOGRAPHY_BOUND_RE = /^(?!global\.)[a-z]{2,4}\.[a-z]+\./;

/**
 * The spellings one model id goes by: lowercase with `.` read as `-`, and only
 * the last path segment, since gateways carry the vendor inside the id
 * (OpenRouter's "anthropic/claude-sonnet-4"). A Bedrock id
 * ("us.anthropic.claude-haiku-4-5-20251001-v1:0") also goes by its id without
 * the `[region.]vendor.` prefix, and without a `-vN[:M]` API version that
 * follows a version number. The version stays when no number precedes it, where
 * it names the model ("anthropic.claude-v2" is not "anthropic.claude-v2:1").
 */
function idForms(id: string): string[] {
  const lower = id.toLowerCase();
  const last = lower.slice(lower.lastIndexOf("/") + 1);
  const forms = [last];
  const prefix = BEDROCK_PREFIX_RE.exec(last);
  if (prefix) {
    const base = last.slice(prefix[0].length);
    forms.push(base, base.replace(BEDROCK_VERSION_RE, "$1"));
  }
  return forms.map(form => form.replace(/\./g, "-"));
}

/**
 * Whether two model ids name the same model under some spelling of each (see
 * {@link idForms}). A trailing date stamp is optional on one side only, so a
 * dated pin matches the undated id but never another snapshot. A suffix that is
 * part of the name ("-flash", "-mini", ":cloud") keeps two ids apart.
 */
function sameModelId(a: string, b: string): boolean {
  const vendorA = a.slice(0, a.lastIndexOf("/") + 1).toLowerCase();
  const vendorB = b.slice(0, b.lastIndexOf("/") + 1).toLowerCase();
  if (vendorA && vendorB && vendorA !== vendorB) return false;
  const formsOfB = idForms(b);
  return idForms(a).some(x =>
    formsOfB.some(y => x === y || x.replace(DATE_SUFFIX_RE, "") === y || x === y.replace(DATE_SUFFIX_RE, ""))
  );
}

const DATE_STAMP_RE = /^\d{8}$/;
const NUMBER_RE = /^\d+$/;
const PART_SPLIT_RE = /[\s\-/]+/;

/** Refuse matches that span several providers; otherwise resolve the first. */
function pickOne(input: string, best: ModelEntry[], registry: ModelRegistry): ModelResolution | undefined {
  if (new Set(best.map(m => m.provider.toLowerCase())).size === 1) {
    const found = registry.find(best[0].provider, best[0].id);
    return found ? { ok: true, model: found } : undefined;
  }
  const candidates = best.slice(0, MAX_CANDIDATES).map(m => `${m.provider}/${m.id}`);
  const more = best.length > candidates.length ? ` (and ${best.length - candidates.length} more)` : "";
  return {
    ok: false,
    reason: "ambiguous",
    candidates,
    message: `Model "${input}" is ambiguous: it matches ${best.length} available models, closest first: `
      + `${candidates.join(", ")}${more}. Name one of them as provider/id.`,
  };
}

/**
 * Resolve a model string to a Model instance, or say why it does not resolve.
 *
 * An exact "provider/modelId" (case-insensitive) always resolves. A model id
 * that is registered anywhere, available or not, asks for that model: only the
 * same model resolves (see {@link sameModelId}), under the named provider, else
 * the exact spelling, else the parent's provider (`preferProvider`), else one
 * other provider. A lookalike never stands in for it; the caller gets "not
 * found" and the run's fallback note instead.
 *
 * Anything else is matched fuzzily against the available models in tiers —
 * exact id, id substring, name substring, all words present — and resolves only
 * when the best tier settles on one provider. Within that tier the parent's
 * provider wins when it is among the matches; if the remaining matches all
 * share one provider, the tightest match is taken (ties go to the highest
 * version), so a Claude Code-style "haiku" or "sonnet" keeps working. Only
 * matches that still span several providers are refused, with the closest
 * candidates: a silent pick across providers (another vendor's model under a
 * similar name) is worse than an error the caller can act on.
 */
export function resolveModelDetailed(input: string, registry: ModelRegistry, preferProvider?: string): ModelResolution {
  // 1a. O(1) exact-case fast path when registry exposes `hasConfiguredAuth` (avoids copying all available models).
  const slashIdx = input.indexOf("/");
  if (slashIdx !== -1 && typeof registry.hasConfiguredAuth === "function") {
    const provider = input.slice(0, slashIdx);
    const modelId = input.slice(slashIdx + 1);
    const found = registry.find(provider, modelId);
    if (found && registry.hasConfiguredAuth(found)) {
      return { ok: true, model: found };
    }
  }

  // Available models (those with auth configured)
  const all = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];

  // 1b. Exact match: "provider/modelId" (case-insensitive) — only if available (has auth)
  if (slashIdx !== -1) {
    const inputLower = input.toLowerCase();
    for (let i = 0; i < all.length; i++) {
      const m = all[i];
      if (`${m.provider}/${m.id}`.toLowerCase() === inputLower) {
        const found = registry.find(m.provider, m.id);
        if (found) return { ok: true, model: found };
      }
    }
  }

  // 2. A registered model id (the catalog includes providers without auth):
  // the same model only, never a lookalike.
  const catalog: ModelEntry[] = registry.getAll?.() ?? all;
  // "vendor/id" may itself be a complete gateway model id. Only interpret
  // the prefix as a provider if it names one or no such full id exists.
  const bareGatewayId = slashIdx !== -1 && catalog.some(m => m.id.toLowerCase() === input.toLowerCase())
    && !catalog.some(m => m.provider.toLowerCase() === input.slice(0, slashIdx).toLowerCase());
  const requestedId = slashIdx === -1 || bareGatewayId ? input : input.slice(slashIdx + 1);
  // An explicitly namespaced id must never go through bare-name fallback.
  if (requestedId.includes("/") || catalog.some(m => sameModelId(requestedId, m.id))) {
    let same = all.filter(m => sameModelId(requestedId, m.id));
    const namedProvider = slashIdx === -1 || bareGatewayId ? undefined : input.slice(0, slashIdx).toLowerCase();
    const exactId = idForms(requestedId)[0];
    for (const narrow of [
      (m: ModelEntry) => m.provider.toLowerCase() === namedProvider,
      (m: ModelEntry) => m.id.toLowerCase() === requestedId.toLowerCase(),
      (m: ModelEntry) => idForms(m.id)[0] === exactId,
      (m: ModelEntry) => m.provider.toLowerCase() === preferProvider?.toLowerCase(),
    ]) {
      const narrowed = same.filter(narrow);
      if (narrowed.length > 0) same = narrowed;
    }
    // A Bedrock geography profile ("us.", "au.") runs only from its own regions,
    // so `global.` or an unprefixed id goes first.
    same.sort((a, b) =>
      Number(GEOGRAPHY_BOUND_RE.test(a.id)) - Number(GEOGRAPHY_BOUND_RE.test(b.id)) || a.id.localeCompare(b.id)
    );
    const picked = same.length > 0 ? pickOne(input, same, registry) : undefined;
    if (picked) return picked;
    return notFound(input, all, `\n\n"${input}" is a registered model, but no provider with auth configured serves it `
      + "(or auth was configured after this session started). A similarly named model is not used in its place.");
  }

  // 3. Fuzzy match against available models. Normalize separators so cosmetic
  // punctuation differences still match — e.g. "claude-haiku-4.5" and
  // "claude-haiku-4-5" (dot vs dash in the version) resolve to the same model.
  const normalize = (s: string) => s.toLowerCase().replace(/\./g, "-");
  const query = normalize(input);
  // Pre-split & filter date-stamp tokens once outside the model loop.
  const queryParts = query.split(PART_SPLIT_RE).filter(part => !DATE_STAMP_RE.test(part));

  // Score each model: exact id > id contains > name contains > all parts present.
  // The tier decides ambiguity; the score within it only orders the candidates.
  const matches: { model: ModelEntry; tier: number; score: number }[] = [];
  let bestTier = -1;
  for (let i = 0; i < all.length; i++) {
    const m = all[i];
    const id = normalize(m.id);
    const name = normalize(m.name);
    const full = `${normalize(m.provider)}/${id}`;

    if (id === query || full === query) {
      matches.push({ model: m, tier: 3, score: 100 });
      if (3 > bestTier) bestTier = 3;
    } else if (id.includes(query) || full.includes(query)) {
      matches.push({ model: m, tier: 2, score: 60 + (query.length / id.length) * 30 }); // prefer tighter matches
      if (2 > bestTier) bestTier = 2;
    } else if (name.includes(query)) {
      matches.push({ model: m, tier: 1, score: 40 + (query.length / name.length) * 20 });
      if (1 > bestTier) bestTier = 1;
    } else if (bestTier <= 0) {
      // A trailing date-stamp token (e.g. "20251001") is optional, so a
      // date-pinned config like "claude-haiku-4-5-20251001" still matches an
      // undated registry id like "claude-haiku-4-5". A number must be a whole
      // token: the "5" of "opus 5" is not found inside "4-1-20250805".
      const providerLower = m.provider.toLowerCase();
      let allPresent = true;
      for (let j = 0; j < queryParts.length; j++) {
        const part = queryParts[j];
        const present = NUMBER_RE.test(part)
          ? id.split(PART_SPLIT_RE).includes(part) || name.split(PART_SPLIT_RE).includes(part)
          : id.includes(part) || name.includes(part) || providerLower.includes(part);
        if (!present) {
          allPresent = false;
          break;
        }
      }
      if (allPresent) {
        matches.push({ model: m, tier: 0, score: 20 }); // all parts present somewhere
        if (0 > bestTier) bestTier = 0;
      }
    }
  }

  if (matches.length > 0) {
    // Tightest first; equal scores to the highest version ("claude-haiku-5-5"
    // before "claude-haiku-4-5"), so the pick never depends on registry order.
    let best = matches
      .filter(match => match.tier === bestTier)
      .sort((a, b) => b.score - a.score || b.model.id.localeCompare(a.model.id, undefined, { numeric: true }))
      .map(match => match.model);
    const preferred = preferProvider?.toLowerCase();
    const fromParent = best.filter(m => m.provider.toLowerCase() === preferred);
    if (fromParent.length > 0) best = fromParent;
    const picked = pickOne(input, best, registry);
    if (picked) return picked;
  }

  // 4. Provider fallback: a "provider/modelId" query that didn't match under the
  // named provider (fuzzy above) retries the bare name against all providers.
  // An ambiguous bare name is reported as such, not as "not found".
  if (slashIdx !== -1 && matches.length === 0) {
    const bare = resolveModelDetailed(input.slice(slashIdx + 1), registry, preferProvider);
    if (bare.ok || bare.reason === "ambiguous") return bare;
  }

  return notFound(input, all, "");
}

/** "Model not found", why when known, and the available models. */
function notFound(input: string, available: readonly ModelEntry[], why: string): ModelResolutionFailure {
  const modelList = available
    .map(m => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return {
    ok: false,
    reason: "not-found",
    candidates: [],
    message: `Model not found: "${input}".${why}\n\nAvailable models:\n${modelList}`,
  };
}

/**
 * Resolve a model string to a Model instance.
 * Returns the Model on success, or an error message string on failure — not
 * found, or ambiguous (see {@link resolveModelDetailed}, which also explains
 * `preferProvider`, the parent's provider).
 */
export function resolveModel(
  input: string,
  registry: ModelRegistry,
  preferProvider?: string,
): any | string {
  const resolution = resolveModelDetailed(input, registry, preferProvider);
  return resolution.ok ? resolution.model : resolution.message;
}

/** Why a model name did not resolve, as the clause a note or warning uses. */
export function unresolvedReason(failure: Pick<ModelResolutionFailure, "reason" | "candidates">): string {
  return failure.reason === "ambiguous"
    ? `is ambiguous (candidates: ${failure.candidates.join(", ")})`
    : "was not found among the available models";
}

/**
 * The visible note for a run that kept going on another model because the
 * model it was configured with did not resolve: what was asked for, why it was
 * not used (`why`, e.g. {@link unresolvedReason}), and what ran instead.
 */
export function unresolvedModelNote(
  input: string,
  why: string,
  ranOn: { provider: string; id: string } | string | undefined,
  source = "the agent file",
): string {
  const used = typeof ranOn === "string" ? ranOn : ranOn ? `${ranOn.provider}/${ranOn.id}` : "the default model";
  return `Note: model "${input}" from ${source} ${why}; ran on ${used} instead.`;
}
