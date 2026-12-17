/**
 * Read the provider-issued session id(s) a witness trace was bound to.
 *
 * A witness trace directory is keyed by its trace label, which for a fresh
 * session is a random UUID, NOT the SDK session id that keys
 * `sessions/<id>/journal.jsonl` and the session sidecar. The bridge is the
 * `session_phase` / `session_id_assigned` event (see
 * `agent/session/session-id-trace.ts`). A trace can carry several of them when
 * the session id changes mid-trace (resume / fork adoption), so callers get
 * the ids newest first.
 *
 * In-process subagents write into their parent's trace, including their own
 * `session_id_assigned` events. Those children also appear as
 * `payload.subagentId` on lifecycle / tool_call events, so ids seen that way
 * are dropped; if that would leave nothing, the unfiltered list is returned.
 *
 * @module agent/trace/assigned-session-ids
 */

import { open } from 'node:fs/promises';
import { isSafeLedgerSessionId } from '../../paths.js';

const MARKER = 'session_id_assigned';

/** `"subagentId":"<id>"` anywhere in a trace line (lifecycle and tool_call payloads). */
const SUBAGENT_ID_RE = /"subagentId":"([^"\\]+)"/g;

/**
 * Bytes read from the START of a trace when the caller's content was a
 * byte-capped tail: the first assignment is emitted during session init, so it
 * sits near the head and would otherwise be lost on very large traces.
 */
export const ASSIGNED_ID_HEAD_BYTES = 262_144; // 256 KiB

/** Safe id from one NDJSON line, or undefined when it is not an assignment event. */
function assignedIdFromLine(line: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const ev = parsed as { kind?: unknown; payload?: unknown };
  if (ev.kind !== 'session_phase' || typeof ev.payload !== 'object' || ev.payload === null) return undefined;
  const p = ev.payload as { phase?: unknown; sessionId?: unknown };
  if (p.phase !== MARKER || typeof p.sessionId !== 'string') return undefined;
  return isSafeLedgerSessionId(p.sessionId) ? p.sessionId : undefined;
}

/**
 * Assigned session ids in trace (chronological) order. Unsafe ids are dropped.
 * Scans only lines containing the marker, so a large trace is not re-split.
 */
export function assignedSessionIdsFromContent(content: string): string[] {
  const ids: string[] = [];
  let from = 0;
  for (;;) {
    const idx = content.indexOf(MARKER, from);
    if (idx === -1) break;
    const start = content.lastIndexOf('\n', idx) + 1;
    let end = content.indexOf('\n', idx);
    if (end === -1) end = content.length;
    const id = assignedIdFromLine(content.slice(start, end));
    if (id !== undefined) ids.push(id);
    from = end + 1;
  }
  return ids;
}

/** Every id that appears as a `subagentId` in the content. */
export function subagentIdsFromContent(content: string): Set<string> {
  const ids = new Set<string>();
  for (const m of content.matchAll(SUBAGENT_ID_RE)) ids.add(m[1]!);
  return ids;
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
 * Assigned session ids for a trace, newest first, duplicates collapsed,
 * subagent ids excluded (see module doc).
 * Reuses the caller's already-read content; when that content was a truncated
 * tail, the file head is read too so the initial assignment is not missed.
 */
export async function traceAssignedSessionIds(
  tracePath: string,
  read: { content: string; truncated: boolean },
): Promise<string[]> {
  const head = read.truncated ? await readTraceHead(tracePath) : '';
  const ids = [...assignedSessionIdsFromContent(head), ...assignedSessionIdsFromContent(read.content)];
  const newestFirst = [...new Set(ids.reverse())];
  const subagents = subagentIdsFromContent(read.content);
  for (const id of subagentIdsFromContent(head)) subagents.add(id);
  const own = newestFirst.filter((id) => !subagents.has(id));
  return own.length > 0 ? own : newestFirst;
}
