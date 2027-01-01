/**
 * Adapts persisted ledger records into typed transcript items for rendering.
 *
 * This is the SINGLE SOURCE OF TRUTH for the ledger-to-transcript projection.
 * The React dashboard (dashboard/src/lib/ledger-adapter.ts) re-exports from
 * here so a schema change is applied in exactly one place.
 *
 * Invariant: the ledger is a PROJECTION, not a transcript. As of Wave 1, successful
 * tool results ARE persisted (clipped to 400 chars), thinking blocks are persisted,
 * and richer event kinds (tool_activity, rate_limit, progress, subagent_lifecycle,
 * background_job, plan_mode) are present. Tool items replayed from older ledgers
 * (pre-Wave 1) still carry `outputUnavailable: true` — the `tool_result` record
 * (Wave 1+) provides real output and sets `outputUnavailable: false`.
 *
 * Full tool output lives in the message journal, not the ledger. A clipped
 * result is flagged `outputClipped: true`; the UI fetches the full text on
 * demand from {@link toolResultPath} (`GET /api/sessions/:id/tool-results/:toolUseId`).
 *
 * SSE frames from the stream have shape `{ record: LedgerRecordLike, replay: boolean }`.
 * `replay: true` means the record comes from the historical ledger tail;
 * `replay: false` means it arrived live during this stream session.
 *
 * @module web-server/shared/ledger-adapter
 */

import { errorItemFields, type ErrorItemFields } from './ledger-adapter.failure.js';
import { nextId, resetIdCounter as _resetIdCounter } from './ledger-adapter.counter.js';
import { interruptedTurnItem, turnOpenAfter } from './ledger-adapter.interrupted.js';
export { interruptedTurnItem, turnOpenAfter } from './ledger-adapter.interrupted.js';

export type { FailureClass, ErrorItemFields } from './ledger-adapter.failure.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Structural discriminant set where the adapter creates a notice. The
 * dashboard identifies failure-class notices by this, never by their text:
 * `turn-failed` (fatal `done`), `rate-limit` (provider backoff in progress),
 * `paused` (usage-limit pause), `sandbox-unavailable` (read-only agents' bash
 * runs without filesystem isolation). Absent = routine notice.
 */
export type NoticeKind = 'model-fallback' | 'turn-failed' | 'rate-limit' | 'paused' | 'sandbox-unavailable';

export type TranscriptItem =
  | { kind: 'user'; id: string; text: string; ts?: number }
  | { kind: 'assistant'; id: string; text: string; ts?: number }
  | { kind: 'thinking'; id: string; text: string }
  | {
      kind: 'tool';
      id: string;
      name: string;
      toolUseId?: string;
      inputPreview: string;
      status: 'running' | 'ok' | 'error';
      output?: string;
      outputUnavailable?: boolean;
      /**
       * True when `output` is the ledger's clipped preview (it ends with the
       * clip marker). The full result can be fetched on demand from
       * {@link toolResultPath}; see web-server/routes.tool-results.ts.
       */
      outputClipped?: boolean;
      diff?: string;
      durationMs?: number;
    }
  | ({ kind: 'error'; id: string } & ErrorItemFields)
  | {
      kind: 'notice'; id: string; text: string; noticeKind?: NoticeKind;
      /** `turn-failed` only: the fatal stopReason (error, budget_ceiling, stalled). */
      stopReason?: string;
      /** `rate-limit` only: the provider's retry delay. */
      retryAfterMs?: number;
    }
  | { kind: 'stopped'; id: string; text: string }
  | {
      kind: 'subagent';
      id: string;
      subagentId: string;
      /** SubagentId of the dispatching agent, for tree-building. */
      parentId?: string;
      status: string;
      label: string;
      model?: string;
      /** Resolved agent type (e.g. "research", "composer [1/3]"). */
      agentType?: string;
      durationMs?: number;
      /** Total cost in USD from the terminal lifecycle event. */
      totalCostUsd?: number;
      promptHead?: string;
      /** Number of conversation turns the subagent ran. */
      turnCount?: number;
      /** How the subagent stopped (e.g. 'end_turn', 'max_tokens'). */
      stopReason?: string;
      /** The toolUseId of the agent/compose call that spawned this subagent. */
      parentToolUseId?: string;
      /**
       * True when the subagent technically succeeded but reported it could not
       * complete the task (scope_check refusal, Blocked terminal state). The
       * web GUI should render these as blocked, not success.
       */
      blocked?: true;
      /** `<source>: <short reason>`; present only alongside `blocked: true`. */
      blockedReason?: string;
    }
  | { kind: 'bg_job'; id: string; jobId: string; status: string; label: string };

