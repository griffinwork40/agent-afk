/**
 * Episode recall relevance (#6049): which branch and file overlaps count.
 *
 * Episodes here go through the production path (session-meta sidecar, facet
 * bridge, writer) rather than hand-written content, so a field that scoring
 * reads but the writer never stores fails these tests.
 *
 * @module agent/memory/memory-loader.branch-match.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import type { SessionFacet } from '../facets/schema.js';

const facetOverrides = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('../facets/store.js', () => ({
  getOrDeriveFacet: (sessionId: string) =>
    ({
      session_id: sessionId,
      source: 'cli',
      underlying_goal: 'Fix the widget',
      primary_success: 'Widget fixed',
      skills: [],
      commands: [],
      tool_counts: {},
      goal_categories: {},
      decisions: [],
      evidence_pointers: [],
      ...facetOverrides.current,
    }) as unknown as SessionFacet,
}));

import { buildEpisodeFromFacet } from '../episodes/facet-bridge.js';
import { writeEpisode } from '../episodes/writer.js';
import { captureGitHead, writeSessionMeta } from '../session/session-meta.js';
import { MemoryStore } from './memory-store.js';
import { scoredEpisodes, selectEpisodesForInjection } from './memory-loader.js';
import { makeTmpGitRepo, runGit } from '../../__test-utils__/tmp-git-repo.js';
import { rmSyncRetry } from '../../__test-utils__/rm-sync-retry.js';

let tmpDir: string;
let store: MemoryStore;
let seq = 0;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'afk-branch-match-'));
  store = new MemoryStore(tmpDir);
  facetOverrides.current = {};
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSyncRetry(tmpDir);
});

/** Synthesize an episode for a session, optionally started in `startedIn`. */
async function synthesize(
  facet: { goal?: string; files?: string[] } = {},
  startedIn?: string,
): Promise<void> {
  const sessionId = `branch-match-${Date.now()}-${seq++}`;
  if (startedIn !== undefined) {
    await writeSessionMeta({
      v: 1,
      sessionId,
      model: 'test-model',
      cwd: startedIn,
      gitHead: captureGitHead(startedIn),
    });
  }
  await synthesizeFrom(sessionId, facet);
}

async function synthesizeFrom(
  sessionId: string,
  facet: { goal?: string; files?: string[] } = {},
): Promise<void> {
  facetOverrides.current = {
    ...(facet.goal !== undefined ? { underlying_goal: facet.goal } : {}),
    ...(facet.files !== undefined ? { evidence_pointers: facet.files } : {}),
  };
  await writeEpisode(buildEpisodeFromFacet(sessionId)!, tmpDir);
}

/** Score of the one episode that is not filler, and how many would be injected. */
function recallFrom(cwd: string): { score: number; injected: number } {
  const all = scoredEpisodes(tmpDir, cwd, store);
  const target = all.filter(({ ep }) => !ep.content.includes('goal: Filler'));
  expect(target).toHaveLength(1);
  return { score: target[0]!.score, injected: selectEpisodesForInjection(all).episodes.length };
}

