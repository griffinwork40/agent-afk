import { describe, expect, it } from 'vitest';
import {
  classifyCompactionResult,
  compactionNoticeSegments,
  formatCompactionNoticeText,
  isReportableCompactionOutcome,
  type CompactionNotice,
  type CompactionOutcome,
} from './compaction-notice.js';
import type { ProviderCompactResult } from './provider.js';

type Ended = Extract<CompactionNotice, { phase: 'ended' }>;

const result = (over: Partial<ProviderCompactResult>): ProviderCompactResult =>
  ({ compacted: false, messagesBefore: 8, messagesAfter: 8, ...over });
const ended = (outcome: CompactionOutcome, over: Partial<Ended> = {}): Ended =>
  ({ phase: 'ended', trigger: 'token_threshold', elapsedMs: 6_400, outcome, ...over });

describe('classifyCompactionResult', () => {
  it('maps a summary, carrying tool-result counts and no reason', () => {
    expect(classifyCompactionResult(result({
      compacted: true, tokensSavedEstimate: 31_000,
      microcompaction: { blocksCleared: 12, bytesReclaimed: 184_320, firstClearedIndex: 3 },
    }), 'token_threshold', 6_000)).toEqual({
      phase: 'ended', trigger: 'token_threshold', elapsedMs: 6_000, outcome: 'summarized',
      tokensFreed: 31_000, toolResultsCleared: 12, bytesReclaimed: 184_320,
    });
  });

  it('omits zero counts', () => {
    expect(classifyCompactionResult(result({
      compacted: true, tokensSavedEstimate: 0, microcompaction: { blocksCleared: 0, bytesReclaimed: 0 },
    }), 'manual', 5)).toEqual({ phase: 'ended', trigger: 'manual', elapsedMs: 5, outcome: 'summarized' });
  });

  it('maps a tool-results-only pass without exposing the internal reason', () => {
    expect(classifyCompactionResult(result({
      reason: 'microcompacted', microcompaction: { blocksCleared: 1, bytesReclaimed: 5_000 },
    }), 'token_threshold', 10)).toEqual({
      phase: 'ended', trigger: 'token_threshold', elapsedMs: 10, outcome: 'tool-results-cleared',
      toolResultsCleared: 1, bytesReclaimed: 5_000,
    });
  });

  it('keeps a failed summary visible when the same pass cleared tool results', () => {
    expect(classifyCompactionResult(result({
      reason: 'microcompacted', summaryFailure: 'summarization-failed: 503',
      microcompaction: { blocksCleared: 2, bytesReclaimed: 5_000 },
    }), 'token_threshold', 10)).toEqual({
      phase: 'ended', trigger: 'token_threshold', elapsedMs: 10, outcome: 'tool-results-cleared',
      toolResultsCleared: 2, bytesReclaimed: 5_000, summaryFailed: true, reason: 'summarization-failed: 503',
    });
  });

  it.each([
    ['aborted', 'cancelled'],
    ['history-too-short', 'unchanged'],
    ['nothing-to-summarize', 'unchanged'],
    ['not-supported', 'unchanged'],
    ['session-closed', 'unchanged'],
    ['session-busy', 'unchanged'],
    ['turn-in-flight', 'unchanged'],
    ['summarization-failed: 503', 'failed'],
    ['empty-summary', 'failed'],
    ['responses-compaction-unavailable', 'unchanged'],
    ['no-usable-auth', 'failed'],
    ['some-future-reason', 'failed'],
  ])('maps %s to %s and keeps the raw reason', (reason, outcome) => {
    expect(classifyCompactionResult(result({ reason }), 'token_threshold', 1)).toEqual({
      phase: 'ended', trigger: 'token_threshold', elapsedMs: 1, outcome, reason,
    });
  });
});

describe('compactionNoticeSegments', () => {
  it.each<[string, CompactionNotice, string[]]>([
    ['started', { phase: 'started', trigger: 'token_threshold', startedAt: 1 }, ['Compacting earlier turns…']],
    ['full summary', ended('summarized', { tokensFreed: 31_200, toolResultsCleared: 12, bytesReclaimed: 9 }),
      ['Earlier turns summarized', '~31k tokens freed', '12 tool results cleared', '6s']],
    ['summary, one tool result', ended('summarized', { toolResultsCleared: 1 }),
      ['Earlier turns summarized', '1 tool result cleared', '6s']],
    ['summary without numbers', ended('summarized', { elapsedMs: 999 }), ['Earlier turns summarized']],
    ['one second', ended('summarized', { elapsedMs: 1_000 }), ['Earlier turns summarized', '1s']],
    ['over a minute', ended('summarized', { elapsedMs: 65_000 }), ['Earlier turns summarized', '1m 5s']],
    ['whole minutes', ended('summarized', { elapsedMs: 120_000 }), ['Earlier turns summarized', '2m']],
    ['tool results', ended('tool-results-cleared', { toolResultsCleared: 12, bytesReclaimed: 184_320 }),
      ['Cleared 12 old tool results', '~180 KB freed', '6s']],
    ['one tool result', ended('tool-results-cleared', { toolResultsCleared: 1, elapsedMs: 3 }),
      ['Cleared 1 old tool result']],
    ['tool results, no count', ended('tool-results-cleared', { elapsedMs: 3 }), ['Cleared old tool results']],
    ['tool results after a failed summary',
      ended('tool-results-cleared', { toolResultsCleared: 2, bytesReclaimed: 2_048, summaryFailed: true, reason: 'raw' }),
      ["Couldn't summarize earlier turns", 'Cleared 2 old tool results', '~2 KB freed', '6s']],
    ['failed', ended('failed', { reason: 'summarization-failed: x' }), ["Couldn't summarize earlier turns"]],
    ['cancelled', ended('cancelled'), ['Compaction cancelled']],
    ['unchanged', ended('unchanged'), ['Nothing to compact']],
  ])('%s', (_name, notice, segments) => {
    expect(compactionNoticeSegments(notice)).toEqual(segments);
  });

  it.each([[850, '~850 tokens freed'], [999_600, '~1m tokens freed'], [1_240_000, '~1.2m tokens freed']])(
    'formats %i tokens', (tokensFreed, text) => {
      expect(compactionNoticeSegments(ended('summarized', { tokensFreed }))[1]).toBe(text);
    });

  it.each([[512, '~512 B freed'], [1_048_400, '~1 MB freed'], [1_572_864, '~1.5 MB freed']])(
    'formats %i bytes', (bytesReclaimed, text) => {
      expect(compactionNoticeSegments(ended('tool-results-cleared', { bytesReclaimed }))[1]).toBe(text);
    });
});

it('formatCompactionNoticeText joins the segments', () => {
  expect(formatCompactionNoticeText(ended('summarized', { tokensFreed: 31_000, toolResultsCleared: 12 })))
    .toBe('Earlier turns summarized · ~31k tokens freed · 12 tool results cleared · 6s');
});

describe('isReportableCompactionOutcome', () => {
  it('is false for the live started state', () => {
    expect(isReportableCompactionOutcome({ phase: 'started', trigger: 'token_threshold', startedAt: 1 })).toBe(false);
  });

  it.each([
    ['summarized', true], ['tool-results-cleared', true], ['failed', true],
    ['cancelled', false], ['unchanged', false],
  ] as const)('%s -> %s', (outcome, expected) => {
    expect(isReportableCompactionOutcome(ended(outcome))).toBe(expected);
  });
});
