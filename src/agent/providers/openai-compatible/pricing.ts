/**
 * Static pricing table + per-call cost derivation for the `openai-compatible`
 * provider.
 *
 * Mirrors the shape of `anthropic-direct/pricing.ts` on purpose — same
 * `Map<string, ModelPricing>` table, same "exact match, else undefined"
 * lookup contract, same rule that an unpriced model returns `undefined` cost
 * rather than a silent zero (see issue #865/#866: coalescing "unknown" into
 * `0` is the exact defect this table exists to fix). This module is simpler
 * than its Anthropic sibling because the OpenAI-compatible surface has no
 * cache-write TTL tiers or Fast-mode multiplier to account for — only a flat
 * discounted rate for prompt-cache hits.
 *
 * Grok / xAI metered ids fall through to `../xai/pricing.ts` so the composing
 * `xai` provider reuses this cost path without duplicating the formula.
 *
 * Invariant: a HuggingFace-style `org/model` id (`mlx-community/…`, `Qwen/…`)
 * served by a local OpenAI-shim runner (MLX, llama.cpp, vLLM, ollama-openai)
 * is genuinely free — but this same provider also serves OpenRouter-style
 * `org/model` ids (`openai/o3`, per `model-capabilities.ts:bareModelId`),
 * which DO cost money. A slash-in-the-id heuristic cannot safely tell those
 * two apart, and mispricing a paid OpenRouter call as a free local one would
 * reproduce the exact "real spend reported as $0" defect this table exists
 * to fix. So this module makes no local-runner special case: EVERY model
 * absent from {@link MODEL_PRICING} — local shim or otherwise — prices as
 * `undefined` (unknown), never `0`. A future PR that wants free-by-default
 * local pricing should key it off something more specific than "has a
 * slash" (an explicit allowlist, or a config flag scoped to the local
 * base-URL) rather than widening this heuristic.
 *
 * @module agent/providers/openai-compatible/pricing
 */

import { deriveXaiCallCostUsd } from '../xai/pricing.js';
import { clampPositive, lookupPricing as sharedLookupPricing } from '../shared/pricing-utils.js';

/**
 * Rates are USD per 1 million tokens.
 *
 * MAINTENANCE: these are OpenAI's publicly announced list prices. Original
 * gpt-4o/4.1/o-series entries as of 2025-04 (gpt-4.1 launch window), extended
 * 2026-08 to include o1-preview alias and o1-pro. GPT-5.6 and GPT-6 families
 * added 2026-09-25 — verified from developers.openai.com/api/docs/pricing and
 * the per-model pages on that date. Update this table whenever OpenAI revises
 * rates or ships a new model family; an unknown model yields `undefined` cost
 * (never zero) — see {@link deriveCallCostUsd}.
 *
 * Contract: only standard list prices for prompts ≤272K input tokens are
 * modeled here. The following are NOT modeled:
 *   - Long-context surcharge (>272K input tokens: 2× input + cache, 1.5× output)
 *   - Batch/Flex processing (50% of standard)
 *   - Fast mode (2× standard)
 *   - Cache-write fees (1.25× input per MTok, charged separately by the API)
 * These tiers would require per-call context (prompt length, processing tier,
 * whether the call is a cache prime) that is not available in the provider's
 * usage block. Adding them without that signal would produce wrong estimates
 * more often than correct ones.
 */
export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Discounted rate for cached input tokens (default: no discount, i.e. inputPerMTok). */
  cachedInputPerMTok?: number;
}