export type ToolCallItem = Extract<TranscriptItem, { kind: 'tool' }>;
export type SubagentItem = Extract<TranscriptItem, { kind: 'subagent' }>;

export interface SessionTotals {
  costUsd: number;
  durationMs: number;
  turns: number;
  /** Token counts from `done` records (Wave 1+). */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
}

/**
 * The flattened shape of a persisted ledger record.
 *
 * Contract: `LedgerRecord` is `{ v: 1; ts: number } & LedgerPayload` — the
 * payload is FLATTENED onto the record object, NOT nested under a `payload`
 * key. `ts` is epoch milliseconds. Reading it as nested silently yields an
 * empty transcript because every discriminant lookup misses.
 */
export interface LedgerRecordLike {
  v?: number;
  ts?: number;
  kind?: string;
  [key: string]: unknown;
}

/** Shape of each SSE frame payload from /api/sessions/:id/stream. */
export interface SseStreamFrame {
  record: LedgerRecordLike;
  replay: boolean;
}

/**
 * Index of tool items by toolUseId, for patching when tool_result arrives.
 * The caller is responsible for passing the same index across calls in a
 * streaming session so correlations work across frames.
 */
export type ToolIndex = Map<string, ToolCallItem>;

/**
 * Index of subagent items by subagentId, for deduplicating lifecycle events.
 * Later `subagent_lifecycle` records (e.g. `succeeded` after `started`) patch
 * the existing card rather than appending a new one.
 */
export type SubagentIndex = Map<string, SubagentItem>;

// ---------------------------------------------------------------------------
// ID counter — monotonic, reset between sessions (lives in ledger-adapter.counter.ts)
// ---------------------------------------------------------------------------

/** Reset to 0 between session switches to prevent cross-session id collisions. */
export function resetIdCounter(): void {
  _resetIdCounter();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined;
}

// ---------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------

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
 * Path of the lazy full-tool-result endpoint for one call. Both ids are
 * URI-encoded; the server validates them before reading anything.
 */
