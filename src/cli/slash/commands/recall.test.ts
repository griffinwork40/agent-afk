/**
 * /recall must label episodes the way injectEpisodeRecall would treat them.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Fact } from '../../../agent/memory/types.js';

const episode = (id: number, body: string): { ep: Fact; score: number } => ({
  ep: {
    id,
    content: `[episode:s${id}]\ngoal: ${body}`,
    created_at: '2026-01-01T00:00:00.000Z',
  } as Fact,
  score: 3,
});

// Mutable slot so individual tests can override the episode list.
let mockEpisodes: ReturnType<typeof episode>[] = [];

vi.mock('../../../agent/memory/memory-loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../agent/memory/memory-loader.js')>()),
  scoredEpisodes: () => mockEpisodes,
  getCurrentBranch: () => 'main',
  getRecentlyModifiedFiles: () => [],
}));

import { recallCmd } from './recall.js';

function makeCtx(): Parameters<typeof recallCmd.handler>[0] {
  const lines: string[] = [];
  const push = (s = ''): void => { lines.push(s); };
  return Object.assign(
    { stats: { cwd: process.cwd() }, out: { line: push, info: push, warn: push, error: push } },
    { _lines: lines },
  ) as unknown as Parameters<typeof recallCmd.handler>[0];
}

describe('/recall', () => {
  it('marks an oversized episode as skipped and does not count it (#6020)', async () => {
    mockEpisodes = [episode(1, 'x'.repeat(30_000)), episode(2, 'small')];
    const ctx = makeCtx();
    const lines = (ctx as unknown as { _lines: string[] })._lines;

    await recallCmd.handler(ctx, '');

    expect(lines.find((l) => l.includes('[1]'))).toContain('too large, skipped');
    expect(lines.find((l) => l.includes('[2]'))).toContain('would inject');
    expect(lines.some((l) => l.includes('1 episode(s) would be injected'))).toBe(true);
  });

  it('counts only what fits the combined token budget (#6020)', async () => {
    // Each fits alone (~2,300 tokens); three exceed the 6,000-token budget.
    mockEpisodes = [10, 11, 12].map((id) => episode(id, 'B'.repeat(8_000)));
    const ctx = makeCtx();
    const lines = (ctx as unknown as { _lines: string[] })._lines;

    await recallCmd.handler(ctx, '');

    expect(lines.some((l) => l.includes('2 episode(s) would be injected'))).toBe(true);
    expect(lines.find((l) => l.includes('[3]'))).toContain('above cap');
  });

  it('shortens very long lines with a visible marker (#6020)', async () => {
    mockEpisodes = [episode(1, 'x'.repeat(5_000))];
    const ctx = makeCtx();
    const lines = (ctx as unknown as { _lines: string[] })._lines;

    await recallCmd.handler(ctx, '');

    const goalLine = lines.find((l) => l.includes('goal: '))!;
    expect(goalLine).toContain('…');
    expect(goalLine).not.toContain('x'.repeat(200));
  });
});
