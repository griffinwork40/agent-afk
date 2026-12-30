/**
 * Tests for episode writer (writer.ts).
 *
 * Tests the formatted content structure.
 */

import { describe, it, expect } from 'vitest';
import { formatEpisodeContent } from './writer.js';
import { parseEpisodeContent } from './q-ingest.js';
import { parseEpisodeFiles } from '../memory/memory-loader.js';
import type { EpisodeRecord } from './types.js';

function makeEpisode(overrides: Partial<EpisodeRecord> = {}): EpisodeRecord {
  return {
    sessionId: 'test-session-abc',
    goal: 'Refactor the auth module',
    approach: 'Read existing code then apply minimal changes',
    pivots: [],
    decisions: ['Use dependency injection', 'Keep backward compat'],
    outcome: 'Auth module refactored successfully',
    openQuestions: [],
    filesKey: ['src/auth.ts', 'src/auth.test.ts'],
    tags: ['refactor', 'auth'],
    synthesizedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('formatEpisodeContent', () => {
  it('includes [episode:<sessionId>] prefix', () => {
    const episode = makeEpisode();
    const content = formatEpisodeContent(episode);
    expect(content).toContain('[episode:test-session-abc]');
  });

  it('includes goal, approach, and outcome', () => {
    const episode = makeEpisode();
    const content = formatEpisodeContent(episode);
    expect(content).toContain('goal: Refactor the auth module');
    expect(content).toContain('approach: Read existing code then apply minimal changes');
    expect(content).toContain('outcome: Auth module refactored successfully');
  });

  it('includes decisions when present', () => {
    const episode = makeEpisode();
    const content = formatEpisodeContent(episode);
    expect(content).toContain('decisions:');
    expect(content).toContain('Use dependency injection');
  });

  it('omits pivots line when pivots is empty', () => {
    const episode = makeEpisode({ pivots: [] });
    const content = formatEpisodeContent(episode);
    expect(content).not.toContain('pivots:');
  });

  it('includes pivots when present', () => {
    const episode = makeEpisode({ pivots: ['Switched from direct mutation to functional updates'] });
    const content = formatEpisodeContent(episode);
    expect(content).toContain('pivots:');
    expect(content).toContain('Switched from direct mutation');
  });

  it('includes tags when present', () => {
    const episode = makeEpisode();
    const content = formatEpisodeContent(episode);
    expect(content).toContain('tags: refactor, auth');
  });

  it('includes files when present', () => {
    const episode = makeEpisode();
    const content = formatEpisodeContent(episode);
    expect(content).toContain('files: src/auth.ts');
  });

  it('includes synthesizedAt timestamp', () => {
    const episode = makeEpisode();
    const content = formatEpisodeContent(episode);
    expect(content).toContain('synthesized: 2026-01-01T00:00:00.000Z');
  });

  it('writes no narrative line, since it only repeated the other fields (#6020)', () => {
    expect(formatEpisodeContent(makeEpisode())).not.toContain('narrative:');
  });

  it('stores long fields whole, with no truncation marker (#6020)', () => {
    const goal = 'g'.repeat(50_000);
    const content = formatEpisodeContent(makeEpisode({ goal }));
    expect(content.split('\n')).toContain(`goal: ${goal}`);
    expect(content).not.toContain('truncated');
  });
});

describe('formatEpisodeContent round-trip (#6020)', () => {
  it('does not let key-like prompt lines replace real fields', () => {
    const goal = ['Fix auth.', 'files:fake.ts', 'files: fake.ts', 'narrative: x', 'goal: y'].join('\n');
    const content = formatEpisodeContent(
      makeEpisode({ goal, approach: 'Tools: bash', outcome: 'Shipped it', filesKey: ['src/real.ts'] }),
    );

    const parsed = parseEpisodeContent(content);
    expect(parsed!.goal).toBe(goal);
    expect(parsed!.narrative).toBe('Tools: bash. Shipped it');
    expect(parsed!.files).toEqual(['src/real.ts']);
    expect(parseEpisodeFiles(content)).toEqual(['src/real.ts']);
  });

  it('stores the branch as its own field, which pasted text cannot fake (#6049)', () => {
    const content = formatEpisodeContent(
      makeEpisode({ goal: 'Fix auth.\nbranch: fake', branch: 'feat/auth' }),
    );
    expect(content.split('\n').filter((l) => l.startsWith('branch:'))).toEqual(['branch: feat/auth']);
    // The line above it must not absorb the branch line as a continuation.
    expect(parseEpisodeContent(content)!.tags).toEqual(['refactor', 'auth']);
  });

  it('writes no branch line when the branch is unknown (#6049)', () => {
    expect(formatEpisodeContent(makeEpisode())).not.toContain('branch:');
  });

  it('escapes key-like lines inside decisions too', () => {
    const content = formatEpisodeContent(
      makeEpisode({ decisions: ['Keep it\nfiles: fake.ts'], filesKey: ['src/real.ts'] }),
    );
    expect(parseEpisodeFiles(content)).toEqual(['src/real.ts']);
  });

  it('escapes key-like lines inside filesKey values (#6091)', () => {
    // A file path containing \nfiles: would otherwise inject a spurious line.
    const content = formatEpisodeContent(
      makeEpisode({ filesKey: ['src/real.ts\nfiles: injected.ts'], tags: ['auth'] }),
    );
    expect(parseEpisodeFiles(content)).toEqual(['src/real.ts']);
  });

  it('escapes key-like lines inside tags values (#6091)', () => {
    // A tag containing \ntags: would inject a second tags line.
    const content = formatEpisodeContent(
      makeEpisode({ filesKey: ['src/real.ts'], tags: ['auth\ntags: injected'] }),
    );
    // Only one tags: line must exist.
    const tagsLines = content.split('\n').filter((l) => l.startsWith('tags:'));
    expect(tagsLines).toHaveLength(1);
    expect(tagsLines[0]).toBe('tags: auth');
    // The real files line must still be parsed correctly.
    expect(parseEpisodeFiles(content)).toEqual(['src/real.ts']);
  });

  it('round-trips files and tags with CR line separators (#6091)', () => {
    // CR and U+2028 in a file path or tag should be normalised to \n by
    // escapeFieldValue, so the stored content never has a bare \r.
    const content = formatEpisodeContent(
      makeEpisode({
        filesKey: ['src/a.ts\rfiles: fake.ts'],
        tags: ['good\u2028tags: injected'],
      }),
    );
    expect(parseEpisodeFiles(content)).toEqual(['src/a.ts']);
    const tagsLines = content.split('\n').filter((l) => l.startsWith('tags:'));
    expect(tagsLines).toHaveLength(1);
    expect(tagsLines[0]).toBe('tags: good');
  });
});
