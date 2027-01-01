/**
 * Typed payload and plain-text wording for the automatic-compaction `notice`
 * event (`kind: 'compaction'`).
 *
 * Contract: pure and dependency-free at runtime (type-only imports), so every
 * surface (REPL, Telegram, web server, and the browser bundle that shares
 * web-server code) can import it. Formatting helpers are local on purpose: the
 * existing ones live in `src/cli/` (an upward import from here) or in modules
 * that pull in Node-only dependencies.
 *
 * @module agent/compaction-notice
 */

import type { ProviderCompactResult } from './provider.js';
import type { CompactionTrigger } from './trace/types.compaction.js';

export type CompactionOutcome =
  | 'summarized'
  | 'tool-results-cleared'
  | 'unchanged'
  | 'cancelled'
  | 'failed';

/** Every `started` is followed by exactly one `ended` while the stream is read. */
export type CompactionNotice =
  | {
      phase: 'started';
      trigger: CompactionTrigger;
      /** Epoch ms. */
      startedAt: number;
    }
  | {
      phase: 'ended';
      trigger: CompactionTrigger;
      elapsedMs: number;
      outcome: CompactionOutcome;
      /** Estimated tokens freed by the summary. Only when > 0. */
      tokensFreed?: number;
      /** Old tool results whose content was cleared. Only when > 0. */
      toolResultsCleared?: number;
      /** Bytes reclaimed by clearing tool results. Only when > 0. */
      bytesReclaimed?: number;
      /** The summary failed, but the same pass cleared tool results (`tool-results-cleared` only). */
      summaryFailed?: true;
      /**
       * Raw provider reason, for `unchanged` | `cancelled` | `failed` and for
       * `summaryFailed`. Diagnostic, not display text.
       */
      reason?: string;
    };

/**
 * Reasons that mean "there was nothing to do", not "it went wrong". Anything
 * not listed is reported as `failed`, so a new failure reason is never shown
 * to the operator as a harmless no-op.
 */
const BENIGN_REASONS: ReadonlySet<string> = new Set([
  'history-too-short',
  'nothing-to-summarize',
  'not-supported',
  'session-closed',
  'session-busy',
  'turn-in-flight',
  // The OpenAI Responses latch. An EARLIER pass proved the backend refuses the
  // summarize request, and that pass reported the failure (`failed`, or
  // `summaryFailed` when it also cleared tool results). This result
  // means no request ran this time, so repeating the failure line every pass
  // would be noise about something that was not attempted.
  'responses-compaction-unavailable',
]);

/** How a provider's compaction result should be reported. */
export function compactionOutcomeOf(result: ProviderCompactResult): CompactionOutcome {
  if (result.compacted) return 'summarized';
  if (result.reason === 'microcompacted') return 'tool-results-cleared';
  if (result.reason === 'aborted') return 'cancelled';
  return result.reason !== undefined && BENIGN_REASONS.has(result.reason) ? 'unchanged' : 'failed';
}

function isPositive(n: number | undefined): n is number {
  return n !== undefined && Number.isFinite(n) && n > 0;
}

/** Map a provider compaction result to the `ended` notice payload. */
export function classifyCompactionResult(
  result: ProviderCompactResult,
  trigger: CompactionTrigger,
  elapsedMs: number,
): Extract<CompactionNotice, { phase: 'ended' }> {
  const outcome = compactionOutcomeOf(result);
  const succeeded = outcome === 'summarized' || outcome === 'tool-results-cleared';
  const tokens = result.tokensSavedEstimate;
  const blocks = result.microcompaction?.blocksCleared;
  const bytes = result.microcompaction?.bytesReclaimed;
  const summaryFailure = outcome === 'tool-results-cleared' ? result.summaryFailure : undefined;
  return {
    phase: 'ended',
    trigger,
    elapsedMs,
    outcome,
    ...(isPositive(tokens) ? { tokensFreed: tokens } : {}),
    ...(isPositive(blocks) ? { toolResultsCleared: blocks } : {}),
    ...(isPositive(bytes) ? { bytesReclaimed: bytes } : {}),
    ...(!succeeded && result.reason !== undefined ? { reason: result.reason } : {}),
    ...(summaryFailure !== undefined ? { summaryFailed: true as const, reason: summaryFailure } : {}),
  };
}

/** `850`, `31k`, `1.2m` (same unit letters as the CLI's token counts). */
function formatTokenCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const k = Math.round(n / 1000);
  return k < 1000 ? `${k}k` : `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`;
}

/** `512 B`, `180 KB`, `1.5 MB`. */
function formatByteCount(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const kb = Math.round(n / 1024);
  return kb < 1024 ? `${kb} KB` : `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

/** `6s`, `1m 5s`, `2m`. Callers drop sub-second values first. */
function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return `${seconds}s`;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

const SUMMARY_FAILED = "Couldn't summarize earlier turns";

function toolResults(n: number): string {
  return n === 1 ? 'tool result' : 'tool results';
}

/**
 * Ordered plain-text segments, most important first: a renderer fits a width
 * by dropping segments from the right.
 */
export function compactionNoticeSegments(notice: CompactionNotice): string[] {
  if (notice.phase === 'started') return ['Compacting earlier turns…'];
  const { tokensFreed, toolResultsCleared: cleared, bytesReclaimed } = notice;
  const elapsed = notice.elapsedMs >= 1000 ? [formatElapsed(notice.elapsedMs)] : [];
  switch (notice.outcome) {
    case 'summarized':
      return [
        'Earlier turns summarized',
        ...(isPositive(tokensFreed) ? [`~${formatTokenCount(tokensFreed)} tokens freed`] : []),
        ...(isPositive(cleared) ? [`${cleared} ${toolResults(cleared)} cleared`] : []),
        ...elapsed,
      ];
    case 'tool-results-cleared':
      return [
        ...(notice.summaryFailed ? [SUMMARY_FAILED] : []),
        isPositive(cleared) ? `Cleared ${cleared} old ${toolResults(cleared)}` : 'Cleared old tool results',
        ...(isPositive(bytesReclaimed) ? [`~${formatByteCount(bytesReclaimed)} freed`] : []),
        ...elapsed,
      ];
    case 'failed':
      // Never claim history is unchanged: tool results may have been cleared.
      return [SUMMARY_FAILED];
    case 'cancelled':
      return ['Compaction cancelled'];
    case 'unchanged':
      return ['Nothing to compact'];
  }
}

/**
 * True for an `ended` notice a transcript should keep: history changed, or the
 * attempt failed. `started` is live state, and `cancelled` / `unchanged` leave
 * nothing to report, so surfaces clear their live indicator and stay quiet.
 */
export function isReportableCompactionOutcome(
  notice: CompactionNotice,
): notice is Extract<CompactionNotice, { phase: 'ended' }> {
  return notice.phase === 'ended' && notice.outcome !== 'cancelled' && notice.outcome !== 'unchanged';
}

/** The notice event's `text`: all segments joined with ` · `. */
export function formatCompactionNoticeText(notice: CompactionNotice): string {
  return compactionNoticeSegments(notice).join(' · ');
}
