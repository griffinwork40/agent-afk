/**
 * Results of tool calls: patch the call's own transcript row.
 * Extracted from ledger-adapter.ts (at the 350-line ceiling).
 */
import { nextId, str } from './ledger-adapter.counter.js';
import type { LedgerRecordLike, ToolIndex, TranscriptItem } from './ledger-adapter.js';

/**
 * Suffix `clip()` in agent/session-ledger-project.ts appends to a clipped
 * ledger string. Duplicated as a literal (not imported) because this module
 * is bundled into the browser dashboard and must stay free of Node imports.
 */
export const LEDGER_CLIP_MARKER = '… [truncated]';

/** True when a ledger string was clipped by the ledger projector. */
export function isClippedLedgerText(text: string): boolean {
  return text.endsWith(LEDGER_CLIP_MARKER);
}

/**
 * Wave 1+: a successful tool result was persisted (clipped). Patch the
 * matching tool item in place and return `undefined`; with no match, emit a
 * standalone notice (pre-Wave 1 ledger, or out-of-order replay without a
 * toolUseId on the preceding tool record).
 *
 * Invariant: live SSE records stay small. The full result is NOT inlined
 * here; `outputClipped` tells the UI to lazy-load it via `toolResultPath`.
 */
export function applyToolResult(record: LedgerRecordLike, toolIndex?: ToolIndex): TranscriptItem | undefined {
  const toolUseId = str(record['toolUseId']);
  const content = str(record['content']) ?? str(record['output']) ?? '';
  const existing = toolUseId !== undefined ? toolIndex?.get(toolUseId) : undefined;
  if (existing === undefined) {
    return { kind: 'notice', id: nextId('n'), text: `tool result: ${content.slice(0, 80)}` };
  }
  existing.output = content;
  existing.outputUnavailable = false;
  existing.outputClipped = isClippedLedgerText(content);
  existing.status = 'ok';
  const durationMs = record['durationMs'];
  if (typeof durationMs === 'number') existing.durationMs = durationMs;
  const diff = str(record['diff']);
  if (diff !== undefined) existing.diff = diff;
  // Mutation: callers must force a re-render (no new item is added).
  return undefined;
}

/**
 * A tool failed: mark its own row failed and keep the command visible in it.
 * Without this the call's row was later settled to 'ok', so a failed command
 * read "Done" above a separate error row.
 *
 * Returns false when there is no matching row (an older ledger without
 * toolUseId); the caller then emits a standalone error row as before.
 */
export function applyToolError(record: LedgerRecordLike, toolIndex?: ToolIndex): boolean {
  const toolUseId = str(record['toolUseId']);
  const existing = toolUseId !== undefined ? toolIndex?.get(toolUseId) : undefined;
  if (existing === undefined) return false;
  const content = str(record['content']) ?? '';
  existing.status = 'error';
  existing.output = content;
  existing.outputUnavailable = false;
  existing.outputClipped = isClippedLedgerText(content);
  return true;
}

/**
 * A turn ended: any tool still 'running' (no tool_result recorded, e.g. a
 * pre-Wave-1 ledger or a call without a toolUseId) is settled to 'ok'.
 * Mutates in place; the terminal record's own item triggers the re-render.
 */
export function settleRunningTools(toolIndex?: ToolIndex): void {
  if (toolIndex === undefined) return;
  for (const item of toolIndex.values()) if (item.status === 'running') item.status = 'ok';
}
