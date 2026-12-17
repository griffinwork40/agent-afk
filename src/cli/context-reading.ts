/**
 * The REPL's single "context used / context limit" reading, shared by the
 * per-turn footer, the status line and the health rail (#5798).
 *
 * @module cli/context-reading
 */

import type { SessionStats } from './slash/types.js';
import type { ContextSampler } from './context-sampler.js';
import { contextLimitFor } from './model-limits.js';

/** One reading. `ratio` is unclamped (>1 means over); undefined = unknown. */
export interface ContextReading {
  ratio: number | undefined;
  used: number | undefined;
  limit: number;
}

/** `getLimit`/`isSubscriptionWire` are optional so narrow test doubles still work. */
type SamplerView = Pick<ContextSampler, 'getDetail'>
  & Partial<Pick<ContextSampler, 'getLimit' | 'isSubscriptionWire'>>;

/**
 * Contract: the denominator. The provider's own `maxTokens` (auth-aware) when
 * the sampler has one recorded for the CURRENT model; a value sampled for a
 * different model (before `/model` took effect) is ignored. Otherwise the
 * static window for the model on the wire it is actually served over (the
 * sampler's injected auth signal), so a ChatGPT-OAuth session uses its
 * subscription window before any sample exists.
 */
export function contextLimitForRepl(stats: SessionStats, sampler?: SamplerView): number {
  const model = String(stats.model);
  const detail = sampler?.getDetail();
  const cached = sampler?.getLimit?.()
    ?? (detail && detail.limit > 0 ? { limit: detail.limit, model: detail.model } : undefined);
  if (cached && cached.limit > 0 && (cached.model === undefined || cached.model === model)) return cached.limit;
  return contextLimitFor(model, sampler?.isSubscriptionWire?.(model) ?? false);
}

/**
 * Contract: the numerator, ratio and limit every REPL surface displays.
 *
 * Used tokens: the sampler's provider reading when it was taken for the
 * current model at or after the latest recorded turn (a mid-turn tool-progress
 * sample is newer than any recorded turn); else this turn's live stats
 * footprint; else an unstamped provider reading (resumed history with no live
 * turn); else unknown once any turn has run, 0 on a fresh session. A zero
 * provider reading after turns ran is a placeholder, not a measurement, so it
 * stays unknown (#5768's 'ctx ?'). `used` is never clamped, so an overage is
 * `used - limit` rather than the clamped percentage's zero.
 */
export function readContext(stats: SessionStats, sampler?: SamplerView): ContextReading {
  const limit = contextLimitForRepl(stats, sampler);
  const ratioOf = (used: number): ContextReading => ({ ratio: limit > 0 ? used / limit : undefined, used, limit });
  const detail = sampler?.getDetail();
  const seq = stats.turnTokens.length;
  const sampled = detail !== undefined && (detail.model === undefined || detail.model === String(stats.model))
    ? sampledUsed(detail) : 0;
  if (sampled > 0 && detail?.turnSeq !== undefined && detail.turnSeq >= seq) return ratioOf(sampled);
  const last = stats.turnTokens[seq - 1];
  if (last) return ratioOf(last.footprint ?? last.input + last.output + last.cache);
  if (sampled > 0) return ratioOf(sampled);
  return { ratio: stats.totalTurns > 0 ? undefined : 0, used: undefined, limit };
}

/** Provider footprint; derived from the percentage only when no count was reported. */
function sampledUsed(detail: { used: number; limit: number; percentage: number }): number {
  if (detail.used > 0) return detail.used;
  return detail.percentage > 0 && detail.limit > 0 ? detail.percentage / 100 * detail.limit : 0;
}
