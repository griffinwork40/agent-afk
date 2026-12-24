/**
 * Per-model token caps:
 *   - `MODEL_MAX_OUTPUT_TOKENS` / `maxOutputTokensFor` — the Messages-API
 *     `max_tokens` ceiling, resolved by `session/query-options.ts` against
 *     the `'max'` sentinel.
 *   - `MODEL_CONTEXT_LIMITS` / `contextLimitFor` — the full context-window
 *     size, used by the provider's `getContextUsage()` to compute a
 *     percentage and by the CLI status line to format the "of N" suffix.
 *
 * Both live in the agent layer so providers can look them up without
 * reaching back into CLI code; CLI consumers re-export from
 * `src/cli/model-limits.ts` for backward compatibility.
 *
 * @module agent/model-limits
 */

import type { ClaudeModel } from './types.js';
import { resolveModelInput, contextWindowOverrideFor, maxOutputTokensOverrideFor } from './session/model-slots.js';
import { isOSeriesModel, OPENAI_COMPAT_THIRD_PARTY_PREFIXES } from './model-capabilities.js';
import { catalogContextWindow } from './providers/openai-compatible/models-catalog.capabilities.js';
import { loadModelsCatalog } from './providers/openai-compatible/models-catalog.js';

/**
 * Keys cover both short aliases (`opus`, `sonnet`, `haiku`, `*_1m`) and the
 * full model IDs `resolveModelId` emits, so lookups work either side of the
 * alias boundary. Unknown models fall back to a conservative 64k — the
 * smaller of the documented 2026-Q1 caps, safe if the user passes an
 * unfamiliar proxy-keyed model string.
 */
