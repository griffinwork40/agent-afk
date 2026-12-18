/**
 * Mark a stored session's display ledger as reopened by Resume.
 *
 * Contract: appends one `{ kind: 'reopened', model }` record to
 * `sessions/<id>/events.jsonl` when that ledger exists. A ledger whose LAST
 * record is `closed` ends every stream (tailLedger), so without this marker a
 * resumed session's stream would end before its first new turn is written.
 * Additive and safe for older readers: unknown kinds are skipped by the
 * dashboard adapter, the Telegram watcher and every ledger consumer.
 * Only called after the live-elsewhere guard, so this process is the sole writer;
 * the session's own writer appends after it with O_APPEND. Best-effort.
 */

import { appendFileSync, existsSync } from 'node:fs';
import { getSessionLedgerPath, isSafeLedgerSessionId } from '../paths.js';

export function markLedgerReopened(sessionId: string, model: string | undefined): boolean {
  if (!isSafeLedgerSessionId(sessionId)) return false;
  try {
    const path = getSessionLedgerPath(sessionId);
    if (!existsSync(path)) return false;
    const record = { v: 1, ts: Date.now(), kind: 'reopened', ...(model !== undefined ? { model } : {}) };
    appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
