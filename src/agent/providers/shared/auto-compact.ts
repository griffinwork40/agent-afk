/**
 * Auto-compaction threshold logic — provider-neutral.
 *
 * Intentionally pure — no I/O, no logging, no side effects. The caller
 * (each provider's turn loop) reads the result and decides whether to fire
 * `compact()`.
 *
 * Previously located at `anthropic-direct/query/auto-compact.ts`. Moved here
 * because both the anthropic-direct and openai-compatible providers consume
 * these helpers. The original file now re-exports from this location so
 * existing test imports continue to resolve without change.
 *
 * Context-usage display projection (`computeUsedTokens`, `contextWindowTokensUsed`,
 * `buildContextUsageFields`, and the associated types) was split into
 * `shared/context-usage-fields.ts` (#1863) — that concern is independent of
 * the threshold math and was growing the file past the 350-code-line ceiling.
 *
 * @module agent/providers/shared/auto-compact
 */

import type { AgentConfig } from '../../types/config-types.js';
import { autoCompactLimitFor, contextLimitFor, maxOutputTokensFor } from '../../model-limits.js';

// Re-export the display-projection symbols so existing importers that reach
// into this module do not break (#1863 — additive, not a breaking rename).
export {
  computeUsedTokens,
  contextWindowTokensUsed,
  buildContextUsageFields,
} from './context-usage-fields.js';
export type { ContextUsageApiBreakdown, ContextUsageFields } from './context-usage-fields.js';

/**
 * Return true when automatic compaction should be triggered.
 *
 * @param usedTokens  - Total tokens consumed in the last turn
 *   (`inputTokens + outputTokens` — see `computeUsedTokens`).
 *   A value <= 0 means usage is unknown — returns false in that case.
 * @param contextLimit - Model's full context window in tokens.
 *   A value <= 0 means the limit is unknown — returns false.
 * @param threshold - Fraction (0–1 exclusive) of the room above `baseTokens`
 *   at which to trigger. Values outside (0, 1) are treated as disabled and
 *   return false.
 * @param baseTokens - Fixed session footprint compaction cannot remove; see
 *   {@link autoCompactTriggerTokens}. Defaults to 0 (fraction of the limit).
 * @param maxFraction - Upper bound on the trigger as a fraction of the limit.
 */
export function shouldAutoCompact(
  usedTokens: number,
  contextLimit: number,
  threshold: number,
  baseTokens = 0,
  maxFraction = 1,
): boolean {
  if (contextLimit <= 0) return false;
  if (usedTokens <= 0) return false;
  if (threshold <= 0 || threshold >= 1) return false;
  return usedTokens >= autoCompactTriggerTokens(contextLimit, threshold, baseTokens, maxFraction);
}

/**
 * Token count at which auto-compaction fires.
 *
 * The threshold is a fraction of the room left AFTER the session's fixed
 * footprint (`baseTokens`: system prompt + tool schemas + injected context),
 * not of the whole budget: `base + (limit - base) * threshold`. Compaction
 * cannot shrink that footprint, so measuring against the whole budget fires
 * every turn once the footprint alone exceeds `limit * threshold` (a fresh
 * REPL already sends ~129k tokens against a 200k budget, #5890).
 *
 * Capped at `limit * maxFraction` (callers pass the model's safe
 * output-headroom fraction) so a large baseline never pushes the trigger past
 * the overflow guard. With `baseTokens = 0` this is plain `limit * threshold`.
 */
export function autoCompactTriggerTokens(
  contextLimit: number,
  threshold: number,
  baseTokens = 0,
  maxFraction = 1,
): number {
  const base = Math.min(Math.max(baseTokens, 0), contextLimit);
  const trigger = base + (contextLimit - base) * threshold;
  return Math.min(trigger, contextLimit * Math.max(maxFraction, threshold));
}

/**
 * Per-session auto-compaction state, keyed by the owning session object:
 * - `base`: the SMALLEST context-window footprint observed so far. The first
 *   turn's footprint is mostly system prompt + tools; a later compaction can
 *   only lower it toward the true fixed cost.
 * - `floor` / `pendingFloor`: the post-compaction cooldown (#5890 review). See
 *   {@link autoCompactCooldownActive}.
 */
