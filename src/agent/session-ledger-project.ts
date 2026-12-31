/**
 * Ledger payload types and the `projectOutputEvent` projection function.
 *
 * Extracted from session-ledger.ts (Wave 1, Step 1B) so the writer module
 * stays under 350 LOC while the projection grows to carry richer event kinds.
 *
 * @module agent/session-ledger-project
 */

import type { OutputEvent } from './types/session-types.js';
import type { ElicitationRequest, ElicitationResult } from './types/sdk-types.js';
import { isReportableCompactionOutcome, type CompactionNotice } from './compaction-notice.js';
import { extractLedgerErrorFacts, type LedgerErrorFacts } from './session-ledger-error-facts.js';

// ---------------------------------------------------------------------------
// Record schema
// ---------------------------------------------------------------------------

/** One JSONL line in a session ledger. `v` is the schema version. */
export type LedgerRecord = { v: 1; ts: number } & LedgerPayload;

type EndedCompaction = Extract<CompactionNotice, { phase: 'ended' }>;

type LedgerCompaction = Omit<EndedCompaction, 'phase' | 'reason'> & {
  kind: 'compaction';
  text: string;
};

export type LedgerPayload =
  /** Session-level metadata, written once when the ledger opens.
   *  `traceLabel` is the witness-trace directory name (`state/witness/<label>/`)
   *  for this session, letting a reader correlate the id-keyed ledger to the
   *  trace — whose label is a random UUID for fresh sessions, decoupled from
   *  the session id. `null` means no trace was wired (tracing disabled/failed),
   *  making that state explicit rather than a silently-absent directory.
   *  Optional for back-compat with ledgers written before this field existed. */
  | {
      kind: 'meta';
      sessionId: string;
      model: string;
      cwd?: string;
      surface?: string;
      traceLabel?: string | null;
    }
  /**
   * A user turn entering the session (summary text, never raw blocks).
   * `text` is what the model saw, including any framework context prepended
   * on the first turn (SessionStart hook output, bridge/memory/rules blocks).
   * `input` is what the caller actually sent, recorded only when it differs
   * from `text`, so list views can title a session without parsing preambles.
   */
  | { kind: 'user'; text: string; input?: string }
  /** A complete assistant text segment. `seg` numbers the segment within its
   *  turn (see session-ledger-segments.ts); absent on legacy records. */
  | { kind: 'assistant'; text: string; seg?: number }
  /** Extended-thinking block (coalesced per segment, clipped). */
  | { kind: 'thinking'; text: string; seg?: number }
  /** A tool invocation starting. `input` is a preview, capped at source. */
  | { kind: 'tool'; toolName: string; toolUseId?: string; input: string }
  /** A failed tool result. */
  | { kind: 'tool_error'; toolUseId?: string; toolName?: string; content: string }
  /** A successful tool result (clipped). */
  | { kind: 'tool_result'; toolUseId: string; content: string; durationMs?: number; toolName?: string }
  /** Turn completed. Cost/duration/token breakdown when the provider reported them. */
  | { kind: 'done'; costUsd?: number; durationMs?: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; stopReason?: string }
  /** Stream-level error. Error objects don't survive JSON, so the message is
   *  kept plus the machine-readable facts the error carried (HTTP status,
   *  provider error type/code, retry delay); see session-ledger-error-facts.ts.
   *  The facts are additive and absent on ledgers written before they existed. */
  | ({ kind: 'error'; message: string } & LedgerErrorFacts)
  /** Provider paused on a usage limit. */
  | { kind: 'paused'; resetsAt?: string }
  /** Provider resumed after a usage-limit pause. */
  | { kind: 'resumed' }
  /** Live tool-activity marker. */
  | { kind: 'tool_activity'; activeCount: number; activeToolUseIds: string[] }
  /** Provider rate-limit backoff in progress. */
  | { kind: 'rate_limit'; retryAfterMs?: number }
  /** Subagent progress summary. */
  | { kind: 'progress'; message: string }
  /** Subagent lifecycle transition (Wave 0-C / Wave 1). */
  | {
      kind: 'subagent_lifecycle';
      subagentId: string;
      status: string;
      model?: string;
      agentType?: string;
      durationMs?: number;
      totalCostUsd?: number;
      outputBytes?: number;
      errorClass?: string;
      errorMessage?: string;
      promptHead?: string;
      /** Number of turns completed (present on succeeded events). */
      turnCount?: number;
      /** Provider stop reason from the last turn (present on succeeded events). */
      stopReason?: string;
      /**
       * tool_use_id of the dispatching `agent`/`compose` call — links a subagent
       * to the tool row that spawned it for topology rendering. Present on 'started'
       * events only.
       */
      parentToolUseId?: string;
      /**
       * True when the subagent technically succeeded (no thrown error) but its
       * own output indicated it could not complete the task (scope_check refusal,
       * Blocked terminal state). Present on 'succeeded' events only.
       */
      blocked?: true;
      /** `<source>: <short reason>`; present only alongside `blocked: true`. */
      blockedReason?: string;
    }
  /** Background-job state transition (Wave 0-C / Wave 1). */
  | { kind: 'background_job'; jobId: string; status: string; label?: string }
  /** Plan-mode transition (Wave 0-C / Wave 1). */
  | { kind: 'plan_mode'; mode: string }
  /**
   * Model-fallback notice — persisted because it
   * changes which model is doing the work, which a reader of the record must
   * be able to see (web dashboard, `telegram watch`, daemon run records).
   * Other notice kinds (truncation, refusal, fast-tier) remain skipped.
   */
  | { kind: 'model_fallback'; from: string; to: string; reason: string; text: string }
  /** Reportable automatic compaction outcome, without raw provider diagnostics. */
  | LedgerCompaction
  // The three AFK remote-control record kinds below defined the
  // cross-process elicitation/abort protocol (REPL session <-> Telegram daemon).
  // The REPL-side channel (afk-ledger-channel.ts) and the /afk toggle that armed
  // it were removed in #5165/#5189; these record kinds remain in the union so
  // existing ledger files can still be parsed without error. Re-arming the
  // channel would restore the write-back path in src/telegram/watch.ts.
  /** AFK (reserved): the agent asked a question; `reqId` correlates the response. */
  | { kind: 'elicitation'; reqId: string; request: ElicitationRequest }
  /** AFK (reserved): an answer to a prior `elicitation`, signed by the daemon. */
  | { kind: 'elicitation_response'; reqId: string; result: ElicitationResult; hmac: string }
  /** AFK (reserved): a signed request to abort the running turn. */
  | { kind: 'abort_request'; nonce: string; hmac: string }
  /** Terminal record: the hosting process closed the session. */
  | { kind: 'closed'; reason?: string };

