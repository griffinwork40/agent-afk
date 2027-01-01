/**
 * Project recall must search for the PROJECT's name, whichever checkout of the
 * project the session starts in (#6050). Uses real git repositories: the
 * layouts below differ only in what `git rev-parse` reports.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runGit as git } from '../../__test-utils__/tmp-git-repo.js';
import type { AgentConfig } from '../types/config-types.js';
import { injectProjectRecall } from './memory-loader.project-recall.js';
import { MemoryStore } from './memory-store.js';

let root: string;
let store: MemoryStore;

function makeRepo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

/** The recall block for a session whose start folder is `cwd`. */
const recallFrom = (cwd: string): string | undefined =>
  injectProjectRecall({ model: 'sonnet', cwd } as AgentConfig, undefined, undefined, store).projectRecall;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afk-recall-layout-'));
  store = new MemoryStore(join(root, 'memory'));
  for (const name of ['widgetproj', 'vendoredlib', 'plainfolder', 'parentdir']) {
    store.storeFact({ category: 'learning', content: `${name} marker fact`, source_surface: 'memory_update' });
  }
  vi.stubEnv('AFK_FACT_RECALL', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe('project recall across checkouts of one project', () => {
  it('finds the same facts from a linked worktree as from the main checkout', () => {
    const main = makeRepo('widgetproj');
    const worktree = join(root, 'fix-login-bug');
    git(main, 'worktree', 'add', '-q', '-b', 'fix-login-bug', worktree);

    expect(recallFrom(main)).toContain('widgetproj marker fact');
    expect(recallFrom(worktree)).toBe(recallFrom(main));
  });

  it('resolves a subfolder, of the checkout or of a worktree, to the repository name', () => {
    const main = makeRepo('widgetproj');
    const worktree = join(main, '.worktrees', 'fix-login-bug');
    git(main, 'worktree', 'add', '-q', '-b', 'fix-login-bug', worktree);
    for (const base of [main, worktree]) {
      const sub = join(base, 'packages', 'core');
      mkdirSync(sub, { recursive: true });
      expect(recallFrom(sub)).toContain('widgetproj marker fact');
    }
  });

  it('keeps using the folder name outside a git repository', () => {
    const dir = join(root, 'plainfolder');
    mkdirSync(dir);
    expect(recallFrom(dir)).toContain('plainfolder marker fact');
  });

  // For these two layouts the parent of git's common dir is not the project
  // folder (`.git/modules` and the folder holding the bare repository).
  it('uses a submodule\'s own name', () => {
    const lib = makeRepo('vendoredlib');
    const main = makeRepo('widgetproj');
    git(main, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'vendoredlib');
    const recall = recallFrom(join(main, 'vendoredlib'));
    expect(recall).toContain('vendoredlib marker fact');
    expect(recall).not.toContain('widgetproj');
  });

  it('does not search for the folder that merely contains a bare repository', () => {
    const source = makeRepo('widgetproj');
    const parent = join(root, 'parentdir');
    mkdirSync(parent);
    git(root, 'clone', '-q', '--bare', source, join(parent, 'store.git'));
    const worktree = join(parent, 'widgetproj');
    git(join(parent, 'store.git'), 'worktree', 'add', '-q', '-b', 'feature', worktree);
    const recall = recallFrom(worktree);
    expect(recall).toContain('widgetproj marker fact');
    expect(recall).not.toContain('parentdir');
  });

  it('uses the container folder for a `.bare` clone with worktrees beside it', () => {
    const source = makeRepo('vendoredlib');
    const project = join(root, 'widgetproj');
    mkdirSync(project);
    git(root, 'clone', '-q', '--bare', source, join(project, '.bare'));
    git(join(project, '.bare'), 'worktree', 'add', '-q', '-b', 'feature', join(project, 'feature'));
    expect(recallFrom(join(project, 'feature'))).toContain('widgetproj marker fact');
  });

  it('follows a symlink that sits inside another repository', () => {
    const sub = join(makeRepo('widgetproj'), 'packages', 'core');
    mkdirSync(sub, { recursive: true });
    const other = join(makeRepo('vendoredlib'), 'links');
    mkdirSync(other);
    symlinkSync(sub, join(other, 'alias'), 'junction');
    const recall = recallFrom(join(other, 'alias'));
    expect(recall).toContain('widgetproj marker fact');
    expect(recall).not.toContain('vendoredlib');
  });

  it('ignores a GIT_DIR inherited from a git hook', () => {
    const main = makeRepo('widgetproj');
    const dir = join(root, 'plainfolder');
    mkdirSync(dir);
    vi.stubEnv('GIT_DIR', join(main, '.git'));
    const recall = recallFrom(dir);
    expect(recall).toContain('plainfolder marker fact');
    expect(recall).not.toContain('widgetproj');
  });

  it('notices when the same path later belongs to another project', () => {
    const shared = join(root, 'ticket');
    const first = makeRepo('widgetproj');
    git(first, 'worktree', 'add', '-q', '-b', 'ticket', shared);
    expect(recallFrom(shared)).toContain('widgetproj marker fact');
    git(first, 'worktree', 'remove', '--force', shared);
    git(makeRepo('vendoredlib'), 'worktree', 'add', '-q', '-b', 'ticket', shared);
    expect(recallFrom(shared)).toContain('vendoredlib marker fact');
  });
});