interface AutoCompactOwnerState {
  base?: number;
  floor?: number;
  pendingFloor: boolean;
}
const ownerStates = new WeakMap<object, AutoCompactOwnerState>();
function ownerState(owner: object): AutoCompactOwnerState {
  let st = ownerStates.get(owner);
  if (!st) {
    st = { pendingFloor: false };
    ownerStates.set(owner, st);
  }
  return st;
}

/** Record a footprint observation and return the updated fixed-footprint baseline. */
export function observeAutoCompactBaseline(owner: object, usedTokens: number): number {
  const st = ownerState(owner);
  if (usedTokens <= 0) return st.base ?? 0;
  st.base = st.base === undefined ? usedTokens : Math.min(st.base, usedTokens);
  return st.base;
}

/**
 * Minimum growth, as a fraction of the room above the baseline
 * (`limit - base`), that usage must gain over the post-compaction floor before
 * auto-compaction may fire again.
 */
export const AUTO_COMPACT_MIN_GAIN_FRACTION = 0.1;

/**
 * Record that an auto-compaction attempt ran. A successful compaction arms the
 * cooldown: the NEXT observed footprint (the first turn after the history was
 * rewritten) becomes the floor. A no-op attempt (history too short,
 * summarisation failure) records the current footprint as the floor directly,
 * so a compaction that cannot shrink anything is not retried every turn.
 */
export function noteAutoCompactAttempt(owner: object, compacted: boolean, usedTokens: number): void {
  const st = ownerState(owner);
  if (compacted) {
    st.pendingFloor = true;
    st.floor = undefined;
  } else {
    st.pendingFloor = false;
    st.floor = usedTokens > 0 ? usedTokens : st.floor;
  }
}

/**
 * Contract: return true when auto-compaction must be skipped this turn
 * because usage has not grown enough since the last compaction (#5890 review).
 *
 * Without this, a session whose post-compaction footprint still sits above
 * the trigger — MCP tool schemas added after turn 1, growing injected
 * context, or kept turns holding large tool results — re-compacts on every
 * turn. Call it on EVERY turn boundary with known usage, before
 * {@link shouldAutoCompact}: the first call after a successful compaction
 * records the floor and skips. Afterwards compaction may fire again only once
 * usage reaches `floor + AUTO_COMPACT_MIN_GAIN_FRACTION × (limit - base)`.
 *
 * Safety valve: the cooldown never blocks once usage reaches the overflow
 * guard (`limit × maxFraction`), so it cannot push a session into a
 * context-window overflow.
 */
export function autoCompactCooldownActive(
  owner: object,
  usedTokens: number,
  contextLimit: number,
  baseTokens = 0,
  maxFraction = 1,
): boolean {
  if (usedTokens <= 0 || contextLimit <= 0) return false;
  const st = ownerState(owner);
  if (st.pendingFloor) {
    st.pendingFloor = false;
    st.floor = usedTokens;
    return usedTokens < contextLimit * maxFraction;
  }
  if (st.floor === undefined) return false;
  if (usedTokens >= contextLimit * maxFraction) return false;
  const room = Math.max(contextLimit - Math.min(Math.max(baseTokens, 0), contextLimit), 0);
  return usedTokens < st.floor + room * AUTO_COMPACT_MIN_GAIN_FRACTION;
}

/**
 * Context-window fullness as a raw fraction of a limit.
 *
 * Unlike {@link shouldAutoCompact} (a boolean gate against a configured
 * threshold), this returns the magnitude for callers that need to reason about
 * how full the window is — e.g. the compaction handlers deciding whether to
 * shrink the keep-window on a short-but-full session (see
 * `shared/compaction.ts:findCompactionBoundaryAdaptive`). Returns `0` when
 * either input is non-positive (unknown usage / limit) so an unknown state
 * never looks "full" and never triggers the shrink fallback.
 */
export function contextFullnessFraction(usedTokens: number, contextLimit: number): number {
  if (contextLimit <= 0 || usedTokens <= 0) return 0;
  return usedTokens / contextLimit;
}

