import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkPluginStaleness,
  checkStaleWorktrees,
  createAdvisoryNotices,
  findRepoRoot,
  PLUGIN_STALE_AGE_MS,
  WORKTREE_STALE_AGE_MS,
} from './advisories.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'afk-advisories-')); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function writePluginIndex(entries: Record<string, { updatedAt: string; lastCheckedAt?: string; sourceType?: string; enabled?: boolean }>): string {
  const plugins = Object.fromEntries(Object.entries(entries).map(([name, e]) => [name, {
    source: `owner/${name}`, sourceType: e.sourceType ?? 'github', ref: 'v1.0.0', commit: 'abc',
    enabled: e.enabled ?? true, installedAt: e.updatedAt, updatedAt: e.updatedAt,
    ...(e.lastCheckedAt !== undefined ? { lastCheckedAt: e.lastCheckedAt } : {}),
  }]));
  const path = join(dir, 'index.json');
  writeFileSync(path, JSON.stringify({ version: 2, plugins, marketplaces: {} }));
  return path;
}

function makeRepoWithWorktrees(ages: number[]): string {
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  ages.forEach((age, i) => {
    const wt = join(repo, '.afk-worktrees', `wt-${i}`);
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.afk-worktree-meta.json'), JSON.stringify({ createdAt: new Date(NOW - age).toISOString() }));
  });
  return repo;
}

describe('checkPluginStaleness', () => {
  it('flags an enabled remote plugin not updated in 14+ days', () => {
    const old = new Date(NOW - PLUGIN_STALE_AGE_MS - 1).toISOString();
    expect(checkPluginStaleness(NOW, writePluginIndex({ p: { updatedAt: old } }))).toContain('afk plugin update');
  });

  it('ignores fresh, disabled, and local plugins', () => {
    const old = new Date(NOW - PLUGIN_STALE_AGE_MS - 1).toISOString();
    const fresh = new Date(NOW - 1000).toISOString();
    const path = writePluginIndex({
      fresh: { updatedAt: fresh },
      disabled: { updatedAt: old, enabled: false },
      local: { updatedAt: old, sourceType: 'local' },
    });
    expect(checkPluginStaleness(NOW, path)).toBeNull();
  });

  it('returns null when no index exists', () => {
    expect(checkPluginStaleness(NOW, join(dir, 'missing.json'))).toBeNull();
  });

  it('uses lastCheckedAt over updatedAt when present', () => {
    const old = new Date(NOW - PLUGIN_STALE_AGE_MS - 1).toISOString();
    const fresh = new Date(NOW - 1000).toISOString();
    // updatedAt is stale but lastCheckedAt is fresh — should NOT fire the advisory.
    const path = writePluginIndex({ p: { updatedAt: old, lastCheckedAt: fresh } });
    expect(checkPluginStaleness(NOW, path)).toBeNull();
  });
});

describe('checkStaleWorktrees', () => {
  const old = WORKTREE_STALE_AGE_MS + 1;

  it('reports when more than 3 stale worktrees exist', () => {
    const repo = makeRepoWithWorktrees([old, old, old, old, 1000]);
    expect(checkStaleWorktrees(repo, NOW)).toBe('ℹ 4 stale worktrees — run afk worktree list to review');
  });

  it('stays quiet at or below the threshold', () => {
    const repo = makeRepoWithWorktrees([old, old, old, 1000]);
    expect(checkStaleWorktrees(repo, NOW)).toBeNull();
  });

  it('resolves the host repo from inside a worktree', () => {
    const repo = makeRepoWithWorktrees([old]);
    expect(findRepoRoot(join(repo, '.afk-worktrees', 'wt-0'))).toBe(repo);
  });

  it('returns null outside a git repo', () => {
    expect(checkStaleWorktrees(join(dir, 'nowhere'), NOW)).toBeNull();
  });
});

describe('createAdvisoryNotices', () => {
  it('returns nothing when AFK_NO_ADVISORIES=1', () => {
    vi.stubEnv('AFK_NO_ADVISORIES', '1');
    const repo = makeRepoWithWorktrees(Array(5).fill(WORKTREE_STALE_AGE_MS + 1) as number[]);
    expect(createAdvisoryNotices(() => repo, { cacheDir: join(dir, 'cache') })()).toEqual([]);
  });

  it('surfaces the worktree advisory once, then defers to the shared cache', () => {
    const repo = makeRepoWithWorktrees(Array(5).fill(WORKTREE_STALE_AGE_MS + 1) as number[]);
    const opts = { cacheDir: join(dir, 'cache') };
    const first = createAdvisoryNotices(() => repo, opts)();
    expect(first.some((l) => l.includes('5 stale worktrees'))).toBe(true);
    // A second collector (startup banner → drain) does not repeat it.
    const second = createAdvisoryNotices(() => repo, opts)();
    expect(second.some((l) => l.includes('stale worktrees'))).toBe(false);
  });

  it('caps the number of lines per call', () => {
    const repo = makeRepoWithWorktrees(Array(5).fill(WORKTREE_STALE_AGE_MS + 1) as number[]);
    expect(createAdvisoryNotices(() => repo, { cacheDir: join(dir, 'cache') })(0)).toEqual([]);
  });

  it('surfaces a plugin-staleness advisory when a stale plugin index is passed', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'afk-adv-stale-'));
    try {
      const staleTs = new Date(Date.now() - PLUGIN_STALE_AGE_MS - 1).toISOString();
      const plugins = {
        myplugin: {
          source: 'owner/myplugin', sourceType: 'github', ref: 'v1.0.0', commit: 'abc',
          enabled: true, installedAt: staleTs, updatedAt: staleTs,
        },
      };
      const indexPath = join(tmp, 'index.json');
      writeFileSync(indexPath, JSON.stringify({ version: 2, plugins, marketplaces: {} }));
      const notices = createAdvisoryNotices(
        () => tmp,
        { cacheDir: join(tmp, 'cache'), pluginIndexPath: indexPath },
      )();
      expect(notices.some((l) => l.includes('afk plugin update'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('emits no plugin-staleness advisory when the plugin index is fresh', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'afk-adv-fresh-'));
    try {
      const freshTs = new Date(Date.now() - 1000).toISOString();
      const plugins = {
        myplugin: {
          source: 'owner/myplugin', sourceType: 'github', ref: 'v1.0.0', commit: 'abc',
          enabled: true, installedAt: freshTs, updatedAt: freshTs,
        },
      };
      const indexPath = join(tmp, 'index.json');
      writeFileSync(indexPath, JSON.stringify({ version: 2, plugins, marketplaces: {} }));
      const notices = createAdvisoryNotices(
        () => tmp,
        { cacheDir: join(tmp, 'cache'), pluginIndexPath: indexPath },
      )();
      expect(notices.some((l) => l.includes('afk plugin update'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
