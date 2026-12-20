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

import { closeSync, openSync, writeSync } from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import { getSessionLedgerPath, isSafeLedgerSessionId } from '../paths.js';

export function markLedgerReopened(sessionId: string, model: string | undefined): boolean {
  if (!isSafeLedgerSessionId(sessionId)) return false;
  let fd = -1;
  try {
    const path = getSessionLedgerPath(sessionId);
    // Open without O_CREAT: if the ledger was deleted between our check and
    // the append, we get ENOENT rather than silently creating a file that
    // holds only the reopened marker (which would confuse every consumer).
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND);
    const record = { v: 1, ts: Date.now(), kind: 'reopened', ...(model !== undefined ? { model } : {}) };
    writeSync(fd, `${JSON.stringify(record)}\n`);
    return true;
  } catch (err) {
    // ENOENT = ledger does not exist (or was deleted mid-call); treat as false.
    return false;
  } finally {
    if (fd >= 0) { try { closeSync(fd); } catch { /* ignore close errors */ } }
  }
}