/** Default auto-compaction threshold (fraction of the context window). */
export const DEFAULT_AUTO_COMPACT_THRESHOLD = 0.9;

/**
 * Maximum SAFE auto-compaction threshold for a model, computed from its
 * documented output ceiling (#962).
 *
 * When auto-compaction fires at `threshold × window`, the NEXT turn needs at
 * least `max_tokens` headroom: `threshold × window + max_tokens ≤ window`,
 * i.e. `threshold ≤ (window - max_tokens) / window`. The slack fraction
 * (`SAFE_THRESHOLD_SLACK`) shaves a small buffer so the guard fires slightly
 * before the exact math boundary, avoiding a race between compaction and the
 * next user turn.
 *
 * For models whose `MODEL_AUTOCOMPACT_BUDGET` shrinks the compaction limit below
 * the real context window (base `sonnet`, base `opus`), auto-compaction already
 * fires well below the overflow boundary — no cap is needed, so this returns
 * the default 0.90 unchanged. The cap only tightens for narrow-headroom models
 * whose compaction limit equals their full context window:
 *
 * | Model              | window  | ceiling | cap    |
 * |--------------------|---------|---------|--------|
 * | haiku              | 200k    | 64k     | ≈0.64  |
 * | openai compat fb.  | 262k    | 64k     | ≈0.70  |
 * | sonnet_1m / opus_1m| 1M      | 128k    | ≈0.83  |
 * | base sonnet/opus   | (200k budget) | 128k | 0.90 (no cap) |
 *
 * Callers that set a user-configured threshold receive the MIN of their
 * threshold and this safe cap — they can still lower the threshold further,
 * but never raise it above the safe boundary.
 */
const SAFE_THRESHOLD_SLACK = 0.04;

/** Live request settings; omitted fields retain the model-only defaults. */
export interface AutoCompactBudget {
  subscriptionPath?: boolean;
  /** Effective output reservation after provider-specific clamping. */
  maxOutputTokens?: number;
}

/**
 * Returns the maximum safe auto-compaction threshold for a model — the
 * largest fraction of the context window at which compaction can fire and
 * still leave enough room for a full output turn.
 *
 * Use as a cap on any threshold before passing it to `shouldAutoCompact`.
 *
 * **Default `budget` semantics**: omitting `budget` (or passing `{}`) is
 * equivalent to API-key semantics — `subscriptionPath: false`,
 * `maxOutputTokens` resolved from the model catalog. This is correct for
 * the anthropic-direct provider today, but callers for other providers
 * (e.g. openai-compatible with `chatgpt-oauth`) MUST supply the live budget
 * to get the correct subscription-path context window and output ceiling
 * (#5799 item 4).
 */
export function safeAutoCompactThresholdFor(model: string, budget: AutoCompactBudget = {}): number {
  const contextWindow = contextLimitFor(model, budget.subscriptionPath);
  const compactionLimit = autoCompactLimitFor(model, budget.subscriptionPath);
  const ceiling = budget.maxOutputTokens ?? maxOutputTokensFor(model);
  if (contextWindow <= 0 || ceiling <= 0) return DEFAULT_AUTO_COMPACT_THRESHOLD;

  // When `MODEL_AUTOCOMPACT_BUDGET` shrinks the compaction limit below the
  // real context window (base `sonnet`, `opus`), auto-compaction fires at a
  // fraction of the budget — which is already far below the overflow point.
  // No cap is needed: the budget guarantee is stricter than the overflow guard.
  // Apply the cap only when compactionLimit equals the full context window.
  if (compactionLimit < contextWindow) return DEFAULT_AUTO_COMPACT_THRESHOLD;

  // The safe cap is the fraction of the context window below which the
  // next full output turn still fits: `threshold × window + ceiling ≤ window`.
  // `SAFE_THRESHOLD_SLACK` adds a small buffer so compaction fires slightly
  // before the exact math boundary.
  const safeCap = (contextWindow - ceiling) / contextWindow - SAFE_THRESHOLD_SLACK;
  // Never return a nonsensical value — fall back to default if the geometry
  // is impossible (e.g. ceiling >= contextWindow).
  return safeCap > 0 ? safeCap : DEFAULT_AUTO_COMPACT_THRESHOLD;
}

