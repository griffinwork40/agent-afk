/**
 * Pure parameter-resolution helpers for the anthropic-direct provider.
 *
 * These functions are stateless and carry zero dependency on the
 * {@link AnthropicDirectProvider} instance — extracted from `index.ts`
 * (issue #103) to shrink the provider file and isolate independently testable
 * logic. `index.ts` re-imports all of them and re-exports `resolveMaxTokens`,
 * `resolveThinkingParam`, and `resolveEffort` so the historical
 * `from './index.js'` import path stays valid for existing callers.
 *
 * @module agent/providers/anthropic-direct/resolve-params
 */

import type { ContentBlockParam, MessageParam, ThinkingConfigParam } from '@anthropic-ai/sdk/resources';
import { RESUME_BRIDGE_TEXT } from '../shared/resume-bridge.js';
import type { AgentConfig, ResumeHistoryTurn } from '../../types/config-types.js';
import type { EffortLevel, ThinkingConfig } from '../../types/sdk-types.js';
import { maxOutputTokensFor } from '../../model-limits.js';

/** Match opus-4.7 and later opus 4.x families that require adaptive thinking + summarized display. */
const isOpus47Plus = (model: string): boolean => /opus-4-(7|[89])/.test(model);

/**
 * Models that reject manual `{type:'enabled'}` extended thinking and must be
 * routed to adaptive thinking instead: the opus-4.7+ family plus Claude
 * Sonnet 5, Claude Opus 5, and Claude Opus 5.5 (adaptive-only per their model
 * cards — "Extended thinking: No / Adaptive thinking: Yes", the same profile
 * as Opus 4.8). Note: `opus-5-5` is matched by the `opus-5` branch of the
 * regex below.
 */
export const isFable51 = (model: string): boolean => /(claude-)?fable-5[-.]1(?:[-.@]|$)/.test(model);
export const isFable52 = (model: string): boolean => /(claude-)?fable-5[-.]2(?:[-.@]|$)/.test(model);

/**
 * Claude Haiku 5.5 (released 2026-10-07): adaptive thinking on by default,
 * `enabled` + `budget_tokens` is a 400, `disabled` is accepted only at
 * low/medium/high effort, and non-default `temperature`/`top_p`/`top_k` are a
 * 400 on every request. Sources: platform.claude.com
 * build-with-claude/thinking and models/haiku-5-5/migration-guide (verified
 * 2026-10-08). Haiku 4.5 and earlier keep the extended-thinking profile.
 */
export const isHaiku55 = (model: string): boolean => /(claude-)?haiku-5[-.]5(?:[-.@]|$)/.test(model);

/**
 * Claude Opus 5.6 (released 2026-12-21): adaptive thinking always on,
 * `disabled` / `between_tools` / `enabled`+`budget_tokens` are all a 400, the
 * server default effort is `medium`, and `temperature`/`top_p`/`top_k` must
 * be omitted. Source: platform.claude.com models/opus-5-6/migration-guide
 * (verified 2026-12-22).
 */
export const isOpus56 = (model: string): boolean => /(claude-)?opus-5[-.]6(?:[-.@]|$)/.test(model);

const requiresAdaptiveThinking = (model: string): boolean =>
  isOpus47Plus(model) || /(claude-)?(opus|sonnet)-5/.test(model) || isFable51(model) || isFable52(model) || isHaiku55(model);

// resolveAutoCompactThreshold moved to shared/auto-compact.ts (both providers
// auto-compact now). Re-exported here so existing importers (index.ts) resolve
// unchanged.
export { resolveAutoCompactThreshold } from '../shared/auto-compact.js';

/**
 * Module-scope dedupe for budget-clamp warnings, keyed so a single
 * misconfiguration warns once per process rather than once per turn.
 */
const warnedTokenClamps = new Set<string>();

/** Module-scope dedupe for temperature-clamp warnings. */
const warnedTemperatureClamps = new Set<string>();

/** Anthropic Messages API maximum temperature. */
const ANTHROPIC_MAX_TEMPERATURE = 1.0;

/**
 * Reset temperature-clamp dedup state. Exposed for tests only — do not call in production code.
 * @internal
 */
export function _resetWarnedTemperatureClampsForTest(): void {
  warnedTemperatureClamps.clear();
}

