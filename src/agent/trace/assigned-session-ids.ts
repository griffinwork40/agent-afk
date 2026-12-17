/**
 * Read the provider-issued session id(s) a witness trace was bound to.
 *
 * A witness trace directory is keyed by its trace label, which for a fresh
 * session is a random UUID, NOT the SDK session id that keys
 * `sessions/<id>/journal.jsonl` and the session sidecar. The bridge is the
 * `session_phase` / `session_id_assigned` event (see
 * `agent/session/session-id-trace.ts`). A trace can carry several of them when
 * the session id changes mid-trace, so callers get the ids newest first.
 *
 * In-process subagents write into their parent's trace, including their own
 * `session_id_assigned` events; a fork whose parent had no session id (skill
 * forks, some nested forks) mints a fresh id there. Those must not be read as
 * the root's id. Per event:
 *   - `actor` present (current writers): keep it iff `actor === 'main'`.
 *     Fork events also carry `subagentId`, so an attributed event is never kept.
 *   - `actor` absent (legacy traces): keep the trace's FIRST assignment (the
 *     root binds its id during init, before any fork can run), and later ones
 *     that repeat a kept id or whose `priorSessionId` is a kept id. A child's
 *     state manager starts with no id, so its first assignment has no prior
 *     and is dropped.
 *
 * @module agent/trace/assigned-session-ids
 */

import { open } from 'node:fs/promises';
import { isSafeLedgerSessionId } from '../../paths.js';

const MARKER = 'session_id_assigned';

/**
 * Bytes read from the START of a trace when the caller's content was a
 * byte-capped tail: the first assignment is emitted during session init, so it
 * sits near the head and would otherwise be lost on very large traces.
 */
export const ASSIGNED_ID_HEAD_BYTES = 262_144; // 256 KiB

/** One `session_id_assigned` event as read from a trace line. */
export interface SessionIdAssignment {
  seq: number | undefined;
  sessionId: string;
  priorSessionId: string | undefined;
  subagentId: string | undefined;
  actor: string | undefined;
}

function optString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** Assignment from one NDJSON line, or undefined when it is not an assignment event. */
function assignmentFromLine(line: string): SessionIdAssignment | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const ev = parsed as { kind?: unknown; seq?: unknown; payload?: unknown };
  if (ev.kind !== 'session_phase' || typeof ev.payload !== 'object' || ev.payload === null) return undefined;
  const p = ev.payload as Record<string, unknown>;
  if (p['phase'] !== MARKER || typeof p['sessionId'] !== 'string') return undefined;
  return {
    seq: typeof ev.seq === 'number' ? ev.seq : undefined,
    sessionId: p['sessionId'],
    priorSessionId: optString(p['priorSessionId']),
    subagentId: optString(p['subagentId']),
    actor: optString(p['actor']),
  };
}

/**
 * Assignment events in trace (chronological) order, unfiltered. Scans only
 * lines containing the marker, so a large trace is not re-split.
 */
export function assignmentsFromContent(content: string): SessionIdAssignment[] {
  const out: SessionIdAssignment[] = [];
  let from = 0;
  for (;;) {
    const idx = content.indexOf(MARKER, from);
    if (idx === -1) break;
    const start = content.lastIndexOf('\n', idx) + 1;
    let end = content.indexOf('\n', idx);
    if (end === -1) end = content.length;
    const a = assignmentFromLine(content.slice(start, end));
    if (a !== undefined) out.push(a);
    from = end + 1;
  }
  return out;
}

/** Every assigned id in trace order, unsafe ids dropped (no root/child filtering). */
export function assignedSessionIdsFromContent(content: string): string[] {
  return assignmentsFromContent(content)
    .map((a) => a.sessionId)
    .filter((id) => isSafeLedgerSessionId(id));
}

/**
 * The root session's ids from chronological assignments (rules in the module
 * doc), newest first, duplicates collapsed, unsafe ids dropped last so an
 * unsafe first event still anchors the legacy chain.
 */
export function rootSessionIds(assignments: readonly SessionIdAssignment[]): string[] {
  const kept = new Set<string>();
  const order: string[] = [];
  let sawLegacy = false;
  for (const a of assignments) {
    let keep: boolean;
    if (a.actor !== undefined) {
      keep = a.actor === 'main' && a.subagentId === undefined;
    } else {
      keep = !sawLegacy || kept.has(a.sessionId) || (a.priorSessionId !== undefined && kept.has(a.priorSessionId));
      sawLegacy = true;
    }
    if (!keep) continue;
    kept.add(a.sessionId);
    order.push(a.sessionId);
  }
  return [...new Set(order.reverse())].filter((id) => isSafeLedgerSessionId(id));
}

/** Read up to `maxBytes` from the start of a file, trimmed to whole lines. */
export async function readTraceHead(tracePath: string, maxBytes = ASSIGNED_ID_HEAD_BYTES): Promise<string> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(tracePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    const text = buf.subarray(0, bytesRead).toString('utf-8');
    if (bytesRead < maxBytes) return text;
    const nl = text.lastIndexOf('\n');
    return nl === -1 ? '' : text.slice(0, nl);
  } catch {
    return '';
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/**
 * Head events followed by tail events, dropping tail events the head already
 * covered (seq at or below the head's last seq) when the two reads overlap.
 */
function mergeHeadAndTail(head: SessionIdAssignment[], tail: SessionIdAssignment[]): SessionIdAssignment[] {
  let lastHeadSeq = -1;
  for (const a of head) if (a.seq !== undefined && a.seq > lastHeadSeq) lastHeadSeq = a.seq;
  return [...head, ...tail.filter((a) => a.seq === undefined || a.seq > lastHeadSeq)];
}

/**
 * The root session's assigned ids for a trace, newest first (see module doc).
 * Reuses the caller's already-read content; when that content was a truncated
 * tail, the file head is read first so the initial assignment anchors the
 * chain.
 */
export async function traceAssignedSessionIds(
  tracePath: string,
  read: { content: string; truncated: boolean },
): Promise<string[]> {
  const tail = assignmentsFromContent(read.content);
  if (!read.truncated) return rootSessionIds(tail);
  const head = assignmentsFromContent(await readTraceHead(tracePath));
  return rootSessionIds(mergeHeadAndTail(head, tail));
}