/**
 * Fail-fast guard for context-window overflow (#962).
 *
 * When `knownInputTokens + maxOutputTokens > contextLimit`, the provider WILL
 * reject the request with HTTP 400 ("input length and max_tokens exceed context
 * limit"). We detect this condition before sending — using the stale-by-one-round
 * `lastUsage.contextWindowTokens` as a lower bound on the current input — and
 * throw a legible error naming the numbers and the two escape hatches.
 *
 * **Conservative by design.** The guard fires only when overflow is
 * MATHEMATICALLY CERTAIN (stale lower-bound already exceeds the hard limit),
 * never on estimates. A request whose actual input is slightly larger than the
 * stale count still goes to the wire; the provider error in that case is
 * unchanged from pre-fix behaviour and is already reasonably legible.  Trading
 * a loud 400 for a silent `max_tokens` shrink (#952) is NOT acceptable — we
 * fail loudly or not at all.
 *
 * **Not called when `knownInputTokens <= 0`** (first turn or stale usage
 * unavailable) — the guard skips those cases to avoid false positives on sessions
 * that have never completed a round.
 *
 * @throws {Error} with a structured message naming the numbers and escape hatches
 *   when overflow is guaranteed.
 */
export function guardContextOverflow(
  knownInputTokens: number,
  maxOutputTokens: number,
  contextLimit: number,
  model: string,
): void {
  if (knownInputTokens <= 0 || contextLimit <= 0 || maxOutputTokens <= 0) return;
  const projected = knownInputTokens + maxOutputTokens;
  if (projected <= contextLimit) return;
  throw new Error(
    `[afk] Context-window overflow: the conversation already used ~${knownInputTokens.toLocaleString()} ` +
      `tokens (last-turn API count) and the configured output ceiling is ${maxOutputTokens.toLocaleString()} ` +
      `tokens — together they exceed the ${model} context window of ${contextLimit.toLocaleString()} tokens ` +
      `by ${(projected - contextLimit).toLocaleString()} tokens. ` +
      `The provider would reject this request with HTTP 400. ` +
      `To continue: run /compact to summarise the conversation history, or start a new session.`,
  );
}

/**
 * Resolve `AgentConfig.autoCompact` to a numeric threshold fraction, or
 * `undefined` when auto-compaction is disabled. Provider-neutral: both the
 * anthropic-direct and openai-compatible providers resolve their threshold
 * through this single source of truth.
 *
 * When `model` is supplied the resolved threshold is capped at
 * {@link safeAutoCompactThresholdFor} — the largest fraction of the window at
 * which compaction can fire and still leave enough room for a full output turn
 * (#962). This prevents the situation where compaction would fire AFTER the
 * overflow point (e.g. haiku: 0.9×200k = 180k, but overflow is at 136k).
 * The cap is applied silently; it does not disable compaction, just moves the
 * trigger earlier.
 *
 * - `false` or `undefined` → disabled (`undefined` returned).
 * - `true` → default threshold (0.90), capped at `safeAutoCompactThresholdFor(model)`.
 * - `{ threshold: n }` → custom fraction; clamped to (0, 1) exclusive and
 *   capped at `safeAutoCompactThresholdFor(model)`.
 *   Out-of-range values are silently treated as disabled.
 */
export function resolveAutoCompactThreshold(
  autoCompact: AgentConfig['autoCompact'],
  model?: string,
  budget?: AutoCompactBudget,
): number | undefined {
  if (autoCompact === undefined || autoCompact === false) return undefined;
  const safeCap = model !== undefined ? safeAutoCompactThresholdFor(model, budget) : 1;
  if (autoCompact === true) return Math.min(DEFAULT_AUTO_COMPACT_THRESHOLD, safeCap);
  const t = autoCompact.threshold;
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t >= 1) {
    return undefined;
  }
  return Math.min(t, safeCap);
}