/**
 * Validate and clamp the sampling temperature for the Anthropic Messages API.
 *
 * The Anthropic API accepts `0.0`-`1.0`; values above `1.0` are rejected with
 * HTTP 400. The shared config layer (`settable-keys.ts`) permits `0`-`2` to
 * accommodate OpenAI's wider range, so the user can set `1.5` via
 * `/config set temperature 1.5` and have it silently accepted at the config tier
 * while the Anthropic wire rejects it at runtime.
 *
 * This function mirrors the `resolveMaxTokens` pattern: clamp with a one-time
 * warning rather than letting the request fail opaquely at the API boundary.
 * Values at or below `1.0` pass through unchanged. `undefined` stays `undefined`
 * (server default). Negative or non-finite values are treated as unset.
 */
export function isNonDefaultSamplingForbiddenModel(model: string | undefined): boolean {
  return typeof model === 'string' && (isFable51(model) || isFable52(model) || isHaiku55(model) || isOpus56(model));
}

export function resolveAnthropicTemperature(
  temperature: number | undefined,
  model?: string,
): number | undefined {
  if (temperature === undefined) return undefined;
  if (isNonDefaultSamplingForbiddenModel(model)) {
    const key = `fable-temp-drop:${model}`;
    if (!warnedTemperatureClamps.has(key)) {
      warnedTemperatureClamps.add(key);
      console.warn(
        `[afk] temperature=${temperature} dropped for ${model} (non-default sampling forbidden)`,
      );
    }
    return undefined;
  }
  if (!Number.isFinite(temperature) || temperature < 0) return undefined;
  if (temperature > ANTHROPIC_MAX_TEMPERATURE) {
    const key = `temp:${temperature}`;
    if (!warnedTemperatureClamps.has(key)) {
      warnedTemperatureClamps.add(key);
      console.warn(
        `[afk] temperature ${temperature} exceeds the Anthropic maximum (${ANTHROPIC_MAX_TEMPERATURE}); clamping to ${ANTHROPIC_MAX_TEMPERATURE}.`,
      );
    }
    return ANTHROPIC_MAX_TEMPERATURE;
  }
  return temperature;
}

/**
 * Fraction of `max_tokens` reserved for the visible reply when thinking is
 * explicitly enabled. Thinking tokens share the output budget on the Messages
 * API, so without a reserve the thinking budget can consume nearly all of
 * `max_tokens` and starve the final answer (a budget of `maxTokens - 1` leaves
 * one token for the reply). 0.25 keeps at least a quarter of the budget for the
 * reply while leaving the bulk for reasoning.
 */
const THINKING_OUTPUT_RESERVE_FRACTION = 0.25;

/**
 * Resolve the effective Messages-API `max_tokens`, clamped to the model's
 * documented output ceiling (`maxOutputTokensFor`).
 *
 * - A finite, positive `config.maxOutputTokens` is used as-is when it fits the
 *   ceiling and clamped down (with a one-time warning) when it exceeds it.
 *   Without the clamp an over-large value reaches the wire verbatim and the
 *   API rejects the request with HTTP 400.
 * - Any non-finite or non-positive value — including the
 *   `Number.POSITIVE_INFINITY` "model max" sentinel that `parseMaxOutputTokens`
 *   emits for `--max-output-tokens max` — falls back to the model ceiling.
 *
 * Exported for unit testing; the production caller is the query builder in
 * `index.ts`.
 */
export function resolveMaxTokens(config: AgentConfig, model: string): number {
  const ceiling = maxOutputTokensFor(model);
  const v = config.maxOutputTokens;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const requested = Math.floor(v);
    if (requested > ceiling) {
      const key = `max:${model}:${requested}`;
      if (!warnedTokenClamps.has(key)) {
        warnedTokenClamps.add(key);
        console.warn(
          `[afk] maxOutputTokens ${requested} exceeds the ${model} output ceiling (${ceiling}); clamping to ${ceiling}.`,
        );
      }
      return ceiling;
    }
    return requested;
  }
  return ceiling;
}

