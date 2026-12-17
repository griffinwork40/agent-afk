import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rmRetry } from '../__test-utils__/rm-retry.js';
import * as exec from '../utils/exec-file.js';
import { buildGateEnv } from './tools/handlers/bash-env-scrub.js';
import { workspacePreflight } from './workspace-preflight.js';

// Each case can run several Git commands after the seven setup calls.
vi.setConfig({ testTimeout: 60_000 });

let dir: string;
let origin: string;
let cwd: string;

function run(repo: string, ...args: string[]) {
  const env = buildGateEnv();
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
  return execFileSync('git', [
    '--no-optional-locks', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${join(dir, 'no-hooks')}`, ...args,
  ], { cwd: repo, env, timeout: 30_000, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(repo: string, text: string) {
  writeFileSync(join(repo, 'file name'), text);
  run(repo, 'add', 'file name');
  run(repo, 'commit', '-qm', text);
  return run(repo, 'rev-parse', 'HEAD');
}

// Use a local repo as origin so it can advance independently of the checkout.
beforeEach(async () => {
  dir = await realpath(mkdtempSync(join(tmpdir(), 'afk-preflight-')));
  origin = join(dir, 'origin');
  cwd = join(dir, 'checkout');
  run(dir, 'init', '-q', '-b', 'trunk', origin);
  commit(origin, 'base');
  run(origin, 'branch', 'topic');
  run(dir, 'clone', '-q', origin, cwd);
  run(cwd, 'switch', '-q', '--track', 'origin/topic');
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rmRetry(dir);
}, 30_000);

it('passes a clean feature locally without network, even with ambient Git overrides', async () => {
  const head = run(cwd, 'rev-parse', 'HEAD');
  const spy = vi.spyOn(exec, 'execFileAsync');
  vi.stubEnv('GIT_DIR', join(origin, '.git'));
  vi.stubEnv('GIT_WORK_TREE', origin);
  const result = await workspacePreflight({ cwd });
  expect(result).toMatchObject({
    mode: 'local', verdict: 'PASS', reasons: [], uncertainty: [], defaultBranch: 'trunk', divergence: null,
    workspace: {
      worktreeRoot: cwd, commonDir: join(cwd, '.git'), gitDir: join(cwd, '.git'),
      branch: 'topic', head, detached: false, shallow: false, modified: [], untracked: [], conflicts: [],
      upstream: { ref: 'refs/remotes/origin/topic', remote: 'origin', remoteRef: 'refs/heads/topic' },
    },
  });
  expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
  for (const [file, argv, options] of spy.mock.calls) {
    expect(file).toBe('git');
    expect(argv).toContain('--no-optional-locks');
    expect(argv).not.toContain('ls-remote');
    expect(argv).not.toContain('fetch');
    expect(options).toMatchObject({ shell: false, timeout: expect.any(Number), maxBuffer: expect.any(Number),
      env: { GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' } });
  }
});

it('reports staged, unstaged, deleted and nested untracked paths from a subdirectory', async () => {
  mkdirSync(join(cwd, 'nested'));
  writeFileSync(join(cwd, 'nested', '-new file'), 'untracked');
  run(cwd, 'mv', 'file name', 'renamed');
  writeFileSync(join(cwd, 'renamed'), 'new');
  const result = await workspacePreflight({ cwd: join(cwd, 'nested') });
  expect(result).toMatchObject({ verdict: 'BLOCK', reasons: ['dirty'], workspace: {
    modified: ['file name', 'renamed'], untracked: ['nested/-new file'],
  } });
});

it('allows only exact scoped changes and stops on unrelated work', async () => {
  writeFileSync(join(cwd, 'file name'), 'edited');
  const allowedPaths = ['file name'];
  expect((await workspacePreflight({ cwd, allowedPaths })).verdict).toBe('PASS');
  writeFileSync(join(cwd, 'file name.bak'), 'other');
  expect(await workspacePreflight({ cwd, allowedPaths })).toMatchObject({
    verdict: 'BLOCK', reasons: ['unrelated-changes'], unrelatedPaths: ['file name.bak'],
  });
});

it('escalates when Git hides a modified index entry, even outside cwd', async () => {
  mkdirSync(join(cwd, 'sub'));
  run(cwd, 'update-index', '--assume-unchanged', 'file name');
  writeFileSync(join(cwd, 'file name'), 'not clean');
  expect(await workspacePreflight({ cwd: join(cwd, 'sub') })).toMatchObject({
    verdict: 'ESCALATE', uncertainty: ['hidden-index-entries'],
  });
});

it('blocks a dirty default branch even with an explicit change scope', async () => {
  run(cwd, 'switch', 'trunk');
  writeFileSync(join(cwd, 'file name'), 'edited');
  expect(await workspacePreflight({ cwd })).toMatchObject({ verdict: 'BLOCK', reasons: ['dirty', 'default-branch'] });
  expect(await workspacePreflight({ cwd, allowedPaths: ['file name'] })).toMatchObject({
    verdict: 'BLOCK', reasons: ['default-branch'],
  });
});

it('blocks a detached HEAD rather than guessing a branch', async () => {
  run(cwd, 'switch', '--detach');
  expect(await workspacePreflight({ cwd })).toMatchObject({
    verdict: 'BLOCK', reasons: ['detached'], workspace: { detached: true, branch: null, upstream: null },
  });
});

it('blocks shallow clones without reporting truncated ancestry counts', async () => {
  const clone = join(dir, 'shallow');
  run(dir, 'clone', '--depth=1', pathToFileURL(origin).href, clone);
  run(clone, 'switch', '-c', 'work');
  expect(await workspacePreflight({ cwd: clone, mode: 'fresh' })).toMatchObject({
    verdict: 'BLOCK', reasons: ['shallow'], divergence: null, workspace: { shallow: true },
  });
});

it('distinguishes a linked checkout from its common repo and checks the expected branch and commit', async () => {
  const linked = join(dir, 'linked');
  run(cwd, 'worktree', 'add', '-b', 'linked', linked);
  const commonDir = join(cwd, '.git');
  const result = await workspacePreflight({ cwd: linked, expected: { worktreeRoot: cwd, commonDir, branch: 'topic' } });
  expect(result).toMatchObject({ verdict: 'BLOCK', reasons: ['wrong-worktree', 'wrong-branch'],
    workspace: { worktreeRoot: linked, commonDir, branch: 'linked' } });
  expect(result.workspace?.gitDir).not.toBe(commonDir);
  expect(await workspacePreflight({ cwd, expected: { commonDir: join(origin, '.git'), head: 'other' } }))
    .toMatchObject({ verdict: 'BLOCK', reasons: ['wrong-repository', 'head-mismatch'] });
});

it('never clears unresolved index conflicts or an ongoing merge through a path allowance', async () => {
  commit(cwd, 'ours');
  run(cwd, 'switch', 'trunk');
  commit(cwd, 'theirs');
  run(cwd, 'switch', 'topic');
  expect(() => run(cwd, 'merge', 'trunk')).toThrow();
  expect(await workspacePreflight({ cwd, allowedPaths: ['file name'] })).toMatchObject({
    verdict: 'BLOCK', reasons: ['conflicts', 'operation-in-progress'], workspace: { conflicts: ['file name'] },
  });
});

it('reports ahead-only history with fresh base and upstream OIDs', async () => {
  const oid = run(origin, 'rev-parse', 'HEAD');
  commit(cwd, 'ahead');
  const counts = { oid, ahead: 1, behind: 0 };
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject({
    verdict: 'PASS', divergence: { defaultBranch: 'trunk', base: counts, upstream: counts },
  });
});

it('detects a stale base from origin without updating shared tracking refs or FETCH_HEAD', async () => {
  const old = run(cwd, 'rev-parse', 'origin/trunk');
  const fetchHead = join(cwd, '.git', 'FETCH_HEAD');
  writeFileSync(fetchHead, 'sentinel');
  const oid = commit(origin, 'new base');
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject({
    verdict: 'BLOCK', reasons: ['stale-base'], divergence: { base: { oid, ahead: 0, behind: 1 } },
  });
  expect(run(cwd, 'rev-parse', 'origin/trunk')).toBe(old);
  expect(readFileSync(fetchHead, 'utf8')).toBe('sentinel');
});

it('rejects stale default branch names in fresh mode', async () => {
  run(origin, 'switch', 'topic');
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject({
    verdict: 'BLOCK', reasons: ['default-branch'], defaultBranch: 'topic',
  });
});

it('distinguishes behind from diverged even if the tracking ref is stale', async () => {
  run(origin, 'switch', 'topic');
  const oid = commit(origin, 'remote');
  run(origin, 'switch', 'trunk');
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject({
    verdict: 'BLOCK', reasons: ['upstream-behind'], divergence: { upstream: { oid, ahead: 0, behind: 1 } },
  });
  commit(cwd, 'local');
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject({
    verdict: 'BLOCK', reasons: ['upstream-diverged'], divergence: { upstream: { oid, ahead: 1, behind: 1 } },
  });
});

it('escalates missing or deleted upstream instead of substituting origin/HEAD', async () => {
  run(origin, 'branch', '-d', 'topic');
  const missing = { verdict: 'ESCALATE', uncertainty: ['missing-upstream'], divergence: { upstream: null } };
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject(missing);
  run(cwd, 'branch', '--unset-upstream');
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject(missing);
});

// Inject a real filesystem race at a deterministic boundary; no sleeps or fake Git output.
function afterCommand(command: string, mutate: () => void) {
  const original = exec.execFileAsync;
  let done = false;
  vi.spyOn(exec, 'execFileAsync').mockImplementation(async (file, args, opts) => {
    const result = await original(file, args, opts);
    if (!done && args.includes(command)) {
      done = true;
      mutate();
    }
    return result;
  });
}

it('discards stale local refs and advertised OIDs if the actual fetch fails', async () => {
  commit(origin, 'moved');
  afterCommand('ls-remote', () => renameSync(origin, join(dir, 'offline')));
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject({
    verdict: 'ESCALATE', uncertainty: ['fetch-failed'], divergence: null, defaultBranch: null,
  });
});

it('escalates when the remote moves between observations', async () => {
  afterCommand('fetch', () => commit(origin, 'concurrent'));
  expect(await workspacePreflight({ cwd, mode: 'fresh' })).toMatchObject({
    verdict: 'ESCALATE', uncertainty: ['remote-changed'], divergence: null,
  });
});

it('detects a concurrent edit even with identical dirty-path status', async () => {
  writeFileSync(join(cwd, 'file name'), 'dirty');
  afterCommand('fetch', () => writeFileSync(join(cwd, 'file name'), 'changed again'));
  expect(await workspacePreflight({ cwd, mode: 'fresh', allowedPaths: ['file name'] })).toMatchObject({
    verdict: 'ESCALATE', uncertainty: ['concurrent-modification'], divergence: null,
  });
});

it('does not trust a checkout while another process holds the index lock', async () => {
  writeFileSync(join(cwd, '.git', 'index.lock'), 'locked');
  expect(await workspacePreflight({ cwd })).toMatchObject({
    verdict: 'ESCALATE', uncertainty: ['concurrent-modification'],
  });
});

it('escalates missing identity or unknown local default rather than assuming main', async () => {
  expect(await workspacePreflight({ cwd: dir })).toMatchObject({
    verdict: 'ESCALATE', uncertainty: ['local-inspection-failed'], workspace: null,
  });
  run(cwd, 'remote', 'set-head', 'origin', '--delete');
  expect(await workspacePreflight({ cwd })).toMatchObject({
    verdict: 'ESCALATE', defaultBranch: null, uncertainty: ['unknown-default'],
  });
});
