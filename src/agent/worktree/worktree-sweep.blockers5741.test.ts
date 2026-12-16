import { realpathSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runSweep, type SweepOptions } from './worktree-sweep.js';
import { readOrphanRetryState, saveOrphanRetryState } from './worktree-sweep.orphan-retry.js';

let root: string;
let ghost: string;
let retryFile: string;
const identity = { head: 'abc123', branch: 'refs/heads/test-branch' };
const afkReason = 'afk: retained "original reason"\nwith trailing spaces  ';

beforeEach(async () => {
  root = realpathSync(await fs.mkdtemp(join(tmpdir(), 'afk 5741-')));
  ghost = join(root, 'missing checkout'); // deliberately outside .afk-worktrees
  retryFile = join(root, '.afk-worktrees', '.orphan-retry.json');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function registration(
  { head, branch }: typeof identity = identity,
  lock?: string,
  path = ghost,
): string {
  return [`worktree ${path}`, `HEAD ${head}`, `branch ${branch}`, lock].filter(Boolean).join('\0');
}

function fixture(
  entries: string[] = [registration()],
  onGit: (args: string[]) => void | Promise<void> = () => {},
) {
  const actions: string[][] = [];
  const sweep = (overrides: Partial<SweepOptions> = {}) => runSweep({
    repoRoot: root,
    lockPath: join(root, 'sweep.lock'),
    telemetryPath: join(root, 'telemetry.jsonl'),
    schedulesPath: join(root, 'schedules.json'),
    bypassSoftLaunch: true,
    readPresence: async () => [],
    execFile: async (file, args) => {
      expect(file).toBe('git');
      const listArgs = ['-C', root, 'worktree', 'list', '--porcelain', '-z'];
      if (args[3] === 'list') {
        expect(args).toEqual(listArgs);
        return { stdout: [registration(identity, undefined, root), ...entries, ''].join('\0\0'), stderr: '' };
      }
      actions.push(args);
      await onGit(args);
      return { stdout: '', stderr: '' };
    },
    ...overrides,
  });
  return { actions, sweep };
}

function git(...args: string[]): string[] {
  return ['-C', root, 'worktree', ...args];
}

async function seedFailures(failures: number): Promise<void> {
  await saveOrphanRetryState(root, new Map([[ghost, { ...identity, failures }]]));
}

const escalation = (warnings: string[]) => warnings.find(w => w.includes('Manual intervention required'));
const failRemove = (args: string[]) => {
  if (args[3] === 'remove') throw new Error('remove failed');
};

describe('external lock safety (blocker #1)', () => {
  it.each(['locked', 'locked retained by operator'])('does not touch or charge %s', async lock => {
    const { actions, sweep } = fixture([registration(identity, lock)]);
    const result = await sweep();
    expect(result.candidates).toMatchObject([{ path: ghost, verdict: 'locked', blocker: expect.stringContaining('locked outside afk') }]);
    expect(result.warnings).toContainEqual(expect.stringContaining('external lock'));
    expect(result.removed).toEqual([]);
    expect(actions).toEqual([]);
    await expect(fs.stat(retryFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('scope (blocker #2)', () => {
  it.each(['interactive', 'diagnose'] as const)('omits missing registrations in %s scope', async scope => {
    await seedFailures(3);
    const before = await fs.readFile(retryFile, 'utf8');
    const { actions, sweep } = fixture([registration(identity, `locked ${afkReason}`)]);
    for (const dryRun of [false, true]) {
      const result = await sweep({ scope, dryRun });
      expect(result.candidates).toEqual([]);
      expect(result.removed).toEqual([]);
    }
    expect(actions).toEqual([]);
    expect(await fs.readFile(retryFile, 'utf8')).toBe(before);
  });
});

describe('targeted non-force removal and lock restoration (blocker #3)', () => {
  it('targets each missing registration and continues after one fails', async () => {
    const second = join(root, 'other missing checkout');
    const { actions, sweep } = fixture([registration(), registration(identity, undefined, second)], args => {
      if (args[args.length - 1] === ghost) failRemove(args);
    });
    const result = await sweep();
    expect(actions).toEqual([git('remove', '--', ghost), git('remove', '--', second)]);
    expect(result.removed).toEqual([second]);
    expect(await readOrphanRetryState(root)).toEqual(new Map([[ghost, { ...identity, failures: 1 }]]));
  });

  it('does not remove or relock when unlock fails, and counts the failed cleanup', async () => {
    const { actions, sweep } = fixture([registration(identity, `locked ${afkReason}`)], () => {
      throw new Error('unlock failed');
    });
    const result = await sweep();
    expect(actions).toEqual([git('unlock', '--', ghost)]);
    expect(result.removed).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining('Failed to unlock'));
    expect((await readOrphanRetryState(root)).get(ghost)?.failures).toBe(1);
  });

  it('restores the exact original lock reason after removal fails', async () => {
    const { actions, sweep } = fixture([registration(identity, `locked ${afkReason}`)], failRemove);
    const result = await sweep();
    expect(actions).toEqual([
      git('unlock', '--', ghost), git('remove', '--', ghost),
      git('lock', '--reason', afkReason, '--', ghost),
    ]);
    expect(result.removed).toEqual([]);
    expect((await readOrphanRetryState(root)).get(ghost)?.failures).toBe(1);
  });

  it.each([false, true])('relocks a reappearing path without removing it (relock fails: %s)', async relockFails => {
    const { actions, sweep } = fixture([registration(identity, `locked ${afkReason}`)], async args => {
      if (args[3] === 'unlock') await fs.mkdir(ghost);
      if (args[3] === 'lock' && relockFails) throw new Error('relock failed');
    });
    const result = await sweep();
    expect(actions).toEqual([git('unlock', '--', ghost), git('lock', '--reason', afkReason, '--', ghost)]);
    expect(result.removed).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining('after unlock — skipping'));
    expect(result.warnings.some(w => w.includes('Failed to restore the original worktree lock'))).toBe(relockFails);
    expect(await fs.stat(ghost)).toBeDefined();
    await expect(fs.stat(retryFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not act on a path that reappears before its turn', async () => {
    const first = join(root, 'first missing checkout');
    const { actions, sweep } = fixture(
      [registration(identity, undefined, first), registration(identity, `locked ${afkReason}`)],
      async args => { if (args[args.length - 1] === first) await fs.mkdir(ghost); },
    );
    const result = await sweep();
    expect(actions).toEqual([git('remove', '--', first)]);
    expect(result.removed).toEqual([first]);
    await expect(fs.stat(retryFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('durable retry budget (blocker #4)', () => {
  it('creates the parent on failure and escalates on the fifth failure, not the sixth run', async () => {
    const { actions, sweep } = fixture([registration()], failRemove);
    for (let failure = 1; failure <= 5; failure++) {
      const result = await sweep();
      expect((await readOrphanRetryState(root)).get(ghost)).toEqual({ ...identity, failures: failure });
      expect(Boolean(escalation(result.warnings))).toBe(failure === 5);
    }
    expect(escalation((await sweep()).warnings)).toContain('`git worktree list --porcelain` from the repo root');
    expect(actions).toEqual(Array.from({ length: 5 }, () => git('remove', '--', ghost)));
    expect(await fs.readdir(join(root, '.afk-worktrees'))).toEqual(['.orphan-retry.json']);
  });

  it('clears a failed registration on success', async () => {
    await seedFailures(1);
    const { sweep } = fixture();
    expect((await sweep()).removed).toEqual([ghost]);
    expect((await readOrphanRetryState(root)).size).toBe(0);
  });

  it.each(['head', 'branch'] as const)('does not carry the old cap over a changed %s', async key => {
    await seedFailures(5);
    const changed = { ...identity, [key]: `${identity[key]}-changed` };
    const { actions, sweep } = fixture([registration(changed)], failRemove);
    expect(escalation((await sweep()).warnings)).toBeUndefined();
    expect(actions).toEqual([git('remove', '--', ghost)]);
    expect((await readOrphanRetryState(root)).get(ghost)).toEqual({ ...changed, failures: 1 });
  });

  it.each(['gone', 'back on disk'] as const)('prunes stale state when a registration is %s', async status => {
    await seedFailures(5);
    if (status === 'back on disk') await fs.mkdir(ghost);
    const { actions, sweep } = fixture(status === 'gone' ? [] : [registration()]);
    await sweep();
    expect(actions).toEqual([]);
    expect((await readOrphanRetryState(root)).size).toBe(0);
  });

  it('neither creates nor prunes state on a dry run', async () => {
    const { actions, sweep } = fixture([registration()]);
    expect((await sweep({ dryRun: true })).candidates).toMatchObject([{ path: ghost, verdict: 'orphaned-registration' }]);
    await expect(fs.stat(join(root, '.afk-worktrees'))).rejects.toMatchObject({ code: 'ENOENT' });
    await seedFailures(5);
    const before = await fs.readFile(retryFile, 'utf8');
    expect(escalation((await sweep({ dryRun: true })).warnings)).toBeUndefined();
    expect(escalation((await fixture([]).sweep({ dryRun: true })).warnings)).toBeUndefined();
    expect(actions).toEqual([]);
    expect(await fs.readFile(retryFile, 'utf8')).toBe(before);
  });

  it('warns and does not act if the retry file cannot be read', async () => {
    await fs.mkdir(retryFile, { recursive: true });
    const { actions, sweep } = fixture();
    expect((await sweep()).warnings).toContainEqual(expect.stringContaining('[WARN] Could not read orphan retry state'));
    expect(actions).toEqual([]);
  });

  it('does not write retry state through a redirected parent directory', async () => {
    const target = join(root, 'unexpected state destination');
    await fs.mkdir(target);
    await fs.symlink(target, join(root, '.afk-worktrees'), 'junction');
    const { actions, sweep } = fixture([registration()], failRemove);
    expect((await sweep()).warnings).toContainEqual(expect.stringContaining('[WARN] Could not read orphan retry state'));
    expect(actions).toEqual([]);
    expect(await fs.readdir(target)).toEqual([]);
  });

  it('does not echo the subprocess error’s unquoted command line', async () => {
    const { sweep } = fixture([registration()], () => {
      throw Object.assign(new Error(`Command failed: git -C ${root} worktree remove -- ${ghost}`), {
        code: 1,
        stderr: 'fatal: registration is not removable',
      });
    });
    const { warnings } = await sweep();
    expect(warnings).toContainEqual(expect.stringContaining('fatal: registration is not removable'));
    expect(warnings.join('\n')).not.toContain('Command failed: git');
  });

  it('warns on save failure and cleans up the atomic-write temp file', async () => {
    const { sweep } = fixture([registration()], async args => {
      if (args[3] === 'remove') await fs.mkdir(retryFile, { recursive: true });
      failRemove(args);
    });
    expect((await sweep()).warnings).toContainEqual(expect.stringContaining('[WARN] Could not save orphan retry state'));
    expect(await fs.readdir(join(root, '.afk-worktrees'))).toEqual(['.orphan-retry.json']);
  });
});