export const MODEL_MAX_OUTPUT_TOKENS: Record<string, number> = {
  opus: 128_000,
  opus_1m: 128_000,
  'opus-5.5_1m': 128_000,
  sonnet: 128_000,
  sonnet_1m: 128_000,
  haiku: 128_000,
  fable: 128_000,
  // Claude Opus 5 (GA 2026-07-24): 128k max output.
  'claude-opus-5': 128_000,
  // Claude Opus 5.5 (released 2026-09-22): same 128k max output as Opus 5.
  'claude-opus-5-5': 128_000,
  // Claude Opus 5.6 (released 2026-12-21): 128k max output, same as Opus 5.5.
  'claude-opus-5-6': 128_000,
  // Claude Sonnet 5.5 (released 2026-09-28): 128k max output, per the models
  // overview table (verified 2026-09-28).
  'claude-sonnet-5-5': 128_000,
  // Claude Haiku 5.5 (released 2026-10-07): 128k max output (was 64k on Haiku
  // 4.5), per the Haiku 5.5 overview (verified 2026-10-08).
  'claude-haiku-5-5': 128_000,
  // 'claude-opus-4-8' is no longer a first-class alias (MODEL_MAP.opus now
  // resolves to claude-opus-5) but remains Active per Anthropic's deprecation
  // table and reachable by its raw wire id (`--model claude-opus-4-8`, a config
  // or env override), so its 128k output cap is retained. Dropping it would
  // silently halve maxOutputTokensFor('claude-opus-4-8') to the 64k
  // DEFAULT_MAX_OUTPUT fallback. (Alias lineage, for git blame: 'claude-opus-4-6'
  // → 4-7 on 2026-04, 4-7 → 4-8 on 2026-05-28, 4-8 → opus-5 on 2026-07-24.)
  'claude-opus-4-8': 128_000,
  // Opus 4.7 and 4.6 take the same 128k ceiling for the same reason, and both are
  // likewise Active (retirement not sooner than 2027-04-16 / 2027-02-05). The rule
  // is capability-derived, not per-model generosity: "A single request to any model
  // with a 1M-token context window can generate up to 128k output tokens
  // (`max_tokens`)" — and that page's 1M list names Opus 4.8, 4.7 AND 4.6.
  // <https://platform.claude.com/docs/en/build-with-claude/context-windows>
  // Both were absent here, so maxOutputTokensFor() silently halved them to the 64k
  // DEFAULT_MAX_OUTPUT — the exact failure the 4.8 comment above warns about.
  'claude-opus-4-7': 128_000,
  'claude-opus-4-6': 128_000,
  // Claude Sonnet 5 (GA 2026-06): 128k max output — the SAME ceiling as Sonnet
  // 4.6, not an increase over it.
  'claude-sonnet-5': 128_000,
  // Claude Sonnet 4.6: 128k max output. Not a first-class alias (MODEL_MAP.sonnet
  // resolves to claude-sonnet-5) but reachable by its raw wire id (`--model
  // claude-sonnet-4-6`, a config or env override) and already priced in
  // providers/anthropic-direct/pricing.ts. First-party source — the migration
  // guide's 4.6 → 5 section: "128k max output tokens (unchanged): Claude Sonnet 5
  // supports up to 128k output tokens, the same as Claude Sonnet 4.6."
  // <https://platform.claude.com/docs/en/about-claude/models/migration-guide>
  // Unlike the previous 64k value, this pin is NOT a runtime no-op: it doubles
  // the DEFAULT_MAX_OUTPUT (64k) fallback 4.6 would otherwise inherit.
  'claude-sonnet-4-6': 128_000,
  'claude-haiku-4-5-20251001': 64_000,
  // Claude Fable 5 (Mythos-class, GA 2026-06-09): 128k max output.
  'claude-fable-5': 128_000,
  // Claude Fable 5.1: 1M context / 128k output; successor to Fable 5.
  'claude-fable-5-1': 128_000,
  // Claude Fable 5.2: 1M context / 128k output; successor to Fable 5.1.
  'claude-fable-5-2': 128_000,
  // OpenAI GPT-5.6 family (GA 2026-07-09) + GPT-5.5. maxOutputTokensFor() is
  // provider-agnostic: the openai-compatible query path
  // (query/model-params.ts:resolveEffectiveMaxOutputTokens) calls it to bound
  // output when config.maxOutputTokens is unset. Without these entries the
  // gpt-5.x/6.x ids fall through to DEFAULT_MAX_OUTPUT (64k) and silently cap
  // responses at half their real 128k output ceiling (per OpenAI API docs:
  // gpt-5.5, gpt-5.6 sol/terra/luna support 128k max output). The gpt-6 values
  // below are an UNVERIFIED estimate carried over from the 5.x family; the Codex
  // catalog exposes no max-output figure to check them against.
  'gpt-6.3-astra': 128_000,
  'gpt-6.2-sol': 128_000,
  'gpt-6.2-astra': 128_000,
  'gpt-6.1-terra': 128_000,
  'gpt-6.1-sol': 128_000,
  'gpt-6-astra': 128_000,
  'gpt-6-sol': 128_000,
  'gpt-6-luna': 128_000,
  'gpt-5.5': 128_000,
  'gpt-5.6': 128_000,
  'gpt-5.6-sol': 128_000,
  'gpt-5.6-terra': 128_000,
  'gpt-5.6-luna': 128_000,
  // Cerebras Shared Inference. Invariant: AFK's choice, NOT a documented
  // provider cap (Cerebras bounds completion length only by the context window).
  // It must stay well below the free-tier window pinned in MODEL_CONTEXT_LIMITS:
  // guardContextOverflow fails a request when input + this ceiling > window, so
  // the 64k default against a ~64k window would fail every turn after the first.
  // 16k output leaves ~48k for AFK's system prompt + tools + history.
  'gpt-oss-120b': 16_384,
  'qwen-3.8-27b': 16_384,
} as const;

const DEFAULT_MAX_OUTPUT = 64_000;

