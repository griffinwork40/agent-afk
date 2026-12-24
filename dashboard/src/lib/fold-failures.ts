/**
 * Presentation pass over transcript items for failed turns.
 *
 * Contract (one failure shows once): a provider failure is recorded as an
 * `error` record followed by a fatal `done` (stopReason `error`, see
 * src/agent/session/turn-stream-runner.fatal-done.ts). The `error` row is the
 * single failure row: it carries the class, hint and raw provider text. The
 * fatal `done` becomes a `turn-failed` notice, which is DROPPED when an `error`
 * row exists in the same turn (between two user items). A `turn-failed`
 * notice with no `error` row (budget ceiling, stall, or a ledger with no error
 * record) stays and renders as the failure row itself.
 *
 * Rate limits: a `rate-limit` notice is `pending` (waiting, will retry) until
 * something else is recorded after it in the same turn: `failed` when that is
 * the turn's failure, else `resolved` (the retry got through).
 *
 * Never mutates the input array or its items.
 */

import type { TranscriptItem } from '@/lib/ledger-adapter';

export type RateLimitState = 'pending' | 'resolved' | 'failed';

export interface FoldedFailures {
  items: TranscriptItem[];
  rateLimits: ReadonlyMap<string, RateLimitState>;
}

const isTurnFailed = (i: TranscriptItem): boolean => i.kind === 'notice' && i.noticeKind === 'turn-failed';
const isRateLimit = (i: TranscriptItem): boolean => i.kind === 'notice' && i.noticeKind === 'rate-limit';
// A `stopped` item ends the turn without a retry succeeding, so a rate-limit
// notice before it is failed, not resolved.
const isFailure = (i: TranscriptItem): boolean => i.kind === 'error' || i.kind === 'stopped' || isTurnFailed(i);

export function foldFailures(items: readonly TranscriptItem[]): FoldedFailures {
  const drop = new Set<string>();
  const rateLimits = new Map<string, RateLimitState>();
  // Walk newest → oldest so each item knows what follows it in its turn.
  let next: TranscriptItem | undefined; // nearest later non-rate-limit item in this turn
  let newestTurn = true; // only the newest turn can still be waiting
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'user') { next = undefined; newestTurn = false; continue; }
    if (isRateLimit(item)) {
      const state: RateLimitState = next === undefined ? (newestTurn ? 'pending' : 'resolved') : isFailure(next) ? 'failed' : 'resolved';
      rateLimits.set(item.id, state);
      continue;
    }
    next = item;
  }
  // A turn-failed notice is dropped when any error row exists in its turn.
  let turnStart = 0;
  for (let i = 0; i <= items.length; i++) {
    const item = items[i];
    if (item !== undefined && item.kind !== 'user') continue;
    const turn = items.slice(turnStart, i);
    if (turn.some((t) => t.kind === 'error')) for (const t of turn) if (isTurnFailed(t)) drop.add(t.id);
    turnStart = i + 1;
  }
  return { items: drop.size === 0 ? (items as TranscriptItem[]) : items.filter((i) => !drop.has(i.id)), rateLimits };
}
