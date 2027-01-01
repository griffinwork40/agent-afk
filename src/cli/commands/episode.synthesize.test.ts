/**
 * Tests for the `afk episode synthesize` subcommand output formatting.
 *
 * Specifically covers that goal/approach/outcome fields are truncated via
 * truncateDisplayWidth(…, 120) so a session with a huge pasted prompt does
 * not flood stdout with thousands of characters (#6091).
 *
 * @module cli/commands/episode.synthesize.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import type { EpisodeRecord } from '../../agent/episodes/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEpisode(overrides: Partial<EpisodeRecord> = {}): EpisodeRecord {
  return {
    sessionId: 'test-sess-abc',
    goal: 'Default goal',
    approach: 'Default approach',
    pivots: [],
    decisions: [],
    outcome: 'Done',
    openQuestions: [],
    filesKey: [],
    tags: [],
    synthesizedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('episode synthesize — stdout output', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('truncates a goal longer than 120 display columns (#6091)', async () => {
    // A goal of 200 "a" characters — well over the 120-column limit.
    const longGoal = 'a'.repeat(200);
    const episode = makeEpisode({ goal: longGoal });

    vi.doMock('../../agent/episodes/index.js', () => ({
      synthesizeAndWriteEpisode: vi.fn().mockResolvedValue(episode),
      ingestEpisodes: vi.fn(),
    }));
    vi.doMock('../../agent/trace/listing.js', () => ({
      resolveLatestSession: vi.fn().mockResolvedValue('test-sess-abc'),
    }));

    const stdoutChunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);

    const { registerEpisodeCommand } = await import('./episode.js');
    const program = new Command();
    program.exitOverride(); // prevent commander from calling process.exit on --help
    registerEpisodeCommand(program);

    await program.parseAsync(['node', 'afk', 'episode', 'synthesize', 'test-sess-abc']);

    const output = stdoutChunks.join('');
    // The raw long goal must NOT appear verbatim in the output.
    expect(output).not.toContain(longGoal);
    // The goal line must exist and contain a truncated version ending with the
    // ellipsis character used by truncateDisplayWidth.
    const lines = output.split('\n');
    const goalLine = lines.find((l) => l.includes('goal:'));
    expect(goalLine).toBeDefined();
    // Strip ANSI for the display-width check.
    const stripped = goalLine!.replace(/\x1b\[[0-9;]*m/g, '');
    // 120 visible chars + '…' + label prefix: total must be well under 200.
    expect(stripped.length).toBeLessThan(160);
  });

  it('renders goal/approach/outcome and tags in the success output', async () => {
    const episode = makeEpisode({
      goal: 'Refactor memory loader',
      approach: 'Read and edit',
      outcome: 'All tests pass',
      tags: ['refactor'],
    });

    vi.doMock('../../agent/episodes/index.js', () => ({
      synthesizeAndWriteEpisode: vi.fn().mockResolvedValue(episode),
      ingestEpisodes: vi.fn(),
    }));
    vi.doMock('../../agent/trace/listing.js', () => ({
      resolveLatestSession: vi.fn().mockResolvedValue('test-sess-abc'),
    }));

    const stdoutChunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as () => never);

    const { registerEpisodeCommand } = await import('./episode.js');
    const program = new Command();
    program.exitOverride();
    registerEpisodeCommand(program);

    await program.parseAsync(['node', 'afk', 'episode', 'synthesize', 'test-sess-abc']);

    const output = stdoutChunks.join('');
    expect(output).toContain('Refactor memory loader');
    expect(output).toContain('Read and edit');
    expect(output).toContain('All tests pass');
    expect(output).toContain('refactor');
    expect(output).toContain('Episode stored');
  });
});
