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

vi.mock('../../../agent/memory/memory-loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../agent/memory/memory-loader.js')>()),
  scoredEpisodes: () => [episode(1, 'x'.repeat(30_000)), episode(2, 'small')],
  getCurrentBranch: () => 'main',
  getRecentlyModifiedFiles: () => [],
}));

import { recallCmd } from './recall.js';

describe('/recall', () => {
  it('marks an oversized episode as skipped and does not count it (#6020)', async () => {
    const lines: string[] = [];
    const push = (s = ''): void => { lines.push(s); };
    const ctx = {
      stats: { cwd: process.cwd() },
      out: { line: push, info: push, warn: push, error: push },
    } as unknown as Parameters<typeof recallCmd.handler>[0];

    await recallCmd.handler(ctx, '');

    expect(lines.find((l) => l.includes('[1]'))).toContain('too large, skipped');
    expect(lines.find((l) => l.includes('[2]'))).toContain('would inject');
    expect(lines.some((l) => l.includes('1 episode(s) would be injected'))).toBe(true);
  });
});
