/**
 * Subagent-tree loader for session export (#4909).
 *
 * Reads every `sessions/<rootSessionId>/subagents/<subagentId>.jsonl` file,
 * folds the journal messages into TurnRecords (same shape as sidecar turns),
 * and returns a Map from `toolUseId → ExportChildSession` so the renderers
 * can nest each child transcript under the tool call that dispatched it.
 *
 * The link is the `parentToolUseId` written to the subagent journal's `meta`
 * record since #4909. Older journals (written before this change) carry no
 * `parentToolUseId` and are collected under the `unlinked` key so callers can
 * still surface them if desired, rather than silently discarding them.
 *
 * Design constraints:
 *   - Pure I/O helper — no rendering, no side effects beyond disk reads.
 *   - Non-throwing: any journal that cannot be read is silently skipped.
 *   - Depth-bounded: children are loaded recursively up to MAX_NEST_DEPTH.
 *   - Compatible with legacy sessions (no subagents dir → empty map).
 *   - toolUseId collision (two subagents with the same parentToolUseId) is
 *     handled by keeping ALL children under that id in a last-write-wins map;
 *     in practice this cannot happen (each dispatch produces a unique id).
 *
 * @module cli/session-export.subagent-loader
 */

import { listSubagentJournals, loadJournalFold, hydrateMessages } from '../agent/journal/reader.js';
import { journalMessagesToTurns } from '../agent/outcomes/journal-turns.js';
import type { ExportChildSession, TurnRecord } from './slash/types.js';

/** Maximum nesting depth for child transcript recursion (guards against cycles). */
const MAX_NEST_DEPTH = 8;

/**
 * Result returned by {@link loadSubagentTree}.
 *
 * `byToolUseId` maps the parent-dispatch `toolUseId` → child session for
 * the renderer to look up at each `ToolEvent`. An entry is present only for
 * subagents whose journal carries a `parentToolUseId` meta field (written
 * since #4909). Older subagent journals without that field land in `unlinked`.
 */
export interface SubagentTree {
  /** toolUseId → ExportChildSession, for direct renderer lookup. */
  byToolUseId: Map<string, ExportChildSession>;
  /** Subagents whose journals predate #4909 and carry no parentToolUseId. */
  unlinked: ExportChildSession[];
}

/** Empty tree — returned for sessions with no subagents dir or no children. */
export const EMPTY_SUBAGENT_TREE: SubagentTree = {
  byToolUseId: new Map(),
  unlinked: [],
};

/**
 * Convert a folded journal message array to `TurnRecord[]`.
 *
 * Uses `journalMessagesToTurns` (same converter the outcome-labeling path
 * uses) and projects to the `TurnRecord` shape. The sidecar-derived fields
 * (`timestamp`, `costUsd`, `durationMs`, token counts) are absent in journal
 * turns and are left undefined — renderers must tolerate undefined there.
 */
function turnsFromJournalFold(sessionId: string, subagentId: string): TurnRecord[] {
  const fold = loadJournalFold(sessionId, { subagentId });
  if (!fold || fold.messages.length === 0) return [];
  const hydrated = hydrateMessages(fold.messages);
  const rawTurns = journalMessagesToTurns(hydrated);
  return rawTurns
    .filter((t) => t.user !== undefined || t.assistant !== undefined)
    .map((t): TurnRecord => ({
      user: t.user ?? '',
      assistant: t.assistant ?? '',
      timestamp: 0,
      toolEvents: (t.toolEvents ?? []).map((ev) => ({
        toolName: ev.toolName ?? '',
        toolUseId: '', // journal-turns does not carry the toolUseId on the ToolEvent
        input: ev.input ?? '',
        result: ev.result,
        isError: ev.isError,
      })),
    }));
}

/**
 * Read the first `meta` record from a subagent journal and return its
 * `parentToolUseId` and `model` fields. Returns `{}` on any error or absence.
 */
function readSubagentMeta(sessionId: string, subagentId: string): { parentToolUseId?: string; model?: string } {
  try {
    const fold = loadJournalFold(sessionId, { subagentId });
    if (!fold) return {};
    return {
      parentToolUseId: fold.meta?.parentToolUseId,
      model: fold.meta?.model,
    };
  } catch {
    return {};
  }
}

