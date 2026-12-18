/**
 * Subagent-handle and caller-alias resolution for read_journal.
 *
 * A forked child's conversation is journaled under its ROOT session, at
 * `sessions/<rootSdkId>/subagents/<handle>.jsonl`. Nested children are told
 * their parent's handle (`Parent session id: <handle>` in the identity
 * preamble), so read_journal has to map a bare handle back to its root.
 *
 * The reserved words `current` / `self` / `parent` resolve from the caller's
 * tool context (the dispatcher's construction-bound identity), never from
 * session names and never from "latest".
 *
 * @module agent/tools/handlers/journal.resolve.subagent
 */

import { readdir, stat } from 'node:fs/promises';
import { journalExistsAsync } from '../../journal/reader.async.js';
import { getSessionsDir, getSubagentJournalPath, isSafeLedgerSessionId } from '../../../paths.js';
import { isErrnoCode } from '../../../utils/errors.js';

/** Successful resolution: a root SDK id, plus the child handle for a subagent journal. */
export type SessionResolution = { sessionId: string; subagentId?: string } | { error: string };

/** Identity the dispatcher hands the tool (see ToolHandlerContext). */
export interface CallerIdentity {
  sessionId?: string;
  rootSessionId?: string;
  subagentId?: string;
  parentSessionId?: string;
}

/** Fork handles are `<prefix>-<Date.now()>-<counter>` (subagent/fork-resolution.ts). */
const HANDLE_RE = /^[A-Za-z0-9_-]+-\d{13}-\d+$/;

/** Roots named in an ambiguous-handle error. */
const MAX_LISTED = 5;

/** Concurrent stats while scanning session dirs for a handle. */
const SCAN_BATCH = 64;

export const SELF_ALIASES: ReadonlySet<string> = new Set(['current', 'self']);
export const PARENT_ALIAS = 'parent';

export function isHandleShaped(raw: string): boolean {
  return HANDLE_RE.test(raw);
}

/** True when `sessions/<root>/subagents/<handle>.jsonl` is a regular file. */
export async function subagentJournalExists(root: string, handle: string): Promise<boolean> {
  if (!isSafeLedgerSessionId(root) || !isSafeLedgerSessionId(handle)) return false;
  try {
    return (await stat(getSubagentJournalPath(root, handle))).isFile();
  } catch {
    return false;
  }
}

/**
 * Find every root session holding `subagents/<handle>.jsonl`. Exactly one root
 * resolves; several roots is an error naming them (handles embed a ms
 * timestamp + counter, so a collision means a copied or restored state dir).
 */
export async function resolveSubagentHandle(handle: string): Promise<SessionResolution | null> {
  if (!isSafeLedgerSessionId(handle)) return null;
  let names: string[];
  try {
    names = (await readdir(getSessionsDir())).filter(isSafeLedgerSessionId).sort();
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return null;
    throw err;
  }
  const roots: string[] = [];
  for (let i = 0; i < names.length; i += SCAN_BATCH) {
    const batch = names.slice(i, i + SCAN_BATCH);
    const hits = await Promise.all(batch.map((root) => subagentJournalExists(root, handle)));
    batch.forEach((root, j) => { if (hits[j]) roots.push(root); });
  }
  if (roots.length === 0) return null;
  if (roots.length === 1) return { sessionId: roots[0]!, subagentId: handle };
  const listed = roots.slice(0, MAX_LISTED).join(', ');
  const more = roots.length > MAX_LISTED ? ', …' : '';
  return {
    error:
      `Subagent handle "${handle}" is ambiguous: ${roots.length} root sessions have a journal for it ` +
      `(${listed}${more}). Pass "<rootSessionId>/${handle}" to pick one.`,
  };
}

/** `<rootId>/<handle>`: an explicit child of a named root. Null when not that shape. */
export async function resolveRootSlashHandle(raw: string): Promise<SessionResolution | null> {
  const parts = raw.split('/');
  if (parts.length !== 2) return null;
  const [root, handle] = parts as [string, string];
  if (!isSafeLedgerSessionId(root) || !isSafeLedgerSessionId(handle)) return null;
  if (await subagentJournalExists(root, handle)) return { sessionId: root, subagentId: handle };
  return { error: `No subagent journal "${handle}" found under session "${root}".` };
}

/** The caller's root SDK id: forks resume the root id, so either field may carry it. */
function callerRoot(caller: CallerIdentity): string | undefined {
  return caller.rootSessionId ?? caller.sessionId;
}

/** Resolve a child handle, preferring the caller's own root before a global scan. */
async function resolveHandleNear(handle: string, root: string | undefined): Promise<SessionResolution | null> {
  if (root !== undefined && (await subagentJournalExists(root, handle))) {
    return { sessionId: root, subagentId: handle };
  }
  return resolveSubagentHandle(handle);
}

const NO_IDENTITY =
  'this tool call carries no caller session identity. Pass an explicit session id, ' +
  'subagent handle, or session name instead.';

/** `current` / `self`: the caller's own journal (its subagent journal inside a fork). */
export async function resolveSelfAlias(alias: string, caller: CallerIdentity | undefined): Promise<SessionResolution> {
  const root = caller ? callerRoot(caller) : undefined;
  if (caller?.subagentId !== undefined) {
    const hit = await resolveHandleNear(caller.subagentId, root);
    if (hit) return hit;
    return {
      error:
        `"${alias}" is subagent "${caller.subagentId}" (root ${root ?? 'unknown'}), but no journal for it ` +
        'was found (journaling may be disabled or nothing has been flushed yet).',
    };
  }
  if (root === undefined) return { error: `Cannot resolve "${alias}": ${NO_IDENTITY}` };
  if (await journalExistsAsync(root)) return { sessionId: root };
  return {
    error:
      `"${alias}" is session "${root}", but it has no message journal yet ` +
      '(journaling may be disabled or nothing has been flushed yet).',
  };
}

/** `parent`: the session that dispatched the caller (root journal or a sibling-level child). */
export async function resolveParentAlias(caller: CallerIdentity | undefined): Promise<SessionResolution> {
  if (!caller || (caller.sessionId === undefined && caller.rootSessionId === undefined && caller.subagentId === undefined)) {
    return { error: `Cannot resolve "parent": ${NO_IDENTITY}` };
  }
  const parent = caller.parentSessionId;
  if (parent === undefined) {
    return {
      error: caller.subagentId === undefined
        ? '"parent" has no meaning here: this is a top-level session.'
        : `Cannot resolve "parent": subagent "${caller.subagentId}" has no recorded parent session id.`,
    };
  }
  // Depth-1 forks: parent is the root SDK id. Deeper forks: parent is the
  // dispatching child's handle, journaled under the same root.
  if (isSafeLedgerSessionId(parent) && (await journalExistsAsync(parent))) return { sessionId: parent };
  const hit = await resolveHandleNear(parent, callerRoot(caller));
  if (hit) return hit;
  return { error: `"parent" is session "${parent}", but no message journal was found for it.` };
}