/**
 * Allowlisted `type` values for content blocks deserialized from sidecar JSON.
 *
 * These are the complete set of `ContentBlockParam` discriminants in the
 * Anthropic SDK — every entry in the `ContentBlockParam` union maps to exactly
 * one string here. Any block whose `type` is absent or not in this set is
 * silently dropped before the block array reaches the API (#2003).
 *
 * Security rationale: `userContentBlocks` and `assistantContentBlocks` are
 * JSON-deserialized from `$AFK_STATE_DIR/sessions/` sidecar files. An attacker
 * with local write access to those files could craft blocks with unknown or
 * crafted `type` values. Forwarding them verbatim to the Anthropic API could
 * replay attacker-controlled `tool_use` blocks (with arbitrary `name`/`input`)
 * into a resumed session. The allowlist check is the last defence before the
 * API call and must stay conservative.
 *
 * Keep in sync with ContentBlockParam union from @anthropic-ai/sdk.
 * When the SDK adds new discriminants, add them here -- unknown types
 * are silently filtered on resume (safe-fail, not safe-pass).
 * See: .sdk-dependency.lock.json for SDK import tracking.
 */
const ALLOWED_CONTENT_BLOCK_TYPES = new Set<string>([
  'text',
  'image',
  'document',
  'search_result',
  'thinking',
  'redacted_thinking',
  'tool_use',
  'tool_result',
  'server_tool_use',
  'web_search_tool_result',
]);

/**
 * Filter a raw (JSON-deserialized) content-block array, retaining only blocks
 * whose `type` field is a known `ContentBlockParam` discriminant.
 *
 * - Non-object entries, `null`, and entries without a string `type` field are
 *   dropped — they cannot be valid blocks.
 * - Entries with an unknown `type` are dropped — they may be attacker-crafted
 *   or from a future SDK version this binary does not understand.
 * - Valid entries are returned as `ContentBlockParam[]` via a type assertion
 *   that is now safe because the discriminant has been checked at runtime.
 *
 * Exported for unit testing; the production caller is `resumeHistoryToMessages`.
 */
export function filterContentBlocks(raw: unknown[] | undefined): ContentBlockParam[] {
  if (!raw || raw.length === 0) return [];
  const result: ContentBlockParam[] = [];
  for (const block of raw) {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) continue;
    const t = (block as Record<string, unknown>)['type'];
    if (typeof t !== 'string' || !ALLOWED_CONTENT_BLOCK_TYPES.has(t)) continue;
    result.push(block as ContentBlockParam);
  }
  return result;
}

/**
 * Check whether every `tool_use` block in an assistant turn has a
 * corresponding `tool_result` block in the **next** user turn.
 *
 * Per the Anthropic Messages API contract, `tool_result` blocks must appear
 * in the user turn that *immediately follows* the assistant turn that issued
 * the `tool_use` — never in the *preceding* user turn. Searching the
 * preceding user turn (`currentUserBlocks`) would cause false positives: a
 * `tool_result` from an earlier, unrelated tool exchange could satisfy the
 * pairing check for the current assistant turn's `tool_use` blocks.
 *
 * This function therefore searches **only** `nextUserBlocks` — the blocks
 * from the user turn that follows the assistant turn — and ignores the
 * preceding user turn entirely.
 *
 * Returns `true` when every `tool_use` id is covered by a `tool_result` in
 * `nextUserBlocks`; returns `true` trivially when there are no `tool_use`
 * blocks; returns `false` otherwise.
 *
 * **Staging note (INV-048):** This function is intentionally exported but has
 * no production caller yet — it is staged for the orphan-repair path. When
 * wiring it into orphan-repair callers, pass **only** `nextUserBlocks` (the
 * turn immediately following the assistant turn). The function signature
 * enforces this, but callers must not re-introduce a dual-search by accident
 * (i.e., do not also pass or search `currentUserBlocks`).
 *
 * Exported for unit testing.
 */
export function hasValidToolUsePairing(
  assistantBlocks: ContentBlockParam[],
  nextUserBlocks: ContentBlockParam[] | undefined,
): boolean {
  const toolUseIds = assistantBlocks
    .filter((b): b is Extract<ContentBlockParam, { type: 'tool_use' }> => b.type === 'tool_use')
    .map((b) => b.id);
  if (toolUseIds.length === 0) return true; // no tool_use blocks — pairing is trivially satisfied
  if (!nextUserBlocks || nextUserBlocks.length === 0) return false;
  const resultIds = new Set(
    nextUserBlocks
      .filter(
        (b): b is Extract<ContentBlockParam, { type: 'tool_result' }> => b.type === 'tool_result',
      )
      .map((b) => b.tool_use_id),
  );
  return toolUseIds.every((id) => resultIds.has(id));
}

