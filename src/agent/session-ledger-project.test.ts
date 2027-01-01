/**
 * Tests for `projectOutputEvent` — durable model-fallback and compaction notices,
 * plus the notice kinds intentionally skipped.
 */

import { describe, it, expect } from 'vitest';
import { projectOutputEvent } from './session-ledger-project.js';
import { formatCompactionNoticeText, type CompactionNotice } from './compaction-notice.js';
import type { OutputEvent } from './types/session-types.js';

function makeFallbackNotice(overrides?: Partial<Extract<OutputEvent, { type: 'notice' }>>): OutputEvent {
  return {
    type: 'notice',
    text: 'opus hit its usage limit. Continuing on sonnet.',
    kind: 'model-fallback',
    fallback: { from: 'opus', to: 'sonnet', reason: 'usage-limit' },
    ...overrides,
  };
}

describe('projectOutputEvent — model-fallback notice', () => {
  it('persists a model-fallback notice with fallback payload as model_fallback record', () => {
    const result = projectOutputEvent(makeFallbackNotice());
    expect(result).toEqual({
      kind: 'model_fallback',
      from: 'opus',
      to: 'sonnet',
      reason: 'usage-limit',
      text: 'opus hit its usage limit. Continuing on sonnet.',
    });
  });

  it('persists credit-exhausted reason', () => {
    const event = makeFallbackNotice({
      fallback: { from: 'opus', to: 'haiku', reason: 'credit-exhausted' },
    });
    const result = projectOutputEvent(event);
    expect(result).toMatchObject({ kind: 'model_fallback', reason: 'credit-exhausted' });
  });

  it('skips a model-fallback notice that lacks the fallback payload', () => {
    // A model-fallback notice without the fallback field should not be persisted.
    const event: OutputEvent = {
      type: 'notice',
      text: 'some fallback text',
      kind: 'model-fallback',
      // fallback intentionally absent
    };
    expect(projectOutputEvent(event)).toBeNull();
  });

  it('skips truncation notices', () => {
    const event: OutputEvent = { type: 'notice', text: 'truncated', kind: 'truncation' };
    expect(projectOutputEvent(event)).toBeNull();
  });

  it('skips refusal notices', () => {
    const event: OutputEvent = { type: 'notice', text: 'refused', kind: 'refusal' };
    expect(projectOutputEvent(event)).toBeNull();
  });

  it('skips fast-tier notices', () => {
    const event: OutputEvent = { type: 'notice', text: 'fast tier', kind: 'fast-tier' };
    expect(projectOutputEvent(event)).toBeNull();
  });

});

const makeCompactionNotice = (compaction: CompactionNotice): OutputEvent => ({
  type: 'notice', kind: 'compaction', text: formatCompactionNoticeText(compaction), compaction,
});

const ended = { phase: 'ended', trigger: 'token_threshold', elapsedMs: 6000 } as const;

describe('projectOutputEvent — compaction notice', () => {
  it('persists summarized with a flat payload and the operator-facing copy', () => {
    const event = makeCompactionNotice({ ...ended, outcome: 'summarized', tokensFreed: 31_000 });
    expect(projectOutputEvent(event)).toStrictEqual({
      kind: 'compaction', trigger: 'token_threshold', elapsedMs: 6000, outcome: 'summarized',
      tokensFreed: 31_000, text: 'Earlier turns summarized · ~31k tokens freed · 6s',
    });
  });

  it('persists tool-result details for tool-results-cleared', () => {
    const event = makeCompactionNotice({ ...ended, outcome: 'tool-results-cleared', toolResultsCleared: 3, bytesReclaimed: 2048 });
    expect(projectOutputEvent(event)).toStrictEqual({
      kind: 'compaction', trigger: 'token_threshold', elapsedMs: 6000, outcome: 'tool-results-cleared',
      toolResultsCleared: 3, bytesReclaimed: 2048, text: 'Cleared 3 old tool results · ~2 KB freed · 6s',
    });
  });

  it('persists a failed summary in the copy when tool results were cleared, without the raw diagnostic', () => {
    const event = makeCompactionNotice({
      ...ended, outcome: 'tool-results-cleared', toolResultsCleared: 3, summaryFailed: true, reason: 'raw provider diagnostic',
    });
    expect(projectOutputEvent(event)).toStrictEqual({
      kind: 'compaction', trigger: 'token_threshold', elapsedMs: 6000, outcome: 'tool-results-cleared',
      toolResultsCleared: 3, text: "Couldn't summarize earlier turns · Cleared 3 old tool results · 6s",
    });
  });

  it('persists failed without raw provider diagnostics', () => {
    const event = makeCompactionNotice({ ...ended, elapsedMs: 0, outcome: 'failed', reason: 'raw provider diagnostic' });
    expect(projectOutputEvent(event)).toStrictEqual({
      kind: 'compaction', trigger: 'token_threshold', elapsedMs: 0, outcome: 'failed',
      text: "Couldn't summarize earlier turns",
    });
  });

  it('skips started and notices missing the typed payload', () => {
    expect(projectOutputEvent(makeCompactionNotice({ phase: 'started', trigger: 'token_threshold', startedAt: 1 }))).toBeNull();
    expect(projectOutputEvent({ type: 'notice', kind: 'compaction', text: 'not enough information' })).toBeNull();
  });

  it.each(['cancelled', 'unchanged'] as const)('skips %s', (outcome) => {
    expect(projectOutputEvent(makeCompactionNotice({ ...ended, outcome }))).toBeNull();
  });
});
