/**
 * Subagent-tree loader for session export (#4909).
 *
 * Reads every `sessions/<rootSessionId>/subagents/<subagentId>.jsonl` file once
 * and links each child to the tool call that dispatched it, at any depth, by
 * matching the `parentToolUseId` in the child's `meta` record against the
 * tool-use ids recorded in the root turns and in the other children's turns.
 *
 * Invariant: every listed journal appears in the result exactly once, either
 * under one dispatch id or in `unlinked`. A child is unlinked when:
 *   - its journal has no `parentToolUseId` (written before #4909, or unreadable);
 *     this includes tool events recorded without an id — a call with no id cannot
 *     be linked, so any subagent it dispatched is placed in `unlinked`;
 *   - no exported turn contains the dispatch call (e.g. the turn was rewound);
 *   - more than one call carries that id. Some OpenAI-compatible servers reuse
 *     ids, and a continued subagent's journal repeats its predecessor's calls,
 *     so picking one would be a guess;
 *   - it is part of a parent cycle (malformed state).
 *
 * @module cli/session-export.subagent-loader
 */

import { listSubagentJournals, readJournalRecords, hydrateMessages } from '../agent/journal/reader.js';
import { foldForDisplay } from '../agent/journal/display-fold.js';
import { journalMessagesToTurns } from '../agent/outcomes/journal-turns.js';
import type { JournalRecord } from '../agent/journal/types.js';
import type { ExportChildSession, TurnRecord } from './slash/types.js';

/** Result returned by {@link loadSubagentTree}. */
export interface SubagentTree {
  /**
   * Dispatch `toolUseId` → the children that call started, for renderer lookup
   * at every nesting level. A `compose` call has one child per node.
   */
  byToolUseId: Map<string, ExportChildSession[]>;
  /** Children that could not be matched to exactly one dispatch call. */
  unlinked: ExportChildSession[];
}

/** Empty tree: a session with no subagent journals. */
export const EMPTY_SUBAGENT_TREE: SubagentTree = {
  byToolUseId: new Map(),
  unlinked: [],
};

interface LoadedChild {
  session: ExportChildSession;
  parentToolUseId?: string;
}

/**
 * Convert journal records to `TurnRecord[]`. Uses the display fold, so calls
 * made before a compaction are still shown and can still be linked. Journals
 * carry no per-turn cost or duration; those fields stay undefined.
 */
function turnsFromRecords(records: readonly JournalRecord[]): TurnRecord[] {
  return journalMessagesToTurns(hydrateMessages(foldForDisplay([records])))
    .filter((t) => t.user !== undefined || t.assistant !== undefined || (t.toolEvents?.length ?? 0) > 0)
    .map((t): TurnRecord => ({
      user: t.user ?? '',
      assistant: t.assistant ?? '',
      timestamp: 0,
      toolEvents: (t.toolEvents ?? []).map((ev) => ({
        toolName: ev.toolName,
        toolUseId: ev.toolUseId ?? '',
        input: ev.input ?? '',
        result: ev.result,
        isError: ev.isError,
      })),
    }));
}

/** Read one child journal (one file read). An unusable journal yields no turns. */
function loadChild(rootSessionId: string, subagentId: string): LoadedChild {
  const child: LoadedChild = { session: { subagentId, turns: [] } };
  try {
    const records = readJournalRecords(rootSessionId, { subagentId });
    const meta = records.find((r) => r.kind === 'meta');
    if (meta?.model !== undefined) child.session.model = meta.model;
    if (meta?.parentToolUseId) child.parentToolUseId = meta.parentToolUseId;
    child.session.turns = turnsFromRecords(records);
  } catch {
    // Malformed content: keep the entry so the child is still listed.
  }
  return child;
}

function toolUseIds(turns: readonly TurnRecord[]): string[] {
  return turns.flatMap((t) => (t.toolEvents ?? []).map((ev) => ev.toolUseId)).filter((id) => id !== '');
}

/** Link loaded children to their dispatch calls (see the module invariant). */
function linkChildren(children: readonly LoadedChild[], rootTurns: readonly TurnRecord[]): SubagentTree {
  const calls = new Map<string, number>();
  for (const turns of [rootTurns, ...children.map((c) => c.session.turns)]) {
    for (const id of toolUseIds(turns)) calls.set(id, (calls.get(id) ?? 0) + 1);
  }

  const byToolUseId = new Map<string, ExportChildSession[]>();
  const unlinked: ExportChildSession[] = [];
  for (const { session, parentToolUseId } of children) {
    if (parentToolUseId === undefined || calls.get(parentToolUseId) !== 1) {
      unlinked.push(session);
      continue;
    }
    const group = byToolUseId.get(parentToolUseId);
    if (group) group.push(session);
    else byToolUseId.set(parentToolUseId, [session]);
  }

  // A parent cycle is linked but unreachable from anything rendered. Break it
  // by unlinking the first unreached member; the rest then nest beneath it.
  const reached = new Set<ExportChildSession>();
  const visit = (turns: readonly TurnRecord[]): void => {
    for (const id of toolUseIds(turns)) {
      for (const child of byToolUseId.get(id) ?? []) {
        if (reached.has(child)) continue;
        reached.add(child);
        visit(child.turns);
      }
    }
  };
  visit(rootTurns);
  for (const child of unlinked) {
    reached.add(child);
    visit(child.turns);
  }
  for (const { session, parentToolUseId } of children) {
    if (reached.has(session) || parentToolUseId === undefined) continue;
    byToolUseId.set(parentToolUseId, (byToolUseId.get(parentToolUseId) ?? []).filter((c) => c !== session));
    unlinked.push(session);
    reached.add(session);
    visit(session.turns);
  }
  return { byToolUseId, unlinked };
}

/**
 * Load the subagent transcript tree for `rootSessionId`. `rootTurns` are the
 * top-level turns being exported; children they dispatched link to them.
 * Each child journal is read once, so cost is linear in the number of children.
 */
export function loadSubagentTree(rootSessionId: string | undefined, rootTurns: readonly TurnRecord[]): SubagentTree {
  if (rootSessionId === undefined || rootSessionId === '') return EMPTY_SUBAGENT_TREE;
  const ids = listSubagentJournals(rootSessionId);
  if (ids.length === 0) return EMPTY_SUBAGENT_TREE;
  return linkChildren(ids.map((id) => loadChild(rootSessionId, id)), rootTurns);
}