/**
 * Contract: Rebuild a `MessageParam[]` from persisted `ResumeHistoryTurn` records.
 *
 * Two paths:
 *   - **Structured path** (new sidecars, v5.226+): when `assistantContentBlocks`
 *     or `userContentBlocks` is present on the turn, the full typed block array
 *     is used as the message `content`. Blocks (`tool_use`, `thinking`,
 *     `tool_result`, `text`) are passed through as-is. No `summarizeToolEvents`
 *     append is needed because the structured blocks already contain the tool
 *     information. **Pairing is not validated here** (see note below).
 *   - **Text fallback** (pre-v5.226 sidecars): turns with no content-block
 *     fields fall back to the legacy `{ role, content: string }` path so
 *     backward compatibility is preserved across upgrades.
 *
 * Content blocks from sidecars are validated by {@link filterContentBlocks}
 * before being forwarded to the API. Blocks with unknown or missing `type`
 * fields are dropped to prevent replay of attacker-crafted blocks (#2003).
 *
 * **Pairing note (#2008):** PR #1996 removed `hasValidToolUsePairing` from this
 * function. Orphan `tool_use` blocks in `assistantContentBlocks`, i.e. blocks
 * with no corresponding `tool_result` in the following user turn, are passed
 * through **unchanged**. Pairing is not validated here. The caller is
 * responsible for detecting and healing any such gaps before the history is
 * forwarded to the Anthropic API. `repairOrphanToolUses` in
 * `query-turn-driver.ts` fulfils that role; it scans all assistant messages,
 * not just the tail, to cover the multi-turn resume case (see
 * `repair-orphan-tool-uses.ts` for details).
 *
 * **Skip-guard (#2112):** When both `filterContentBlocks(turn.userContentBlocks)`
 * and `turn.user` are empty, the user turn would silently be skipped. If the
 * assistant turn for the same `ResumeHistoryTurn` would produce content, this
 * creates consecutive assistant messages that violate the Anthropic API's
 * role-alternation contract. The `else` fallback below emits a minimal
 * `{ role: 'user', content: '[resumed]' }` placeholder in that case, preventing
 * the violation from being constructed here. `repairOrphanToolUses` /
 * `repairRoleAlternation` (PR #2112) remain the downstream safety net for any
 * violations that reach the API layer.
 */
export function resumeHistoryToMessages(history: ResumeHistoryTurn[] | undefined): MessageParam[] | undefined {
  if (!history || history.length === 0) return undefined;
  const messages: MessageParam[] = [];
  for (const turn of history) {
    // Compute assistant content first so the skip-guard below can inspect it
    // before deciding whether to emit a placeholder user message.
    const assistantBlocks = filterContentBlocks(turn.assistantContentBlocks);

    // User turn —— prefer structured blocks when present, else text fallback.
    const userBlocks = filterContentBlocks(turn.userContentBlocks);
    if (userBlocks.length > 0) {
      messages.push({ role: 'user', content: userBlocks });
    } else if (turn.user.length > 0) {
      messages.push({ role: 'user', content: turn.user });
    } else {
      // Defense-in-depth: never skip a user message when the assistant turn
      // would produce content, which would create consecutive assistant messages
      // violating the Anthropic API's role-alternation contract. The downstream
      // repairRoleAlternation pass in repairOrphanToolUses is the primary guard;
      // this prevents the violation from being constructed in the first place.
      if (assistantBlocks.length > 0 || turn.assistant.length > 0) {
        messages.push({ role: 'user', content: RESUME_BRIDGE_TEXT });
      }
    }

    // Assistant turn —— prefer structured blocks when present, else text fallback.
    if (assistantBlocks.length > 0) {
      messages.push({ role: 'assistant', content: assistantBlocks });
    } else if (turn.assistant.length > 0) {
      messages.push({ role: 'assistant', content: turn.assistant });
    }
  }
  return messages.length > 0 ? messages : undefined;
}

/** Effort levels at which Opus 5 rejects `{type:'disabled'}` thinking. */
const OPUS5_DISABLED_FORBIDDEN_EFFORTS = new Set<string>(['xhigh', 'max']);

/**
 * Models where `{type:'disabled'}` thinking is unconditionally forbidden: the
 * API returns HTTP 400 at every effort level: Claude Opus 5.5 and 5.6 (plus
 * Fable 5.1/5.2). This is deliberately NOT `requiresAdaptiveThinking`: that predicate
 * means "rejects `enabled`", which does not imply "rejects `disabled`" (Opus
 * 4.7/4.8 and Sonnet 5 accept `disabled`). Claude Opus 5 rejects `disabled` only
 * at xhigh/max and is handled separately via OPUS5_DISABLED_FORBIDDEN_EFFORTS.
 */
