/**
 * Classifies `notice` transcript items as attention-worthy or routine.
 *
 * Attention notices must be visible even when no tool call is adjacent.
 * Routine notices are suppressed by the spine grouper (existing behaviour).
 *
 * Contract: classification is purely text-based because the ledger-adapter
 * does not yet carry a structured `noticeKind` for these categories (#TBD).
 * When the adapter grows typed fields the prefix matches here become
 * the fallback, not the primary gate.
 */

import type { TranscriptItem } from '@/lib/ledger-adapter';

// Invariant: each prefix matches exactly the text written by ledger-adapter.ts.
// Keep in sync with doneRecordToItem (turn failed), case 'rate_limit', and
// case 'paused' in src/web-server/shared/ledger-adapter.ts.
const ATTENTION_PREFIXES: readonly string[] = [
  'turn failed',       // done record with stopReason error/budget_ceiling/stalled
  'Rate limited',      // rate_limit record
  'paused — usage limit', // paused record
];

/**
 * Returns true when a notice item represents a failure or blocking condition
 * that the user must be able to see even with no adjacent tool call.
 */
export function isAttentionNotice(item: TranscriptItem): boolean {
  if (item.kind !== 'notice') return false;
  // model-fallback already has its own display path (ejected by isExecutionItem).
  if (item.noticeKind === 'model-fallback') return false;
  return ATTENTION_PREFIXES.some((prefix) => item.text.startsWith(prefix));
}