/** Cap stored user/thinking text so a pasted file can't bloat the ledger. */
export const MAX_TEXT_LEN = 8_000;
/**
 * Cap for assistant text. Far above any real answer: the web transcript renders
 * the ledger record verbatim, so the old 8k cap silently cut long answers.
 */
export const MAX_ASSISTANT_TEXT_LEN = 256_000;
/** Cap stored tool-input previews and tool result content. */
export const MAX_TOOL_INPUT_LEN = 400;

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [truncated]` : text;
}

/**
 * Project an `OutputEvent` onto a ledger payload, or `null` for events the
 * ledger intentionally skips (text deltas, suggestions, stream-retry markers,
 * panel payloads). Stateless: `SessionLedgerWriter` routes assistant messages
 * and text/thinking deltas through `SegmentTracker` instead, which coalesces
 * them into per-segment records; this mapping remains for one-off callers.
 */
export function projectOutputEvent(event: OutputEvent): LedgerPayload | null {
  switch (event.type) {
    case 'message':
      if (event.message.role !== 'assistant' || !event.message.content) return null;
      return { kind: 'assistant', text: clip(event.message.content, MAX_ASSISTANT_TEXT_LEN) };
    case 'chunk': {
      const chunk = event.chunk;
      if (chunk.type === 'tool_use_detail') {
        // Skip the pending paint: anthropic-direct announces each call twice and
        // the first carries a placeholder for `toolInput`, so recording it wrote
        // every tool twice at rest. openai-compatible emits only the completed event.
        if (chunk.pending) return null;
        return { kind: 'tool', toolName: chunk.toolName, toolUseId: chunk.toolUseId, input: clip(chunk.toolInput, MAX_TOOL_INPUT_LEN) };
      }
      if (chunk.type === 'tool_result') {
        if (chunk.isError === true) {
          return {
            kind: 'tool_error',
            toolUseId: chunk.toolUseId,
            content: clip(chunk.content, MAX_TOOL_INPUT_LEN),
            ...(chunk.metadata?.['toolName'] !== undefined ? { toolName: String(chunk.metadata['toolName']) } : {}),
          };
        }
        // Successful tool results — persist a clipped preview so the web UI can
        // show real output instead of "unavailable after refresh".
        return {
          kind: 'tool_result',
          toolUseId: chunk.toolUseId,
          content: clip(chunk.content, MAX_TOOL_INPUT_LEN),
          ...(typeof chunk.durationMs === 'number' ? { durationMs: chunk.durationMs } : {}),
          ...(chunk.metadata?.['toolName'] !== undefined ? { toolName: String(chunk.metadata['toolName']) } : {}),
        };
      }
      if (chunk.type === 'thinking') {
        return { kind: 'thinking', text: clip(chunk.content, MAX_TEXT_LEN) };
      }
      return null;
    }
    case 'done': {
      const meta = event.metadata;
      const cost = meta?.totalCostUsd;
      const duration = meta?.durationMs;
      const usage = meta?.usage as Record<string, unknown> | undefined;
      const inputTokens = typeof usage?.['input_tokens'] === 'number' ? usage['input_tokens'] : undefined;
      const outputTokens = typeof usage?.['output_tokens'] === 'number' ? usage['output_tokens'] : undefined;
      const cacheReadTokens = typeof usage?.['cache_read_input_tokens'] === 'number' ? usage['cache_read_input_tokens'] : undefined;
      const stopReason = typeof meta?.stopReason === 'string' ? meta.stopReason : undefined;
      return {
        kind: 'done',
        ...(typeof cost === 'number' ? { costUsd: cost } : {}),
        ...(typeof duration === 'number' ? { durationMs: duration } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(stopReason !== undefined ? { stopReason } : {}),
      };
    }
    case 'error':
      return { kind: 'error', message: event.error.message, ...extractLedgerErrorFacts(event.error) };
    case 'paused':
      return {
        kind: 'paused',
        ...(event.reason === 'usage-limit' && event.resetsAt ? { resetsAt: event.resetsAt.toISOString() } : {}),
      };
    case 'resumed':
      return { kind: 'resumed' };
    case 'notice':
      // Persist notices that explain a model switch or report automatic compaction.
      if (event.kind === 'model-fallback' && event.fallback) {
        return {
          kind: 'model_fallback',
          from: event.fallback.from,
          to: event.fallback.to,
          reason: event.fallback.reason,
          text: event.text,
        };
      }
      if (event.kind === 'compaction' && event.compaction && isReportableCompactionOutcome(event.compaction)) {
        const { trigger, elapsedMs, outcome, tokensFreed, toolResultsCleared, bytesReclaimed } = event.compaction;
        // The raw provider reason can contain arbitrary diagnostic text; it is not display copy.
        return {
          kind: 'compaction', trigger, elapsedMs, outcome, text: event.text,
          ...(tokensFreed !== undefined ? { tokensFreed } : {}),
          ...(toolResultsCleared !== undefined ? { toolResultsCleared } : {}),
          ...(bytesReclaimed !== undefined ? { bytesReclaimed } : {}),
        };
      }
      return null;
    case 'tool-activity':
      return { kind: 'tool_activity', activeCount: event.activeCount, activeToolUseIds: event.activeToolUseIds };
    case 'rate_limit':
      return { kind: 'rate_limit', ...(typeof event.retryAfterMs === 'number' ? { retryAfterMs: event.retryAfterMs } : {}) };
    case 'progress':
      return { kind: 'progress', message: event.progress.summary ?? event.progress.description };
    case 'subagent_lifecycle':
      return {
        kind: 'subagent_lifecycle',
        subagentId: event.subagentId,
        status: event.status,
        ...(event.model !== undefined ? { model: event.model } : {}),
        ...(event.agentType !== undefined ? { agentType: event.agentType } : {}),
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        ...(event.totalCostUsd !== undefined ? { totalCostUsd: event.totalCostUsd } : {}),
        ...(event.outputBytes !== undefined ? { outputBytes: event.outputBytes } : {}),
        ...(event.errorClass !== undefined ? { errorClass: event.errorClass } : {}),
        ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
        ...(event.promptHead !== undefined ? { promptHead: event.promptHead } : {}),
        ...(event.turnCount != null ? { turnCount: event.turnCount } : {}),
        ...(event.stopReason ? { stopReason: event.stopReason } : {}),
        ...(event.parentToolUseId ? { parentToolUseId: event.parentToolUseId } : {}),
        ...(event.blocked ? { blocked: true as const } : {}),
        ...(event.blockedReason !== undefined ? { blockedReason: event.blockedReason } : {}),
      };
    case 'background_job':
      return {
        kind: 'background_job',
        jobId: event.jobId,
        status: event.status,
        ...(event.label !== undefined ? { label: event.label } : {}),
      };
    case 'plan_mode':
      return { kind: 'plan_mode', mode: event.mode };
    default:
      // suggestion | stream_retry | panel — intentionally skipped.
      return null;
  }
}