const isAlwaysAdaptiveModel = (model: string): boolean =>
  /(claude-)?opus-5[-.]5/.test(model) || isOpus56(model) || isFable51(model) || isFable52(model);

/**
 * Claude Sonnet 5.5 rejects `{type:'disabled'}` with HTTP 400 and replaces it
 * with `{type:'between_tools'}` ("the lowest thinking setting", keeps up-front
 * thinking off). `between_tools` is accepted only at low/medium/high effort and
 * takes no other field (`display`/`budget_tokens` → 400). Source:
 * https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide#turn-off-up-front-thinking
 */
const isSonnet55 = (model: string): boolean => /(claude-)?sonnet-5[-.]5/.test(model);
const BETWEEN_TOOLS_FORBIDDEN_EFFORTS = new Set<string>(['xhigh', 'max']);

/**
 * Translate our internal {@link ThinkingConfig} into the Anthropic SDK wire
 * shape, applying model-specific fixups.
 *
 * Fixups for the adaptive-thinking-only models — the `claude-opus-4-7+`
 * family and `claude-sonnet-5` (see `requiresAdaptiveThinking`):
 *  - `{type: 'enabled'}` is rejected by the API; auto-route to `'adaptive'`.
 *    Callers that explicitly request `enabled` on these models get adaptive
 *    behaviour so the request still clears the API's validation.
 *  - `{type: 'disabled'}` is rejected by the API on adaptive-only models
 *    (HTTP 400 at every effort level). A legible agent-afk error is thrown
 *    before the first request rather than forwarding an invalid wire shape.
 *    For Claude Opus 5 specifically, `disabled` is only forbidden at
 *    `xhigh`/`max` effort; lower efforts are allowed through (#2073).
 *  - `display: 'summarized'` is always injected on adaptive/enabled configs.
 *    On 4.7+ the default display mode is `'omitted'` (thinking blocks are
 *    produced server-side but stripped before delivery), so this field is
 *    *required* to surface visible reasoning.  On earlier models it is
 *    harmless — the server already defaults to visible delivery.
 *
 * @param effort The effective effort level resolved for this request (used to
 *   determine whether Opus 5 rejects `disabled` at this effort level).
 *
 * @throws when thinking resolves to `enabled` (non-adaptive model) and
 *   `maxTokens <= 1024`: no `budget_tokens` can satisfy the API's
 *   `1024 <= budget < max_tokens`, so the request is unsatisfiable and we fail
 *   fast with a legible message rather than taking a per-turn HTTP 400 (#951).
 * @throws when thinking is `disabled` on an adaptive-only model, or on
 *   Claude Opus 5 at `xhigh`/`max` effort, where the API rejects the
 *   combination with HTTP 400 (#2073).
 */