/**
 * Look up the max-output-tokens cap for a model identifier, but ONLY when it
 * is explicitly listed in {@link MODEL_MAX_OUTPUT_TOKENS}. Returns `undefined`
 * for unknown ids instead of the {@link DEFAULT_MAX_OUTPUT} guess, so callers
 * can tell a documented ceiling apart from a fallback — e.g. deciding whether
 * clamping an explicit user-supplied cap is safe (see
 * `providers/openai-compatible/query/model-params.ts:resolveEffectiveMaxOutputTokens`,
 * which must not clamp a `mlx-community/…` or `openrouter/…` id down to a
 * guessed number the provider may not actually enforce).
 */
export function maxOutputTokensForKnown(model: ClaudeModel | string): number | undefined {
  const lowered = String(model).trim().toLowerCase();
  // Resolve slot alias → bound id so a rebound tier gets the correct cap.
  // Must run before the per-slot override lookup (keyed on the concrete id)
  // and before the _1m table lookup — a per-slot maxOutputTokens on a _1m id
  // would otherwise be silently skipped (mirrors contextLimitFor behaviour).
  const id = resolveModelInput(model) ?? String(model);
  // Per-slot override wins over the built-in table — same precedence as
  // contextWindowOverrideFor in contextLimitFor.
  const slotOverride = maxOutputTokensOverrideFor(id);
  if (slotOverride !== undefined) return slotOverride;
  // Preserve explicit *_1m aliases (a context-window choice) after the slot
  // override check so per-slot caps can still narrow a _1m model's output.
  if (lowered.endsWith('_1m')) {
    const oneM = MODEL_MAX_OUTPUT_TOKENS[lowered];
    if (oneM !== undefined) return oneM;
  }
  return MODEL_MAX_OUTPUT_TOKENS[id] ?? MODEL_MAX_OUTPUT_TOKENS[id.toLowerCase()];
}

/**
 * Look up the max-output-tokens cap for a given model identifier.
 * Accepts short aliases and full IDs.
 *
 * For models listed in {@link MODEL_MAX_OUTPUT_TOKENS} or carrying a per-slot
 * `maxOutputTokens` override, returns that value directly.
 *
 * For unlisted openai-compatible ids (HF-style `org/model`, or gpt/o/codex/
 * grok/third-party prefixes) that have a configured `contextWindow`, derives a
 * smarter default: `min(64_000, floor(contextWindow / 4))`. This prevents the
 * flat 64k guess from reserving half the window for output that never arrives
 * on a self-hosted model with e.g. a 128k or 32k context window.
 *
 * Anthropic-routed and listed models are unaffected.
 */
export function maxOutputTokensFor(model: ClaudeModel | string): number {
  // Resolve once and reuse — maxOutputTokensForKnown already calls
  // resolveModelInput internally; we resolve again here only to pass the
  // concrete id to the openai-compat derived-default path without a second
  // alias lookup.
  const id = resolveModelInput(model) ?? String(model);
  const known = maxOutputTokensForKnown(model);
  if (known !== undefined) return known;
  // For unlisted openai-compatible ids with a per-slot contextWindow, derive
  // a sensible default instead of the flat 64k guess.
  if (routesToOpenAICompatible(id)) {
    const slotWindow = contextWindowOverrideFor(id);
    if (slotWindow !== undefined) {
      // Math.max(1, ...) ensures contextWindow < 4 never returns 0.
      return Math.min(DEFAULT_MAX_OUTPUT, Math.max(1, Math.floor(slotWindow / 4)));
    }
  }
  return DEFAULT_MAX_OUTPUT;
}

/**
 * Per-model context-window limits.
 *
 * Lookup falls back per-provider when the model isn't listed:
 *   - Anthropic-routed models (no slash, no gpt/o/codex prefix) get 200k.
 *     Every published Claude model uses at least 200k, so this errs on the
 *     side of accurate percentages for unknown short aliases.
 *   - openai-compatible-routed models (HF-style `org/model`, or gpt/o/codex
 *     prefix) get 256k. Local OpenAI-shim runners (MLX, llama.cpp, vLLM,
 *     ollama-openai) mostly serve modern long-context models -- Qwen3.5/3.6
 *     ships 256k native, Llama-3.x sits at 128k, gpt-4.1 hits 1M -- so 256k
 *     is a closer median than the 200k Claude fallback. Known OpenAI-branded
 *     models are listed explicitly below; only unknown HF-style and
 *     gpt/o/codex models hit this fallback.
 *
 * See `DEFAULT_CONTEXT_LIMIT_OPENAI_COMPATIBLE` and
 * `routesToOpenAICompatible` below.
 */
