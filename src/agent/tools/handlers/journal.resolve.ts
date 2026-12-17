/**
 * Session resolution for read_journal.
 *
 * Journals are keyed by the SDK session id (`sessions/<sdkId>/journal.jsonl`),
 * but agents commonly hold one of two other handles: the witness trace label
 * that read_witness / search_witness return as `sessionId`, or a short hex
 * prefix of the SDK id. Resolution order:
 *   1. "latest" / absent  → newest journal by mtime
 *   2. exact SDK id that has a journal
 *   3. session name / sidecar id (resolveSessionByName)
 *   4. witness trace label → newest `session_id_assigned` id with a journal
 *   5. unique hex prefix (≥ MIN_PREFIX_HEX hex chars) of a session with a journal
 *
 * @module agent/tools/handlers/journal.resolve
 */

import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { journalExistsAsync } from '../../journal/reader.async.js';
import { resolveSessionByName } from '../../trace/session-name-resolver.js';
import { traceAssignedSessionIds } from '../../trace/assigned-session-ids.js';
import { getSessionsDir, getTraceDir, isSafeLedgerSessionId } from '../../../paths.js';
import { isErrnoCode } from '../../../utils/errors.js';
import { readTraceSafe } from './witness.query.io.js';

/** Minimum leading hex characters for prefix matching (8-hex short ids are the common case). */
export const MIN_PREFIX_HEX = 6;

/** Hex-ish prefix: ≥6 hex chars, optionally continuing in UUID form. */
const HEX_PREFIX_RE = new RegExp(`^[0-9a-f]{${MIN_PREFIX_HEX},}(?:-[0-9a-f-]*)?$`, 'i');

/** Candidates named in an ambiguous-prefix error. */
const MAX_AMBIGUOUS_LISTED = 5;

export type SessionResolution = { sessionId: string } | { error: string };

async function hasJournalFile(sessionsDir: string, name: string): Promise<number | null> {
  try {
    const st = await stat(join(sessionsDir, name, 'journal.jsonl'));
    return st.isFile() ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

/** Session ids under state/sessions/ passing `keep`, or null when the dir is absent. */
async function listSessionDirs(keep: (name: string) => boolean): Promise<string[] | null> {
  try {
    const names = await readdir(getSessionsDir());
    return names.filter((n) => isSafeLedgerSessionId(n) && keep(n));
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return null;
    throw err;
  }
}

/**
 * Newest session (by journal mtime) under state/sessions/. Uses the sessions
 * dir (keyed by SDK id), not the witness root, so the id is journal-addressable.
 */
async function resolveLatestJournalSession(): Promise<string | null> {
  const names = await listSessionDirs(() => true);
  if (!names) return null;
  const sessionsDir = getSessionsDir();
  let bestId: string | null = null;
  let bestMtime = 0;
  for (const name of names) {
    const mtime = await hasJournalFile(sessionsDir, name);
    if (mtime !== null && mtime > bestMtime) {
      bestMtime = mtime;
      bestId = name;
    }
  }
  return bestId;
}

/**
 * Witness label → SDK id. Returns the newest assigned id with a journal, or
 * `assigned` (ids seen without journals) so the final error can name them.
 */
async function resolveWitnessLabel(raw: string): Promise<{ sessionId?: string; assigned: string[] }> {
  let tracePath: string;
  try {
    tracePath = join(getTraceDir(raw), 'trace.jsonl');
  } catch {
    return { assigned: [] }; // getTraceDir rejects unsafe ids
  }
  if (!existsSync(tracePath)) return { assigned: [] };
  const read = await readTraceSafe(tracePath);
  const assigned = await traceAssignedSessionIds(tracePath, read);
  for (const id of assigned) {
    if (await journalExistsAsync(id)) return { sessionId: id, assigned };
  }
  return { assigned };
}

/** Unique hex prefix → SDK id. Never first-match-wins. */
async function resolveHexPrefix(raw: string): Promise<SessionResolution | null> {
  if (!HEX_PREFIX_RE.test(raw)) return null;
  const lower = raw.toLowerCase();
  const names = await listSessionDirs((n) => n.toLowerCase().startsWith(lower) && n !== raw);
  if (!names || names.length === 0) return null;
  const sessionsDir = getSessionsDir();
  const withJournal: string[] = [];
  for (const name of names.sort()) {
    if ((await hasJournalFile(sessionsDir, name)) !== null) withJournal.push(name);
  }
  if (withJournal.length === 0) return null;
  if (withJournal.length === 1) return { sessionId: withJournal[0]! };
  const listed = withJournal.slice(0, MAX_AMBIGUOUS_LISTED).join(', ');
  const more = withJournal.length > MAX_AMBIGUOUS_LISTED ? ', …' : '';
  return {
    error:
      `Session prefix "${raw}" is ambiguous: it matches ${withJournal.length} sessions with journals ` +
      `(${listed}${more}). Pass a longer prefix or the full session id.`,
  };
}

function notFoundError(raw: string, witnessAssigned: readonly string[]): string {
  const tried = 'Tried it as a session id, session name, witness trace label, and session id prefix.';
  if (witnessAssigned.length > 0) {
    return (
      `No message journal found for session "${raw}". It is a witness trace label for session(s) ` +
      `${witnessAssigned.slice(0, MAX_AMBIGUOUS_LISTED).join(', ')}, but none of them has a journal ` +
      '(they may predate the journal or ran with journaling disabled).'
    );
  }
  if (isSafeLedgerSessionId(raw)) {
    return (
      `No message journal found for session "${raw}". ${tried} ` +
      'Check the id (read_witness/search_witness return sdkSessionId when known), or the session ' +
      'may predate the journal or ran with journaling disabled.'
    );
  }
  return `Invalid or unresolvable session identifier: "${raw}". ${tried}`;
}

/** Resolve a caller-supplied session handle to an SDK session id with a journal. */
export async function resolveJournalSessionId(raw: string | undefined): Promise<SessionResolution> {
  if (!raw || raw === 'latest') {
    const latest = await resolveLatestJournalSession();
    return latest ? { sessionId: latest } : { error: 'No sessions found.' };
  }

  if (isSafeLedgerSessionId(raw) && (await journalExistsAsync(raw))) {
    return { sessionId: raw };
  }

  try {
    const resolved = resolveSessionByName(raw);
    if (resolved && isSafeLedgerSessionId(resolved.sessionId) && (await journalExistsAsync(resolved.sessionId))) {
      return { sessionId: resolved.sessionId };
    }
  } catch { /* fs error during name scan — fall through */ }

  const label = await resolveWitnessLabel(raw);
  if (label.sessionId !== undefined) return { sessionId: label.sessionId };

  const prefix = await resolveHexPrefix(raw);
  if (prefix) return prefix;

  return { error: notFoundError(raw, label.assigned) };
}