/** Point origin/<branch>, and origin/HEAD, at the current commit. */
function setOriginDefault(repo: string, branch: string): void {
  runGit(repo, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  runGit(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`);
}

/** Add files that differ from origin/main. */
function modifyFiles(repo: string, files: string[]): void {
  setOriginDefault(repo, 'main');
  for (const f of files) {
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    writeFileSync(join(repo, f), 'changed\n');
  }
  runGit(repo, 'add', '--', ...files);
}

describe('branch match', () => {
  it('recalls an episode on the feature branch its session started on', async () => {
    const repo = makeTmpGitRepo(tmpDir, 'feat/widget');
    await synthesize({}, repo);
    expect(recallFrom(repo)).toEqual({ score: expect.closeTo(3, 2), injected: 1 });
  });

  it('compares the whole branch name', async () => {
    const repo = makeTmpGitRepo(tmpDir, 'feat/widget');
    await synthesize({}, repo);
    runGit(repo, 'switch', '-c', 'feat/widget-2');
    expect(recallFrom(repo).score).toBe(0);
    runGit(repo, 'switch', '-c', 'widget');
    expect(recallFrom(repo).score).toBe(0);
  });

  it.each(['main', 'master'])('adds nothing on %s, even with no remote to detect it', async (name) => {
    const repo = makeTmpGitRepo(tmpDir, name);
    await synthesize({ goal: `rebase onto ${name}` }, repo);
    expect(store.getEpisodes()[0]!.content).toContain(`\nbranch: ${name}\n`);
    expect(recallFrom(repo)).toEqual({ score: 0, injected: 0 });
  });

  it('adds nothing on a default branch with another name, detected from origin/HEAD', async () => {
    const repo = makeTmpGitRepo(tmpDir, 'develop');
    await synthesize({}, repo);
    // Without a remote, develop is an ordinary branch.
    expect(recallFrom(repo).score).toBeGreaterThan(0);
    setOriginDefault(repo, 'develop');
    expect(recallFrom(repo)).toEqual({ score: 0, injected: 0 });
  });

  it('ignores the branch name in free text, including a pasted field line', async () => {
    const repo = makeTmpGitRepo(tmpDir, 'feat/widget');
    await synthesize({ goal: 'Continue feat/widget please\nbranch: feat/widget' });
    expect(recallFrom(repo)).toEqual({ score: 0, injected: 0 });
  });
});

describe('writeEpisode', () => {
  it('closes the store it opens, so no database handle leaks', async () => {
    const close = vi.spyOn(MemoryStore.prototype, 'close');
    await synthesize();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the store when the write throws', async () => {
    const close = vi.spyOn(MemoryStore.prototype, 'close');
    vi.spyOn(MemoryStore.prototype, 'storeEpisodeFact').mockImplementation(() => {
      throw new Error('write failed');
    });
    await expect(synthesize()).rejects.toThrow('write failed');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('late synthesis (backfill)', () => {
  it('stores the branch from session start, not the one checked out now', async () => {
    const repo = makeTmpGitRepo(tmpDir, 'feat/then');
    const sessionId = `branch-match-late-${Date.now()}`;
    await writeSessionMeta({ v: 1, sessionId, model: 'm', cwd: repo, gitHead: captureGitHead(repo) });
    runGit(repo, 'switch', '-c', 'feat/now');
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    await synthesizeFrom(sessionId);
    expect(store.getEpisodes()[0]!.content).toContain('\nbranch: feat/then\n');
  });

  it.each([
    ['no git head was recorded', undefined],
    ['the session started on a detached HEAD', { branch: null, headSha: 'a'.repeat(40), capturedAt: 1 }],
  ])('stores no branch when %s', async (_label, gitHead) => {
    const repo = makeTmpGitRepo(tmpDir, 'feat/now');
    const sessionId = `branch-match-unknown-${Date.now()}-${seq++}`;
    await writeSessionMeta({ v: 1, sessionId, model: 'm', cwd: repo, gitHead });
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    await synthesizeFrom(sessionId);
    expect(store.getEpisodes()[0]!.content).not.toContain('branch:');
    expect(recallFrom(repo).score).toBe(0);
  });
});

describe('generic file names', () => {
  // Unrelated episodes, so the files under test stay below the high-frequency
  // threshold. Otherwise that filter alone would zero every score here.
  beforeEach(async () => {
    for (let i = 0; i < 9; i++) {
      await synthesize({ goal: `Filler ${i}`, files: [`/work/filler${i}/only-here-${i}.ts`] });
    }
  });

  const GENERIC = ['README.md', 'CHANGELOG.md', 'skills/ship/SKILL.md', 'package.json'];

  it.each([
    ['the name', GENERIC.map((f) => `/work/other-project/${f}`)],
    ['the whole path', GENERIC],
  ])('cannot cause an injection when they match by %s', async (_label, files) => {
    const repo = makeTmpGitRepo(tmpDir, 'feat/docs');
    modifyFiles(repo, GENERIC);
    await synthesize({ files });
    expect(recallFrom(repo)).toEqual({ score: 0, injected: 0 });
  });

  it('do not hide a specific file in the same episode', async () => {
    const repo = makeTmpGitRepo(tmpDir, 'feat/docs');
    modifyFiles(repo, ['README.md', 'src/widget-frame.ts']);
    await synthesize({ files: ['/work/repo/README.md', '/work/repo/src/widget-frame.ts'] });
    expect(recallFrom(repo)).toEqual({ score: expect.closeTo(1, 2), injected: 1 });
  });
});