export function resolveThinkingParam(
  tc: ThinkingConfig,
  maxTokens: number,
  model?: string,
  effort?: string,
): ThinkingConfigParam {
  switch (tc.type) {
    case 'adaptive':
      // Cast: the SDK ThinkingConfigAdaptive shape doesn't declare `display`
      // yet, but the server honours it.  We use a type assertion to avoid
      // pulling in a beta-SDK type across the module boundary.
      return { type: 'adaptive', display: 'summarized' } as ThinkingConfigParam;

    case 'disabled': {
      const m = typeof model === 'string' ? model : '';
      // Unconditionally adaptive-only models (opus-5-5, opus-5-6, fable-5-1+):
      // the API rejects {type:'disabled'} at every effort level.
      if (m.length > 0 && isAlwaysAdaptiveModel(m)) {
        throw new Error(
          `[afk] ${m} uses adaptive thinking that cannot be disabled. ` +
            `Remove --thinking disabled / AFK_THINKING=disabled, or use a model ` +
            `that supports extended thinking control (for example AFK_MODEL=sonnet).`,
        );
      }
      // Claude Sonnet 5.5: `disabled` → 400. Translate to the documented
      // replacement `between_tools` (same intent: no up-front thinking), which
      // itself 400s at xhigh/max — fail fast there with a legible error.
      if (m.length > 0 && isSonnet55(m)) {
        if (effort !== undefined && BETWEEN_TOOLS_FORBIDDEN_EFFORTS.has(effort)) {
          throw new Error(
            `[afk] ${m} cannot run with thinking off at effort '${effort}' ` +
              `(its between_tools setting allows low/medium/high only). ` +
              `Lower the effort (e.g. --effort high) or remove --thinking disabled.`,
          );
        }
        // Cast: SDK 0.74 ThinkingConfigParam predates `between_tools`; the
        // server accepts it with no beta header.
        return { type: 'between_tools' } as unknown as ThinkingConfigParam;
      }
      // Claude Opus 5 and Claude Haiku 5.5: reject {type:'disabled'} at
      // xhigh/max effort only. The lookahead excludes Opus 5.5/5.6, which are
      // handled above (always-adaptive, disabled rejected at every effort).
      if (
        m.length > 0 &&
        (/(claude-)?opus-5(?![-.][56])/.test(m) || isHaiku55(m)) &&
        effort !== undefined &&
        OPUS5_DISABLED_FORBIDDEN_EFFORTS.has(effort)
      ) {
        throw new Error(
          `[afk] ${m} rejects thinking: {type: 'disabled'} at effort '${effort}'. ` +
            `Lower the effort (e.g. --effort high) or remove --thinking disabled.`,
        );
      }
      return { type: 'disabled' };
    }

    case 'enabled': {
      if (typeof model === 'string' && requiresAdaptiveThinking(model)) {
        // These models reject {type:'enabled'}; silently promote to adaptive.
        return { type: 'adaptive', display: 'summarized' } as ThinkingConfigParam;
      }
      // Contract: the Messages API requires `1024 <= budget_tokens < max_tokens`
      // for enabled thinking. That interval is empty once `max_tokens <= 1024`
      // (the 1024 floor can no longer satisfy the strict `< max_tokens` upper
      // bound), so no valid budget exists — unlike the over-ceiling case there
      // is nothing to clamp *to*. Fail fast with a legible error naming both
      // escape hatches instead of emitting `budget_tokens == max_tokens` and
      // taking an opaque HTTP 400 on every turn (#951). Reachable by default,
      // not opt-in: `--thinking` defaults to `enabled:max` on both `afk chat`
      // and `afk interactive`, so the real trigger is an explicit output cap
      // <= 1024 — `--max-output-tokens` or a stale `AFK_MAX_OUTPUT_TOKENS` —
      // on a non-adaptive model (haiku, fable-5, raw sonnet-4-6); opus-5 and
      // sonnet-5 still route to adaptive above regardless of the cap.
      if (maxTokens <= 1024) {
        throw new Error(
          `[afk] Extended thinking requires max_tokens > 1024 (the API constraint is ` +
            `1024 <= budget_tokens < max_tokens), but the resolved output cap is ${maxTokens}. ` +
            `Raise --max-output-tokens / AFK_MAX_OUTPUT_TOKENS above 1024, or disable thinking ` +
            `with --thinking disabled.`,
        );
      }
      // Thinking tokens share the `max_tokens` budget, so reserve a slice for
      // the visible reply and cap the thinking budget to fit. The cap applies
      // to caller-supplied budgets too — an oversized explicit budget is
      // clamped (with a one-time warning) rather than honoured blindly.
      // `budget_tokens` must satisfy 1024 <= budget < max_tokens; the guard
      // above guarantees `max_tokens > 1024`, so the 1024 floor here always
      // clears the strict upper bound.
      const reserve = Math.floor(maxTokens * THINKING_OUTPUT_RESERVE_FRACTION);
      const maxBudget = Math.max(1024, maxTokens - 1 - reserve);
      const explicit =
        tc.budgetTokens !== undefined && Number.isFinite(tc.budgetTokens)
          ? Math.floor(tc.budgetTokens)
          : undefined;
      const budget = Math.min(Math.max(explicit ?? maxBudget, 1024), maxBudget);
      if (explicit !== undefined && explicit > maxBudget) {
        const key = `think:${model ?? 'default'}:${explicit}:${maxTokens}`;
        if (!warnedTokenClamps.has(key)) {
          warnedTokenClamps.add(key);
          console.warn(
            `[afk] thinking budgetTokens ${explicit} leaves too little of max_tokens ${maxTokens} for the reply; clamping to ${maxBudget}.`,
          );
        }
      }
      return {
        type: 'enabled',
        budget_tokens: budget,
        display: 'summarized',
      } as ThinkingConfigParam;
    }
  }
}