export const MODEL_CONTEXT_LIMITS: Record<string, number> = {
  // Claude aliases. Opus 5 (like Sonnet 5 / Fable 5) ships a native 1M window
  // with no beta header. Base `opus` reports the true 1M window but auto-compacts
  // early for cost/latency (see MODEL_AUTOCOMPACT_BUDGET below); `opus_1m` opts
  // into the full window.
  opus: 1_000_000,
  opus_1m: 1_000_000,
  'opus-5.5_1m': 1_000_000,
  // Sonnet 5 ships a 1M-token context window natively (like Fable 5) — no beta
  // header required: per Anthropic's docs 1M is both the default and the maximum,
  // with no smaller variant. The `sonnet` alias, the `sonnet_1m` alias, and the
  // `claude-sonnet-5` wire id all report the full 1M window. Base `sonnet` still
  // auto-compacts early for cost/latency (see MODEL_AUTOCOMPACT_BUDGET /
  // autoCompactLimitFor below) — that is a compaction policy, NOT a smaller window.
  sonnet: 1_000_000,
  sonnet_1m: 1_000_000,
  // `haiku` now resolves to Claude Haiku 5.5, which has a native 1M window
  // (Haiku 4.5 was 200k; its raw wire id keeps the 200k fallback).
  haiku: 1_000_000,
  // Claude Haiku 5.5 (released 2026-10-07): native 1M window, no beta header.
  'claude-haiku-5-5': 1_000_000,
  // Native 1M-context models (no `_1m` opt-in needed). Keyed by both the short
  // alias (where one exists) and the wire id so lookups hit either side of the
  // alias boundary.
  fable: 1_000_000,
  'claude-fable-5': 1_000_000,
  'claude-fable-5-1': 1_000_000,
  'claude-fable-5-2': 1_000_000,
  'claude-sonnet-5': 1_000_000,
  // Claude Opus 5 (GA 2026-07-24): native 1M window. Base `opus` still
  // auto-compacts early via MODEL_AUTOCOMPACT_BUDGET (cost/latency policy).
  'claude-opus-5': 1_000_000,
  // Claude Opus 5.5 (released 2026-09-22): native 1M window, same as Opus 5.
  'claude-opus-5-5': 1_000_000,
  // Claude Opus 5.6 (released 2026-12-21): native 1M window, no beta header.
  'claude-opus-5-6': 1_000_000,
  // Claude Sonnet 5.5 (released 2026-09-28): native 1M window, same as Sonnet 5.
  'claude-sonnet-5-5': 1_000_000,
  // Opus 4.8 / 4.7 / 4.6: native 1M windows, no beta header — the same
  // context-windows page cited below for Sonnet 4.6 names all three opus
  // generations in its 1M list, and all three are Active per the deprecation
  // table (retirement not sooner than 2027-05-28 / 2027-04-16 / 2027-02-05).
  // All three were missing here and inherited DEFAULT_CONTEXT_LIMIT (200k),
  // under-reporting a 1M window by 5x. That direction is the safe one — early
  // compaction, not mid-run API errors — but it silently truncated usable
  // context on models the user explicitly selected by wire id. Opus 4.5 is
  // deliberately NOT listed: it is absent from the docs' 1M list, so the 200k
  // fallback is correct for it.
  'claude-opus-4-8': 1_000_000,
  'claude-opus-4-7': 1_000_000,
  'claude-opus-4-6': 1_000_000,
  // Claude Sonnet 4.6: native 1M window, GA — no beta header required. An earlier
  // revision pinned this at 200k on the premise that the 4.x line gated 1M behind
  // a `context-1m` beta this repo never sends. That premise was stale: 1M is now
  // generally available, and per Anthropic "For every model with a 1M-token
  // context window, 1M is the default: you don't need a beta header, and
  // long-context requests are billed at standard pricing."
  // <https://platform.claude.com/docs/en/build-with-claude/context-windows>
  // That page names Sonnet 4.6 in the 1M list; the launch post's "1M in beta"
  // wording predates GA and is what the stale pin was derived from. Cost/latency
  // throttling of the base alias belongs in MODEL_AUTOCOMPACT_BUDGET below — this
  // table stays truthful about the wire capability.
  'claude-sonnet-4-6': 1_000_000,
  // OpenAI flagship + cost-tier models (windows per OpenAI platform docs
  // as of 2026-Q1). Listed here so the openai-compatible provider's
  // getContextUsage() returns an accurate percentage instead of the
  // openai-compatible fallback below.
  'gpt-4o': 128_000,
  'gpt-4o-mini': 128_000,
  'gpt-4.1': 1_000_000,
  'gpt-4.1-mini': 1_000_000,
  // OpenAI GPT-6 family is deliberately ABSENT from this table. Its ids are
  // ChatGPT-subscription tier ids with no published API-tier window, so
  // contextLimitFor() falls through to the Codex catalog's context_window
  // (gpt-6.1-sol 500k, the rest 272k as of 2026-10-16). A hardcoded guess here
  // would outrank the catalog on every non-subscription path and, at 1M, exceed
  // even the catalog's 872k maxContextWindow so compaction would fire too late.
  // Add entries only once an authoritative API-tier window is published.
  // OpenAI GPT-5.6 family (GA 2026-07-09). The `gpt-5.6` alias routes to
  // `gpt-5.6-sol` (flagship); `-terra` is the balanced tier and `-luna` the
  // high-volume tier. All ship the flagship 5.x ~1.05M-token window (rounded to
  // 1M here to match the gpt-4.1 / gpt-5.5 convention above). Keyed by the alias
  // and all three variant ids so getContextUsage() reports an accurate percentage
  // regardless of which id the user pins. gpt-5.5 is included as the prior
  // flagship (the ChatGPT/Codex backend baseline) so it stops falling through to
  // the 262k openai-compatible default.
  'gpt-5.5': 1_000_000,
  'gpt-5.6': 1_000_000,
  'gpt-5.6-sol': 1_000_000,
  'gpt-5.6-terra': 1_000_000,
  'gpt-5.6-luna': 1_000_000,
  // OpenAI reasoning models — o-series. All 200k context windows except
  // o1-mini (128k).
  o1: 200_000,
  'o1-mini': 128_000,
  o3: 200_000,
  'o3-mini': 200_000,
  'o4-mini': 200_000,
  // mlx-community local models served via MLX LM's OpenAI-compatible shim
  // (AFK_OPENAI_BASE_URL=http://localhost:8080/v1 AFK_MODEL=mlx-community/…).
  // Context windows per mlx-community model cards (2025-Q2). Without these
  // entries, contextLimitFor() falls back to DEFAULT_CONTEXT_LIMIT_OPENAI_COMPATIBLE
  // (262k), which exceeds the actual 128k window and silently allows overruns.
  'mlx-community/qwen3-30b-a3b-4bit': 128_000,
  'mlx-community/qwen3-32b-4bit': 128_000,
  'mlx-community/qwen2.5-coder-32b-instruct-4bit': 131_072,
  // Invariant: Cerebras Shared Inference — FREE-tier context windows, on purpose.
  // Source: inference-docs.cerebras.ai/models/overview (2026-10-02): gpt-oss-120b
  // 65k free / 131k paid; qwen-3.8-27b 64k free / 128k paid. The window depends
  // on the ACCOUNT tier, which contextLimitFor() cannot see (it keys on the
  // model id only), so the table pins the conservative value: overestimating
  // means a hard provider 400 on long sessions, underestimating only means
  // compacting earlier. Paid-tier users raise it per slot with the
  // `contextWindow` binding override (#2793), e.g.
  //   "local": { "id": "qwen-3.8-27b", "provider": "openai", "contextWindow": 128000 }
  // "65k" is read as 65_536 and "64k" as 64_000 (no more precise figure is
  // published). Without these entries gpt-oss-120b falls to the 262k
  // openai-compatible default and qwen-3.8-27b to the 200k Anthropic default.
  // Routing/classification safety: gpt-oss-120b starts with `gpt-` so
  // routesToOpenAICompatible returns true (correct). isReasoningModel only
  // matches /^gpt-5/ and isOSeriesModel matches /^o[0-9]/ — neither fires on
  // `gpt-oss-120b`, preserving standard chat-completions request shaping.
  'gpt-oss-120b': 65_536,
  'qwen-3.8-27b': 64_000,
  // xAI Grok — active wire ids only (docs.x.ai models/pricing, 2026-08).
  // Any other `grok-*` still routes and runs; unknown ids fall through to the
  // openai-compatible default via routesToOpenAICompatible (never invent
  // retired family windows here).
  'grok-4.6': 500_000,
  'grok-4.5': 500_000,
  'grok-4.3': 1_000_000,
  'grok-4.20-0309-reasoning': 1_000_000,
  'grok-4.20-0309-non-reasoning': 1_000_000,
  'grok-4.20-multi-agent-0309': 1_000_000,
  'grok-build-0.1': 256_000,
} as const;

