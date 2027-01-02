/**
 * Keeps the recorded context usage honest around a compaction pass. Shared by
 * both providers, whose overflow guard (#962) trusts that record before every
 * turn.
 *
 * @module agent/providers/shared/compaction.usage
 */
import type { ProviderCompactResult, ProviderUsage } from '../../provider.js';
import { contextWindowTokensUsed, safeAutoCompactThresholdFor, type AutoCompactBudget } from './auto-compact.js';
import { DEFAULT_COMPACT_SHRINK_THRESHOLD, readShrinkFraction } from './compaction.js';

/** UTF-8 bytes per token. Dense code runs lower, so this under-reports what clearing freed. */
const BYTES_PER_TOKEN = 4;

/**
 * The usage record to keep after `result`. The old figure describes history
 * that may no longer exist, and the overflow guard would refuse every later
 * message over it.
 *
 *   - Summarized: `null` (unknown). The next response measures it again.
 *   - Only old tool results cleared: the old figure less what was cleared. Not
 *     `null`, because a small clearing can leave a window that is still too full.
 *   - Nothing changed: the same record.
 */
export function usageAfterCompaction(
  usage: ProviderUsage | null,
  result: ProviderCompactResult,
): ProviderUsage | null {
  if (result.compacted) return null;
  const bytes = result.microcompaction?.bytesReclaimed ?? 0;
  if (usage === null || bytes <= 0) return usage;
  const contextWindowTokens = Math.max(0, contextWindowTokensUsed(usage) - Math.floor(bytes / BYTES_PER_TOKEN));
  return { ...usage, contextWindowTokens };
}

/**
 * Fullness at which the keep-window may shrink. An explicit
 * `AFK_COMPACT_SHRINK_FRACTION` wins. Otherwise the 0.7 default, lowered to the
 * point where the overflow guard starts refusing messages: Haiku's 64k output
 * ceiling puts that at 68% of its window, so a flat 0.7 would leave a band where
 * nothing can be sent or summarized.
 */
export function shrinkFractionFor(model: string, budget?: AutoCompactBudget): number {
  return readShrinkFraction(Math.min(DEFAULT_COMPACT_SHRINK_THRESHOLD, safeAutoCompactThresholdFor(model, budget)));
}