export function toolResultPath(sessionId: string, toolUseId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/${encodeURIComponent(toolUseId)}`;
}

/**
 * Wave 1+: a successful tool result was persisted (clipped). Patch the
 * matching tool item in place and return `undefined`; with no match, emit a
 * standalone notice (pre-Wave 1 ledger, or out-of-order replay without a
 * toolUseId on the preceding tool record).
 *
 * Invariant: live SSE records stay small. The full result is NOT inlined
 * here; `outputClipped` tells the UI to lazy-load it via {@link toolResultPath}.
 */
function applyToolResult(record: LedgerRecordLike, toolIndex?: ToolIndex): TranscriptItem | undefined {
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
  const durationMs = num(record['durationMs']);
  if (durationMs !== undefined) existing.durationMs = durationMs;
  const diff = str(record['diff']);
  if (diff !== undefined) existing.diff = diff;
  // Mutation: callers must force a re-render (no new item is added).
  return undefined;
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

// ---------------------------------------------------------------------------
// Core converter
// ---------------------------------------------------------------------------

/**
 * Render a `model_fallback` ledger record as a notice transcript item.
 * Extracted to keep `ledgerRecordToItem` within the 200-line function ceiling.
 */
function modelFallbackItem(record: LedgerRecordLike): TranscriptItem {
  const from = str(record['from']) ?? '?';
  const to   = str(record['to'])   ?? '?';
  return {
    kind: 'notice', id: nextId('n'), noticeKind: 'model-fallback',
    text: str(record['text']) ?? `ℹ Model switched: ${from} → ${to}`,
  };
}

/**
 * Render the `reopened` marker Resume appends. Resume keeps the session's
 * stored model (as the terminal `/resume` does), so name it and the cost.
 */
function reopenedItem(record: LedgerRecordLike): TranscriptItem {
  const model = str(record['model']);
  // 'model-fallback' is the existing standalone model-notice channel: the
  // transcript spine renders it on its own row instead of folding it into
  // a collapsed execution block, where this warning would go unseen.
  return {
    kind: 'notice', id: nextId('n'), noticeKind: 'model-fallback',
    text: model
      ? `Resumed on ${model}, the model this session was created with. Its prompt cache is cold, so the next turn re-reads the whole conversation at full price.`
      : 'Resumed. The prompt cache is cold, so the next turn re-reads the whole conversation at full price.',
  };
}

// interruptedTurnItem and turnOpenAfter live in ledger-adapter.interrupted.ts
// and are re-exported at the top of this file.

/**
 * Render a `done` ledger record to a transcript item.
 * Extracted to keep `ledgerRecordToItem` within the 200-line function ceiling.
 */
function doneRecordToItem(record: LedgerRecordLike): TranscriptItem {
  const stopReason = str(record['stopReason']);
  const stopped = stopReason === 'interrupted';
  // Fatal stopReasons written by the synthetic ledger-only done (#4830).
  const fatal =
    stopReason === 'error' ||
    stopReason === 'budget_ceiling' ||
    stopReason === 'stalled';
  const cost = record['costUsd'];
  const ms = record['durationMs'];
  const bits: string[] = [];
  if (typeof cost === 'number') bits.push(`$${cost.toFixed(4)}`);
  if (typeof ms === 'number') bits.push(`${(ms / 1000).toFixed(1)}s`);
  // Token breakdown (Wave 1+)
  const inputTok = num(record['inputTokens']);
  const outputTok = num(record['outputTokens']);
  const cacheRead = num(record['cacheReadTokens']);
  if (inputTok !== undefined || outputTok !== undefined) {
    const parts: string[] = [];
    if (inputTok !== undefined) parts.push(`${inputTok}in`);
    if (outputTok !== undefined) parts.push(`${outputTok}out`);
    if (cacheRead !== undefined) parts.push(`${cacheRead}cache`);
    bits.push(parts.join('/'));
  }
  if (stopped) {
    return {
      kind: 'stopped',
      id: nextId('n'),
      text: bits.length ? `Stopped · ${bits.join(' · ')}` : 'Stopped',
    };
  }
  if (fatal) {
    const label = `turn failed · ${stopReason}`;
    return {
      kind: 'notice',
      id: nextId('n'),
      noticeKind: 'turn-failed',
      stopReason,
      text: bits.length ? `${label} · ${bits.join(' · ')}` : label,
    };
  }
  return {
    kind: 'notice',
    id: nextId('n'),
    text: bits.length ? `turn complete · ${bits.join(' · ')}` : 'turn complete',
  };
}

/**
 * Convert one ledger record into a transcript item, optionally patching an
 * existing tool or subagent item when the record is a `tool_result` or a
 * subsequent `subagent_lifecycle` event.
 *
 * Returns `undefined` for records with no visual representation (session meta,
 * remote-control HMAC records, terminal `closed` marker).
 *
 * Contract: when indexes are provided:
 *   - A `tool` record with a `toolUseId` is stored in `toolIndex` immediately.
 *   - A `tool_result` record that finds its match MUTATES the existing item in
 *     place and returns `undefined` (no new item is added). The caller owns the
 *     items array and must trigger a re-render after.
 *   - If no match exists for a `tool_result`, a standalone notice is emitted.
 *   - A `subagent_lifecycle` record that finds its match in `subagentIndex` MUTATES
 *     the existing card (status, durationMs) and returns `undefined`.
 */
export function ledgerRecordToItem(
  record: LedgerRecordLike,
  toolIndex?: ToolIndex,
  subagentIndex?: SubagentIndex,
): TranscriptItem | undefined {
  if (typeof record.kind !== 'string') return undefined;

  switch (record.kind) {
    case 'user': {
      // Contract: the ledger stores `input` (user-typed text before framework
      // preamble was prepended) alongside `text` (the full concatenated string).
      // Display the user-typed `input` when available so [placeholder-prevent]
      // and similar framework injections never appear in the transcript.
      const displayText = str(record['input']) ?? str(record['text']) ?? '';
      return { kind: 'user', id: nextId('u'), text: displayText, ...(record.ts !== undefined ? { ts: record.ts as number } : {}) };
    }

    case 'assistant':
      return { kind: 'assistant', id: nextId('a'), text: str(record['text']) ?? '', ...(record.ts !== undefined ? { ts: record.ts as number } : {}) };

    case 'thinking':
      return { kind: 'thinking', id: nextId('th'), text: str(record['text']) ?? '' };

    case 'tool': {
      const input = str(record['input']) ?? '';

      // Invariant: the CLI writes two `tool` records per call — a PLACEHOLDER
      // (arguments not yet parsed, so `input` is the lone ellipsis "…") and a
      // SUBSTANTIVE record once arguments are complete. Drop the placeholder;
      // match the exact ellipsis, never on empty (empty input = real no-arg call).
      if (input.trim() === '…') return undefined;

      const toolUseId = str(record['toolUseId']);
      const item: ToolCallItem = {
        kind: 'tool',
        id: nextId('t'),
        name: str(record['toolName']) ?? 'tool',
        toolUseId,
        inputPreview: input,
        // Contract: a tool is 'running' until its tool_result (matched by
        // toolUseId) or the turn's terminal record (`done`/`error`, see
        // settleRunningTools) arrives. Absence of output here is a gap in the
        // record, not evidence that the tool produced nothing — hence
        // outputUnavailable.
        status: 'running',
        outputUnavailable: true,
      };

      if (toolIndex !== undefined && toolUseId !== undefined) {
        toolIndex.set(toolUseId, item);
      }

      return item;
    }

    case 'tool_result':
      return applyToolResult(record, toolIndex);

    case 'tool_error': {
      // Contract: a `tool_error` record carries `content` but may lack `toolName`.
      // Promote the error's first line into the inputPreview so the row is
      // self-describing at a glance without expanding.
      const content = str(record['content']) ?? '';
      const firstLine = content.split('\n', 1)[0] ?? '';
      return {
        kind: 'tool',
        id: nextId('t'),
        name: str(record['toolName']) ?? 'error',
        inputPreview: firstLine,
        status: 'error',
        output: content,
      };
    }

    case 'error':
      settleRunningTools(toolIndex);
      return { kind: 'error', id: nextId('e'), ...errorItemFields(record) };

    case 'done': {
      settleRunningTools(toolIndex);
      return doneRecordToItem(record);
    }

    case 'paused':
      return { kind: 'notice', id: nextId('n'), noticeKind: 'paused', text: 'paused — usage limit' };

    case 'reopened':
      return reopenedItem(record);

    case 'resumed':
      return { kind: 'notice', id: nextId('n'), text: 'resumed' };

    case 'tool_activity': {
      const count = num(record['activeCount']) ?? 0;
      if (count === 0) return { kind: 'notice', id: nextId('n'), text: 'tool wave complete' };
      const plural = count === 1 ? 'tool' : 'tools';
      return { kind: 'notice', id: nextId('n'), text: `Running ${count} ${plural} in parallel` };
    }

    case 'rate_limit': {
      const retryMs = num(record['retryAfterMs']);
      const suffix = retryMs !== undefined ? ` (retrying in ${Math.ceil(retryMs / 1000)}s)` : '';
      return {
        kind: 'notice', id: nextId('n'), noticeKind: 'rate-limit', text: `Rate limited${suffix}`,
        ...(retryMs !== undefined ? { retryAfterMs: retryMs } : {}),
      };
    }

    case 'progress':
      return { kind: 'notice', id: nextId('n'), text: str(record['message']) ?? 'progress' };

    case 'subagent_lifecycle': {
      const subId = str(record['subagentId']) ?? 'subagent';
      const status = str(record['status']) ?? 'unknown';
      const agentType = str(record['agentType']);
      const label = agentType ? `${agentType} (${subId.slice(0, 8)})` : subId.slice(0, 12);

      // Deduplicate: if we've already emitted a card for this subagentId, patch
      // the existing item in place (status and durationMs come from later records)
      // rather than appending a new card.
      if (subagentIndex !== undefined) {
        const existing = subagentIndex.get(subId);
        if (existing !== undefined) {
          existing.status = status;
          const dur = num(record['durationMs']);
          if (dur !== undefined) existing.durationMs = dur;
          const cost = num(record['totalCostUsd']);
          if (cost !== undefined) existing.totalCostUsd = cost;
          const turns = num(record['turnCount']);
          if (turns !== undefined) existing.turnCount = turns;
          const stop = str(record['stopReason']);
          if (stop !== undefined) existing.stopReason = stop;
          if (record['blocked'] === true) existing.blocked = true;
          const blockedReason = str(record['blockedReason']);
          if (blockedReason !== undefined) existing.blockedReason = blockedReason;
          return undefined; // patched in place — no new item
        }
      }

      const item: SubagentItem = {
        kind: 'subagent',
        id: nextId('sa'),
        subagentId: subId,
        parentId: str(record['parentId']),
        status,
        label,
        model: str(record['model']),
        agentType: str(record['agentType']),
        durationMs: num(record['durationMs']),
        totalCostUsd: num(record['totalCostUsd']),
        promptHead: str(record['promptHead']),
        turnCount: num(record['turnCount']),
        stopReason: str(record['stopReason']),
        parentToolUseId: str(record['parentToolUseId']),
        ...(record['blocked'] === true ? { blocked: true as const } : {}),
        blockedReason: str(record['blockedReason']),
      };

      subagentIndex?.set(subId, item);
      return item;
    }

    case 'background_job': {
      const jobId = str(record['jobId']) ?? 'job';
      const status = str(record['status']) ?? 'unknown';
      const label = str(record['label']) ?? jobId.slice(0, 12);
      return { kind: 'bg_job', id: nextId('bj'), jobId, status, label };
    }

    case 'plan_mode': {
      const mode = str(record['mode']) ?? 'bypassPermissions';
      return { kind: 'notice', id: nextId('n'), text: `Switched to ${mode} mode` };
    }

    case 'model_fallback':
      return modelFallbackItem(record);

    case 'sandbox_unavailable':
      return { kind: 'notice', id: nextId('n'), noticeKind: 'sandbox-unavailable', text: str(record['text']) ?? 'OS sandbox unavailable' };

    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Totals accumulator
// ---------------------------------------------------------------------------

export function accumulateTotals(
  totals: SessionTotals,
  record: LedgerRecordLike,
): SessionTotals {
  if (record.kind !== 'done') return totals;
  const cost = record['costUsd'];
  const ms = record['durationMs'];
  const inputTok = record['inputTokens'];
  const outputTok = record['outputTokens'];
  const cacheRead = record['cacheReadTokens'];
  return {
    costUsd: totals.costUsd + (typeof cost === 'number' ? cost : 0),
    durationMs: totals.durationMs + (typeof ms === 'number' ? ms : 0),
    turns: totals.turns + 1,
    inputTokens: (totals.inputTokens ?? 0) + (typeof inputTok === 'number' ? inputTok : 0),
    outputTokens: (totals.outputTokens ?? 0) + (typeof outputTok === 'number' ? outputTok : 0),
    cacheReadTokens:
      (totals.cacheReadTokens ?? 0) + (typeof cacheRead === 'number' ? cacheRead : 0),
  };
}

// ---------------------------------------------------------------------------
// Batch conversion (for replay / initial load)
// ---------------------------------------------------------------------------

/**
 * Convert a list of ledger records into transcript items, correlating
 * `tool_result` records with their preceding `tool` records via toolUseId,
 * and deduplicating `subagent_lifecycle` records by subagentId.
 */
export function ledgerToItems(records: LedgerRecordLike[]): TranscriptItem[] {
  const toolIndex: ToolIndex = new Map();
  const subagentIndex: SubagentIndex = new Map();
  const items: TranscriptItem[] = [];
  let turnOpen = false;
  for (const record of records) {
    const cut = interruptedTurnItem(record, turnOpen);
    if (cut) items.push(cut);
    turnOpen = turnOpenAfter(record, turnOpen);
    const item = ledgerRecordToItem(record, toolIndex, subagentIndex);
    if (item !== undefined) {
      items.push(item);
    }
  }
  return items;
}