/**
 * Resolve the effective effort level for a request.
 *
 * Rules:
 *  1. An explicit `config.effort` always wins — callers can always override
 *     (including on Haiku, which will then fail loudly rather than silently
 *     ignore).
 *  2. For `opus-4-6`, `opus-4-7`, `opus-4-8`, `opus-5`, `sonnet-4-6`,
 *     `sonnet-4-7`, and `sonnet-5` (current and recent non-Haiku Claude
 *     models), default to
 *     `'max'` when no effort is supplied. Empirically (scripts/probe-effort-
 *     thinking.mjs on opus-4-7) `max` produces ~10× the thinking-token depth
 *     vs the server default; the same lever applies on sonnet-4-6/opus-4-6.
 *     On opus-4-8 the server default flipped to `high`, so retaining `max`
 *     here preserves the high-thinking-depth experience users had on 4.7.
 *     Sonnet 5's server default is also `high`; `max` keeps parity with the
 *     prior Sonnet tier (4.6).
 *  3. Older 4-x variants (4-1, 4-5) and Haiku 4.5 and earlier reject
 *     `output_config.effort` with HTTP 400 — auto-default is skipped so
 *     non-effort requests on those models stay byte-equal to before. Haiku
 *     5.5 accepts effort but is also left unset: its server default
 *     (`medium`) suits the cheap, latency-sensitive work the alias is used for.
 *  4. 3.x / legacy / unknown ids: omit. Matches Claude Code's
 *     `modelSupportsEffort()` allowlist behavior.
 *
 * `'xhigh'` is accepted by the API but empirically sits between `'high'`
 * and `'max'` on opus-4-7, so it is NOT the auto-default. (Anthropic's
 * 4.8 docs recommend `xhigh` for coding/agentic work; consider re-tuning
 * after baselining cost/latency on 4.8.)
 *
 * The returned value is forwarded as `output_config.effort` in the wire
 * request.  When `undefined`, no `output_config` field is sent.
 */
export function resolveEffort(
  callerEffort: EffortLevel | undefined,
  model: string,
): EffortLevel | undefined {
  if (callerEffort !== undefined) return callerEffort;
  const m = model.toLowerCase();
  // Fable 5.1/5.2 default effort is `high`; send it explicitly so every Fable
  // request uses the supported adaptive-thinking effort path without `max`.
  if (isFable51(m) || isFable52(m)) return 'high';
  // Opus 5.5 (released 2026-09-22): server default is `medium` (the only
  // model where the default is not `high`). We raise to `high` for agentic
  // coding depth without the excessive thinking-token accumulation that `max`
  // causes on this model. Must be checked BEFORE the general opus/sonnet-5
  // regex below, which would otherwise match `opus-5` as a substring of
  // `opus-5-5` and return `max`. Opus 5.6 (released 2026-12-21) has the same
  // `medium` server default and Anthropic's migration guide says to set `high`
  // to keep the 5.5 level, so it shares this pin.
  if (/(claude-)?opus-5-[56]/.test(m)) return 'high';
  // Sonnet 5.5 (released 2026-09-28): server default is `high`, and levels are
  // recalibrated vs Sonnet 5 (Anthropic recommends medium→high for agentic
  // coding). Pin `high` rather than letting the substring regex below return
  // `max` — `max` also makes `--thinking disabled` (between_tools) a 400.
  if (/(claude-)?sonnet-5-5/.test(m)) return 'high';
  // Allowlist: `4-6`/`4-7`/`4-8` opus & sonnet variants plus Sonnet 5 and
  // Opus 5 accept `output_config.effort` (4.x variants probed via
  // scripts/probe-effort-{all-models,older}.mjs against the OAuth identity;
  // Sonnet 5 / Opus 5 documented to accept `effort` with a `high` server
  // default — we keep `max` for high thinking depth). Earlier minor versions —
  // 4-1, 4-5 sonnet, 4-5 opus, and Haiku 4.5 and earlier — return HTTP 400
  // "This model does not support the effort parameter." Caller-supplied
  // effort still flows through unchanged so explicit overrides fail loudly
  // rather than silently ignoring, but auto-default is gated tightly.
  if (/(claude-)?(opus|sonnet)-(4-[678]|5)/.test(m)) return 'max';
  return undefined;
}