const DEFAULT_CONTEXT_LIMIT = 200_000;
const DEFAULT_CONTEXT_LIMIT_OPENAI_COMPATIBLE = 262_144;

/**
 * Mirror of the openai-compatible branch of
 * `providers/index.ts:providerForModel`. Kept inline (rather than imported)
 * to avoid a `model-limits.ts` ↔ `providers/index.ts` cycle —
 * `providers/openai-compatible/query.ts` imports `contextLimitFor` from
 * this module, and `providers/index.ts` re-exports `OpenAICompatibleProvider`.
 *
 * If the routing rules in `providers/index.ts` change, update this predicate
 * in lock-step. `routing.test.ts` covers the provider router; the fallback
 * cases below in this module's test cover this predicate.
 */
function routesToOpenAICompatible(model: string): boolean {
  if (!model) return false;
  const lowered = model.trim().toLowerCase();
  if (!lowered) return false;
  // HuggingFace-style `org/model` ids (mlx-community/…, Qwen/…, TheBloke/…)
  // are served exclusively by local OpenAI-shim runners.
  if (lowered.includes('/')) return true;
  if (lowered.startsWith('gpt-') || lowered.startsWith('gpt_')) return true;
  if (isOSeriesModel(lowered)) return true;
  if (lowered.startsWith('codex-') || lowered.startsWith('codex_') || lowered === 'codex') return true;
  // Grok / xAI — first-class `xai` provider, OpenAI-compatible context defaults.
  if (lowered === 'grok' || lowered.startsWith('grok-') || lowered.startsWith('grok_')) return true;
  // Common third-party OpenAI-shim families that `providers/index.ts` Tier 3
  // also routes to openai-compatible. Without these, an unknown `deepseek-v4-pro`
  // or `qwen-3.8-27b` id falls through to the 200k Anthropic default instead of
  // the 262k openai-compatible fallback. Derived from OPENAI_COMPAT_THIRD_PARTY_PREFIXES
  // (model-capabilities.ts) — the single source of truth shared with providers/index.ts.
  if (OPENAI_COMPAT_THIRD_PARTY_PREFIXES.some(
    (p) => lowered.startsWith(`${p}-`) || lowered.startsWith(`${p}_`),
  )) return true;
  return false;
}