/** @internal exported only for unit tests */
export const MODEL_PRICING: ReadonlyMap<string, ModelPricing> = new Map<string, ModelPricing>([
  // GPT-4o family.
  ['gpt-4o', { inputPerMTok: 2.5, outputPerMTok: 10.0, cachedInputPerMTok: 1.25 }],
  ['gpt-4o-mini', { inputPerMTok: 0.15, outputPerMTok: 0.6, cachedInputPerMTok: 0.075 }],
  // GPT-4.1 family (GA 2025-04-14).
  ['gpt-4.1', { inputPerMTok: 2.0, outputPerMTok: 8.0, cachedInputPerMTok: 0.5 }],
  ['gpt-4.1-mini', { inputPerMTok: 0.4, outputPerMTok: 1.6, cachedInputPerMTok: 0.1 }],
  ['gpt-4.1-nano', { inputPerMTok: 0.1, outputPerMTok: 0.4, cachedInputPerMTok: 0.025 }],
  // o-series reasoning models.
  ['o1', { inputPerMTok: 15.0, outputPerMTok: 60.0, cachedInputPerMTok: 7.5 }],
  ['o1-preview', { inputPerMTok: 15.0, outputPerMTok: 60.0, cachedInputPerMTok: 7.5 }],
  ['o1-pro', { inputPerMTok: 150.0, outputPerMTok: 600.0 }], // No caching discount.
  ['o1-mini', { inputPerMTok: 3.0, outputPerMTok: 12.0, cachedInputPerMTok: 1.5 }],
  ['o3', { inputPerMTok: 2.0, outputPerMTok: 8.0, cachedInputPerMTok: 0.5 }],
  ['o3-mini', { inputPerMTok: 1.1, outputPerMTok: 4.4, cachedInputPerMTok: 0.55 }],
  ['o4-mini', { inputPerMTok: 1.1, outputPerMTok: 4.4, cachedInputPerMTok: 0.275 }],
  // GPT-5.6 family — source: developers.openai.com/api/docs/pricing, verified 2026-09-25.
  // Standard (≤272K input) list rates only; long-context/batch/fast not modeled (see Contract above).
  ['gpt-5.6-sol', { inputPerMTok: 4.0, outputPerMTok: 20.0, cachedInputPerMTok: 0.4 }],
  ['gpt-5.6-terra', { inputPerMTok: 2.0, outputPerMTok: 12.0, cachedInputPerMTok: 0.2 }],
  ['gpt-5.6-luna', { inputPerMTok: 0.2, outputPerMTok: 1.2, cachedInputPerMTok: 0.02 }],
  // GPT-6.3-astra — source: developers.openai.com/api/docs/pricing, verified 2026-12-13.
  // Standard (≤272K input) list rates only; long-context/batch/fast not modeled (see Contract above).
  ['gpt-6.3-astra', { inputPerMTok: 8.0, outputPerMTok: 40.0, cachedInputPerMTok: 0.4 }],
  // GPT-6.2/6.1-terra family — source: developers.openai.com/api/docs/pricing, verified 2026-11-25.
  // Standard (≤272K input) list rates only; long-context/batch/fast not modeled (see Contract above).
  ['gpt-6.2-astra', { inputPerMTok: 8.0, outputPerMTok: 40.0, cachedInputPerMTok: 0.8 }],
  ['gpt-6.2-sol', { inputPerMTok: 2.0, outputPerMTok: 10.0, cachedInputPerMTok: 0.2 }],
  ['gpt-6.1-terra', { inputPerMTok: 1.0, outputPerMTok: 5.0, cachedInputPerMTok: 0.1 }],
  // GPT-6.0 family — source: developers.openai.com/api/docs/pricing, verified 2026-09-25.
  ['gpt-6-astra', { inputPerMTok: 10.0, outputPerMTok: 50.0, cachedInputPerMTok: 1.0 }],
  ['gpt-6-sol', { inputPerMTok: 2.0, outputPerMTok: 10.0, cachedInputPerMTok: 0.2 }],
  ['gpt-6-luna', { inputPerMTok: 0.1, outputPerMTok: 0.5, cachedInputPerMTok: 0.01 }],
]);

/**
 * Trailing `-YYYY-MM-DD` wire-id snapshot suffix, e.g. the `-2024-08-06` in
 * `gpt-4o-2024-08-06`. OpenAI's Chat Completions / Responses APIs echo the
 * concrete dated snapshot actually served even when the request named the
 * dateless alias, so a table keyed by alias needs this stripped to match.
 * Anthropic's equivalent (`anthropic-direct/pricing.ts:DATE_SUFFIX`) is an
 * 8-digit run with no separators; OpenAI's uses dashes, hence the distinct
 * pattern rather than a shared one.
 */
const DATE_SUFFIX = /-\d{4}-\d{2}-\d{2}$/;

