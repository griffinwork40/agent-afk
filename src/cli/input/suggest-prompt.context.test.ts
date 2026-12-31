/**
 * Tests for `src/cli/input/suggest-prompt.context.ts` — the structured context
 * extraction helpers for the empty-prompt suggestion.
 */

import { describe, it, expect } from 'vitest';
import { extractOutcome, buildUserArc } from './suggest-prompt.context.js';
import type { SuggestContext } from './suggest-types.js';

function makeCtx(overrides: Partial<SuggestContext> = {}): SuggestContext {
  return {
    model: 'claude-sonnet-4-5',
    cwd: '/home/user/my-project',
    getHistory: () => [],
    getDropdownTopCandidate: () => null,
    getTranscriptTail: () => '',
    getRecentCommands: () => [],
    llmEnabled: () => true,
    promptSuggestEnabled: () => true,
    ...overrides,
  };
}

describe('extractOutcome', () => {
  it('extracts a **Done** terminal-state block', () => {
    const response = [
      'I investigated the issue and found the root cause.',
      'Here is what I did: edited 3 files, ran tests, all passing.',
      '',
      '**Done**',
      '- Fixed the parser to handle nested brackets',
      '- Tests pass: `pnpm test src/parser.test.ts`',
      '- Uncommitted changes in `src/parser.ts`',
    ].join('\n');
    const outcome = extractOutcome(response);
    expect(outcome).toContain('**Done**');
    expect(outcome).toContain('Fixed the parser');
    expect(outcome).toContain('I investigated the issue');
  });

  it('extracts a **Blocked** terminal-state block', () => {
    const response = [
      'Attempted to deploy but hit a credentials issue.',
      '',
      '**Blocked**',
      '- Missing AWS_SECRET_ACCESS_KEY',
      '- Set the env var and re-run',
    ].join('\n');
    const outcome = extractOutcome(response);
    expect(outcome).toContain('**Blocked**');
    expect(outcome).toContain('AWS_SECRET_ACCESS_KEY');
  });

  it('extracts a **Asking** terminal-state block', () => {
    const response = [
      'I found two possible approaches.',
      '',
      '**Asking**',
      '- Should I use SQLite or PostgreSQL?',
    ].join('\n');
    const outcome = extractOutcome(response);
    expect(outcome).toContain('**Asking**');
    expect(outcome).toContain('SQLite or PostgreSQL');
  });

  it('extracts a **Interrupted** terminal-state block', () => {
    const response = [
      'Working on the migration.',
      '',
      '**Interrupted**',
      '- Was mid-way through the refactor',
    ].join('\n');
    const outcome = extractOutcome(response);
    expect(outcome).toContain('**Interrupted**');
  });

  it('falls back to bounded head and tail excerpts when no terminal state is found', () => {
    const response = `${'BEGIN '.repeat(300)}middle-NOISE `.repeat(500) + ' END';
    const outcome = extractOutcome(response);
    expect(outcome.length).toBeLessThanOrEqual(4_000);
    expect(outcome.startsWith('BEGIN ')).toBe(true);
    expect(outcome.endsWith('END')).toBe(true);
    expect(outcome).toContain(' … ');
  });

  it('returns short responses in full when under budget', () => {
    const response = 'Tests pass, all good.';
    expect(extractOutcome(response)).toBe('Tests pass, all good.');
  });

  it('returns empty string for empty/whitespace input', () => {
    expect(extractOutcome('')).toBe('');
    expect(extractOutcome('   ')).toBe('');
  });

  it('caps a very long terminal-state block at its reserved budget', () => {
    const longBlock = [
      'finding' + 'y'.repeat(4_000),
      '**Done**',
      '- ' + 'x'.repeat(2_000) + 'final constraint',
    ].join('\n');
    const outcome = extractOutcome(longBlock);
    expect(outcome.length).toBeLessThanOrEqual(4_000);
    expect(outcome).toContain('**Done**');
    expect(outcome).toContain('final constraint');
  });

  it('preserves a key finding before a later Done summary within the total budget', () => {
    const keyFinding = 'ROOT CAUSE: the cache key omitted the tenant id.';
    const response = [
      keyFinding,
      ...Array.from({ length: 120 }, (_, i) => `Investigation detail ${i} ` + 'x'.repeat(40)),
      '**Done**',
      'The tenant-scoped cache fix is shipped.',
    ].join('\n');
    const outcome = extractOutcome(response);
    expect(outcome.length).toBeLessThanOrEqual(4_000);
    expect(outcome).toContain(keyFinding);
    expect(outcome).toContain('[final terminal summary]');
    expect(outcome).toContain('The tenant-scoped cache fix is shipped.');
  });

  it('uses the last terminal heading as the final summary after preserving early substance', () => {
    const response = [
      'First attempt failed.',
      '',
      '**Blocked**',
      '- Missing credentials',
      '',
      'Retried with a different approach.',
      '',
      '**Done**',
      '- Fixed the issue',
      '- Tests pass',
    ].join('\n');
    const outcome = extractOutcome(response);
    expect(outcome).toContain('**Blocked**');
    expect(outcome).toContain('Retried with a different approach.');
    expect(outcome.indexOf('**Blocked**')).toBeLessThan(outcome.indexOf('**Done**'));
    expect(outcome).toContain('Fixed the issue');
  });
});

describe('buildUserArc', () => {
  it('returns empty string when getUserArc is not provided', () => {
    const ctx = makeCtx();
    expect(buildUserArc(ctx)).toBe('');
  });

  it('returns empty string for an empty message list', () => {
    const ctx = makeCtx({ getUserArc: () => [] });
    expect(buildUserArc(ctx)).toBe('');
  });

  it('joins the first message and recent messages with arrow separators', () => {
    const ctx = makeCtx({
      getUserArc: () => ['fix the parser', 'run the tests', 'ship it'],
    });
    const arc = buildUserArc(ctx);
    expect(arc).toBe('fix the parser → run the tests');
  });

  it('caps individual messages at 300 characters with head and tail excerpts', () => {
    const longMsg = `${'head-'.repeat(100)}TAIL-TAIL-TAIL`;
    const ctx = makeCtx({ getUserArc: () => ['first request', longMsg, 'latest'] });
    const arc = buildUserArc(ctx);
    const excerpt = arc.split(' → ').slice(-1)[0]!;
    expect(excerpt.length).toBeLessThanOrEqual(300);
    expect(excerpt.startsWith('head-'.repeat(30))).toBe(true);
    expect(excerpt.endsWith('TAIL-TAIL-TAIL')).toBe(true);
    expect(excerpt).toContain(' … ');
  });

  it('preserves the first request and the latest six recent messages chronologically', () => {
    const messages = Array.from({ length: 12 }, (_, i) => `step ${i}`);
    const ctx = makeCtx({ getUserArc: () => messages });
    const arc = buildUserArc(ctx);
    expect(arc.split(' → ')).toEqual([
      'step 0',
      'step 5',
      'step 6',
      'step 7',
      'step 8',
      'step 9',
      'step 10',
    ]);
    expect(arc).not.toContain('step 11');
  });

  it('respects the total 2,000-character arc budget while preserving the first request', () => {
    const messages = Array.from(
      { length: 20 },
      (_, i) => `m${i} ${'x'.repeat(290)}`,
    );
    const ctx = makeCtx({ getUserArc: () => messages });
    const arc = buildUserArc(ctx);
    expect(arc.length).toBeLessThanOrEqual(2_000);
    expect(arc.startsWith('m0 ')).toBe(true);
    expect(arc.split(' → ').length).toBeLessThanOrEqual(8);
  });
});