/**
 * Look up the context-window limit for a given model identifier.
 *
 * Accepts both the short ClaudeModel aliases and arbitrary model strings.
 * Precedence: per-slot `contextWindow` override → {@link MODEL_CONTEXT_LIMITS}
 * → the Codex models catalog's `context_window` (covers OpenAI ids the table
 * has not caught up with, e.g. the gpt-6 line) → per-provider default. The
 * table wins over the catalog on purpose: its entries are deliberate API-tier
 * values (gpt-5.5 → 1M) that a Codex-plan catalog figure must not shrink.
 * Unknown models fall back per-provider:
 *   - openai-compatible-routed (HF-style or gpt/o/codex prefix): 256k
 *   - everything else (Anthropic): 200k
 */
export function contextLimitFor(model: ClaudeModel | string, subscriptionPath = false): number {
  const lowered = String(model).trim().toLowerCase();
  // Preserve explicit *_1m aliases (1M context window) before resolution.
  const oneM = MODEL_CONTEXT_LIMITS[lowered];
  if (lowered.endsWith('_1m') && oneM !== undefined) return oneM;
  // Resolve slot alias → bound id, then look up the concrete id. A lowercased
  // fallback lets mixed-case HF-style ids (e.g.
  // "mlx-community/Qwen3-30B-A3B-4bit") still hit their entry.
  // Invariant: the override lookup below relies on resolveModelInput having run
  // first (alias → concrete id). An early return before this line (e.g. caching
  // by alias) would silently break alias callers whose slot has a contextWindow
  // override — the keyed lookup in contextWindowOverrideFor uses the concrete id.
  const id = resolveModelInput(model) ?? String(model);
  // Check per-slot contextWindow override BEFORE the built-in table. This lets
  // paid-tier users raise the window for providers whose limit depends on
  // account tier (e.g. Cerebras free 64k vs paid 128k on qwen-3.8-27b).
  // The override is keyed on the CONCRETE id so the lookup is effective on the
  // real provider path (providers call contextLimitFor with the resolved wire id).
  const slotOverride = contextWindowOverrideFor(id);
  if (slotOverride !== undefined) return slotOverride;
  // The Codex catalog governs only the ChatGPT OAuth wire, never API-key paths.
  if (subscriptionPath) {
    const entry = loadModelsCatalog().get(id);
    if (entry?.context_window && entry.effective_context_window_percent
      && entry.effective_context_window_percent > 0 && entry.effective_context_window_percent <= 100) {
      // Only this OAuth model has been verified beyond the catalog's default window.
      const max = entry.max_context_window;
      const window = id === 'gpt-6.3-astra' && max !== undefined && Number.isSafeInteger(max)
        && max > entry.context_window ? max : entry.context_window;
      return Math.floor(window * entry.effective_context_window_percent / 100);
    }
  }
  const known = MODEL_CONTEXT_LIMITS[id] ?? MODEL_CONTEXT_LIMITS[id.toLowerCase()];
  if (known !== undefined) return known;
  const fromCatalog = catalogContextWindow(id);
  if (fromCatalog !== undefined) return fromCatalog;
  return routesToOpenAICompatible(id)
    ? DEFAULT_CONTEXT_LIMIT_OPENAI_COMPATIBLE
    : DEFAULT_CONTEXT_LIMIT;
}