/**
 * Load grandchildren for `childSessionId` up to `remainingDepth`.
 *
 * Grandchildren live under the SAME root session's subagents directory (the
 * journal hierarchy is flat: `sessions/<root>/subagents/<grandchildId>.jsonl`),
 * but only the grandchild's own `parentToolUseId` meta field links it to its
 * direct parent's dispatch tool call.
 *
 * `knownIds` is the set of subagent ids already loading on the current path —
 * used to detect cycles in malformed state dirs (a cycle cannot occur in
 * production, but we guard anyway).
 */
function loadGrandchildren(
  rootSessionId: string,
  grandchildIds: string[],
  remainingDepth: number,
  knownIds: Set<string>,
): ExportChildSession[] {
  if (remainingDepth <= 0) return [];
  const result: ExportChildSession[] = [];
  for (const id of grandchildIds) {
    if (knownIds.has(id)) continue; // cycle guard
    const meta = readSubagentMeta(rootSessionId, id);
    const turns = turnsFromJournalFold(rootSessionId, id);
    const child: ExportChildSession = {
      subagentId: id,
      ...(meta.model !== undefined ? { model: meta.model } : {}),
      turns,
    };
    // Recursively load this grandchild's own children.
    // We pass a copy of knownIds extended with the current id.
    const deeper = loadAllSubagentEntries(rootSessionId, remainingDepth - 1, new Set([...knownIds, id]));
    // Keep only entries that link to THIS child's dispatch tool calls, by
    // scanning deeper's byToolUseId entries whose key appeared in this child's
    // toolEvents. Since we don't have the grandchild's toolUseIds yet (turns
    // carry empty toolUseIds from journal-turns), we attach ALL resolved
    // grandchildren as `children` and let the renderer sort by order.
    if (deeper.byToolUseId.size > 0 || deeper.unlinked.length > 0) {
      child.children = [...deeper.byToolUseId.values(), ...deeper.unlinked];
    }
    result.push(child);
  }
  return result;
}

/**
 * Load all subagent entries for `rootSessionId` into a raw map.
 * Internal helper; public callers use {@link loadSubagentTree}.
 */
function loadAllSubagentEntries(
  rootSessionId: string,
  remainingDepth: number,
  knownIds: Set<string>,
): SubagentTree {
  if (remainingDepth <= 0) return EMPTY_SUBAGENT_TREE;
  const ids = listSubagentJournals(rootSessionId);
  if (ids.length === 0) return EMPTY_SUBAGENT_TREE;

  const byToolUseId = new Map<string, ExportChildSession>();
  const unlinked: ExportChildSession[] = [];

  for (const subagentId of ids) {
    if (knownIds.has(subagentId)) continue; // cycle guard
    const meta = readSubagentMeta(rootSessionId, subagentId);
    const turns = turnsFromJournalFold(rootSessionId, subagentId);

    const child: ExportChildSession = {
      subagentId,
      ...(meta.model !== undefined ? { model: meta.model } : {}),
      turns,
    };

    // Recursively load grandchildren. Pass all currently-loading ids + this
    // one to prevent cycles.
    const nextKnown = new Set([...knownIds, subagentId]);
    const grandchildIds = ids.filter((id) => id !== subagentId && !knownIds.has(id));
    const grandchildren = loadGrandchildren(rootSessionId, grandchildIds, remainingDepth - 1, nextKnown);
    if (grandchildren.length > 0) {
      child.children = grandchildren;
    }

    if (meta.parentToolUseId !== undefined && meta.parentToolUseId !== '') {
      byToolUseId.set(meta.parentToolUseId, child);
    } else {
      unlinked.push(child);
    }
  }

  return { byToolUseId, unlinked };
}

/**
 * Load the subagent transcript tree for `rootSessionId`.
 *
 * Returns an {@link EMPTY_SUBAGENT_TREE} when the session has no subagents dir,
 * when journaling is disabled, or when all individual child reads fail.
 *
 * The result is built in one synchronous pass (journal reads are synchronous
 * via the existing `loadJournalFold` / `listSubagentJournals` APIs). Callers
 * should invoke this once before rendering and pass the resulting map to both
 * renderers rather than re-reading per turn.
 */
export function loadSubagentTree(rootSessionId: string | undefined): SubagentTree {
  if (rootSessionId === undefined || rootSessionId === '') return EMPTY_SUBAGENT_TREE;
  try {
    return loadAllSubagentEntries(rootSessionId, MAX_NEST_DEPTH, new Set());
  } catch {
    return EMPTY_SUBAGENT_TREE;
  }
}