/**
 * Contract: exact match first; on a miss, strip one trailing dated-snapshot
 * suffix and retry against the same table. Mirrors
 * `anthropic-direct/pricing.ts:lookupPricing` — a model matching neither form
 * returns `undefined`; this never invents a mapping.
 *
 * Normalises the model id to lowercase before delegating to
 * {@link sharedLookupPricing} with this provider's {@link DATE_SUFFIX} pattern,
 * preserving the original trim-and-lowercase contract of this provider.
 */
function lookupPricing(model: string): ModelPricing | undefined {
  const lowered = model.trim().toLowerCase();
  return sharedLookupPricing(lowered, MODEL_PRICING, DATE_SUFFIX);
}

/**
 * Contract: returns the USD cost of ONE API call, or `undefined` when the
 * model is absent from {@link MODEL_PRICING} — callers must treat `undefined`
 * as "cost unavailable" and must never coerce it to zero. See the module
 * docstring for why this includes local OpenAI-shim models rather than
 * special-casing them to a deliberate zero.
 *
 * `inputTokens` must be the raw `usage.prompt_tokens` (Chat Completions) or
 * `usage.input_tokens` (Responses) total. Unlike Anthropic — where
 * `input_tokens` EXCLUDES cache — OpenAI's total already INCLUDES cached
 * tokens (`cachedInputTokens` is a subset of it; see the `contextWindowTokens`
 * docstring on `ProviderUsage` in `provider.ts`). So the plain-rate portion
 * priced here is `inputTokens - cachedInputTokens`, not `inputTokens` verbatim
 * — pricing the full total at the plain rate would double-bill the cached
 * slice on top of its discounted rate.
 *
 * Pure: no env reads, no clock. All token-count parameters are clamped to
 * finite, non-negative values before use, and `cachedInputTokens` is further
 * clamped to never exceed `inputTokens` so a malformed usage block cannot
 * drive the plain-rate portion negative.
 *
 * @internal exported for unit tests
 */
export function deriveCallCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
): number | undefined {
  const pricing = lookupPricing(model);
  if (!pricing) {
    // Known metered Grok ids (xai provider composition) share this formula.
    return deriveXaiCallCostUsd(model, inputTokens, outputTokens, cachedInputTokens);
  }

  const M = 1_000_000;
  const safeInput = clampPositive(inputTokens);
  const safeOutput = clampPositive(outputTokens);
  const safeCached = Math.min(clampPositive(cachedInputTokens), safeInput);
  const plainInput = safeInput - safeCached;

  const cachedRate = pricing.cachedInputPerMTok ?? pricing.inputPerMTok;
  const inputCost = (plainInput / M) * pricing.inputPerMTok;
  const cachedCost = (safeCached / M) * cachedRate;
  const outputCost = (safeOutput / M) * pricing.outputPerMTok;

  return inputCost + cachedCost + outputCost;
}

/**
 * OpenAI fast (priority) tier price multiplier.
 *
 * Contract: applies ONLY when the response CONFIRMED `service_tier:
 * "priority"` — not merely when it was requested — so a silently-downgraded
 * call is billed at standard rates. Approximate: sourced from
 * https://platform.openai.com/docs/guides/fast-mode (not independently re-checked).
 * Marked approximate because OpenAI's published rate is 2× standard and may
 * change; this expression is intentionally isolated here so a one-line edit
 * updates all callers.
 */
const OPENAI_FAST_MULTIPLIER = 2;

/**
 * Contract: same as {@link deriveCallCostUsd} but applies the
 * {@link OPENAI_FAST_MULTIPLIER} (2×) when `confirmedPriorityTier` is true.
 *
 * `confirmedPriorityTier` must come from the API response's `service_tier`
 * field, NOT from the request intent — we price what was billed, not what
 * was asked. Returns `undefined` when the model is unpriced (same contract
 * as the base function).
 *
 * Pure: no env reads, no clock. Approximate: see
 * https://platform.openai.com/docs/guides/fast-mode — the 2× rate is
 * OpenAI's stated public multiplier and may change.
 */
export function deriveCallCostUsdWithTier(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
  confirmedPriorityTier = false,
): number | undefined {
  const base = deriveCallCostUsd(model, inputTokens, outputTokens, cachedInputTokens);
  if (base === undefined) return undefined;
  return confirmedPriorityTier ? base * OPENAI_FAST_MULTIPLIER : base;
}
