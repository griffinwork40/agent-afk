/**
 * Interrupted-turn detection helpers for the ledger adapter.
 *
 * Extracted from ledger-adapter.ts to keep that module within the 350-line
 * ceiling. The contract and the test file (ledger-adapter.interrupted.test.ts)
 * are co-located with the implementation here.
 *
 * @module web-server/shared/ledger-adapter.interrupted
 */

import { nextId } from './ledger-adapter.counter.js';
import type { LedgerRecordLike, TranscriptItem } from './ledger-adapter.js';

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/**
 * Contract: a turn whose `user` record is followed by `closed` or `reopened`
 * with no `done`/`error` between them was cut off when its process stopped.
 * Callers track whether a turn is open and ask for this notice on those two
 * kinds. A process killed outright writes no `closed`, so such a turn stays
 * open (still "running") until the session is resumed.
 */
export function interruptedTurnItem(record: LedgerRecordLike, turnOpen: boolean): TranscriptItem | undefined {
  if (!turnOpen || (record.kind !== 'closed' && record.kind !== 'reopened')) return undefined;
  // Pick a reason-specific message rather than always saying "the server stopped":
  // a session closed by SIGINT (reason='abort') is different from a normal shutdown.
  const reason = str(record['reason']);
  const text = reason === 'abort'
    ? 'Interrupted: the session was aborted before this turn finished'
    : reason && reason !== 'close'
      ? `Interrupted: the session stopped (${reason}) before this turn finished`
      : 'Interrupted: the server stopped before this turn finished';
  return { kind: 'stopped', id: nextId('n'), text };
}

/** Whether `record` opens (true), ends (false) or leaves (undefined) a turn. */
export function turnOpenAfter(record: LedgerRecordLike, open: boolean): boolean {
  if (record.kind === 'user') return true;
  if (record.kind === 'done' || record.kind === 'error' || record.kind === 'closed' || record.kind === 'reopened') return false;
  return open;
}
