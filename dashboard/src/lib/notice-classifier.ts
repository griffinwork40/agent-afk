/**
 * Classifies `notice` transcript items as attention-worthy or routine.
 *
 * Attention notices must be visible even when no tool call is adjacent.
 * Routine notices are suppressed by the spine grouper (existing behaviour).
 *
 * Contract: classification is STRUCTURAL. The ledger adapter sets
 * `noticeKind` where it creates the notice (src/web-server/shared/
 * ledger-adapter.ts: `turn-failed` for a fatal `done`, `rate-limit` for a
 * `rate_limit` record, `paused` for a `paused` record, `sandbox-unavailable`
 * for a `sandbox_unavailable` record), so a change to the
 * notice wording cannot silently hide a failure.
 */

import type { TranscriptItem } from '@/lib/ledger-adapter';

const ATTENTION_KINDS: ReadonlySet<string> = new Set(['turn-failed', 'rate-limit', 'paused', 'sandbox-unavailable']);

/**
 * Returns true when a notice item represents a failure or blocking condition
 * that the user must be able to see even with no adjacent tool call.
 */
export function isAttentionNotice(item: TranscriptItem): boolean {
  return item.kind === 'notice' && item.noticeKind !== undefined && ATTENTION_KINDS.has(item.noticeKind);
}