/**
 * Per-model auto-compaction working budget (absolute tokens).
 *
 * Sonnet 5 ships a truthful 1M window, but resending the whole conversation
 * prefix every turn on a long DEFAULT session is slow and expensive. So base
 * `sonnet` triggers auto-compaction around a smaller working budget rather than
 * at `threshold × 1M`. This is a deliberate cost/latency policy, NOT a claim
 * about the window (`MODEL_CONTEXT_LIMITS` stays truthful at 1M): the full
 * window is one `sonnet_1m` away (the `_1m` opt-in bypasses the budget), or the
 * user can raise the `autoCompact` threshold. Keyed by the resolved wire id so
 * both the `sonnet` alias and a literal `claude-sonnet-5` requestedModel hit it.
 */
const MODEL_AUTOCOMPACT_BUDGET: Record<string, number> = {
  'claude-sonnet-5': 200_000,
  // Opus 5 ships a native 1M window, but base `opus` keeps compacting around a
  // 200k working budget — preserving pre-Opus-5 behavior (opus-4-8 effectively
  // compacted at its 200k window) and avoiding a silent cost/latency jump on
  // long base-`opus` sessions. `opus_1m` bypasses this via the `_1m`
  // short-circuit in autoCompactLimitFor.
  'claude-opus-5': 200_000,
  // Opus 5.5 (released 2026-09-22): same cost/latency policy as Opus 5.
  // `opus-5.5_1m` (alias in DIRECT_MODEL_ALIASES) bypasses this via the
  // `_1m` short-circuit in autoCompactLimitFor; raw wire id keeps the
  // bounded working budget.
  'claude-opus-5-5': 200_000,
  // Opus 5.6 (released 2026-12-21): same cost/latency policy as Opus 5.5.
  'claude-opus-5-6': 200_000,
  // Sonnet 5.5 (released 2026-09-28): same cost/latency policy as Sonnet 5.
  'claude-sonnet-5-5': 200_000,
  // Haiku 5.5 (released 2026-10-07): native 1M window, but keep the 200k
  // working budget Haiku 4.5 effectively had (its whole window), so the alias
  // bump does not silently 5x long-session prompt size. Note Haiku 5.5 bills
  // prompts over 100k at 5x the base rate (see pricing.ts).
  'claude-haiku-5-5': 200_000,
  // Sonnet 4.6 also ships a native 1M window (see MODEL_CONTEXT_LIMITS), so it
  // takes the same 200k working budget as its Sonnet 5 sibling: a raw
  // `claude-sonnet-4-6` session reports the truthful 1M window on the status line
  // while keeping the same cost/latency-bounded compaction trigger. `sonnet_1m`
  // bypasses this via the `_1m` short-circuit in autoCompactLimitFor.
  'claude-sonnet-4-6': 200_000,
  // Opus 4.8 / 4.7 / 4.6 now report truthful 1M windows, so they need the same
  // 200k working budget as every other 1M model here. Without these entries the
  // context-limit correction above would have silently raised their compaction
  // trigger 5x — turning a bookkeeping fix into a real cost/latency regression on
  // sessions that were previously compacting at 200k. `opus_1m` bypasses this via
  // the `_1m` short-circuit; a raw wire id keeps the bounded budget.
  'claude-opus-4-8': 200_000,
  'claude-opus-4-7': 200_000,
  'claude-opus-4-6': 200_000,
};

/**
 * Token limit at which auto-compaction should trigger for a model: its context
 * window, capped by its {@link MODEL_AUTOCOMPACT_BUDGET} entry when one exists.
 * Used ONLY by the turn loop's auto-compaction check — the status-line /
 * percentage path uses {@link contextLimitFor} (the true window). Mirrors
 * `contextLimitFor`'s alias handling: an explicit `*_1m` opt-in always uses the
 * full window, never the reduced budget. Models with no budget entry return
 * their full window (identical to the pre-budget behavior).
 */
export function autoCompactLimitFor(model: ClaudeModel | string, subscriptionPath = false): number {
  const window = contextLimitFor(model, subscriptionPath);
  const lowered = String(model).trim().toLowerCase();
  // Explicit *_1m opt-in → full window, never the reduced default budget.
  if (lowered.endsWith('_1m')) return window;
  const id = resolveModelInput(model) ?? String(model);
  const budget = MODEL_AUTOCOMPACT_BUDGET[id] ?? MODEL_AUTOCOMPACT_BUDGET[id.toLowerCase()];
  return budget !== undefined ? Math.min(window, budget) : window;
}
