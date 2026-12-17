import { realpathSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countPrunable } from '../daemon/worktree-prune-summary.js';
import { runSweep, type SweepOptions } from './worktree-sweep.js';
import { readOrphanRetryState, saveOrphanRetryState } from './worktree-sweep.orphan-retry.js';
import { quoteForWarning } from './worktree-sweep.orphans.js';

// Hoisted hooks: lstat fault injection / call log, and a pre-write hook on the
// shared atomic writer (used to swap the parent directory mid-save).
const hooks = vi.hoisted(() => ({
  lstatFault: new Map<string, string>(),
  lstatCalls: [] as string[],
  beforeAtomicWrite: undefined as undefined | (() => Promise<void>),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((path: string, ...rest: unknown[]) => {
    hooks.lstatCalls.push(String(path));
    const code = hooks.lstatFault.get(String(path));
    if (code) throw Object.assign(new Error(`${code}: injected`), { code });
    return (actual.lstatSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

vi.mock('../../utils/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileAsync: async (...args: Parameters<typeof actual.atomicWriteFileAsync>) => {
      await hooks.beforeAtomicWrite?.();
      return actual.atomicWriteFileAsync(...args);
    },
  };
});

let root: string;
let ghost: string;
let retryFile: string;
const identity = { head: 'abc123', branch: 'refs/heads/test-branch' };
const afkLock = 'locked afk: kept by agent';

beforeEach(async () => {
  root = realpathSync(await fs.mkdtemp(join(tmpdir(), 'afk-5741h-')));
  ghost = join(root, 'missing checkout');
  retryFile = join(root, '.afk-worktrees', '.orphan-retry.json');
  hooks.lstatFault.clear();
  hooks.lstatCalls.length = 0;
  hooks.beforeAtomicWrite = undefined;
});

afterEach(async () => {
  hooks.beforeAtomicWrite = undefined;
  await fs.rm(root, { recursive: true, force: true });
});

function registration(lock?: string, path = ghost): string {
  return [`worktree ${path}`, `HEAD ${identity.head}`, `branch ${identity.branch}`, lock].filter(Boolean).join('\0');
}

/**
 * `listings[i]` is returned for the i-th `git worktree list` (the last repeats);
 * a listing of `null` makes that list call fail. Every other git call is logged.
 */
function fixture(listings: Array<string[] | null>, onGit: (args: string[]) => void | Promise<void> = () => {}) {
  const actions: string[][] = [];
  let lists = 0;
  const sweep = (overrides: Partial<SweepOptions> = {}) => runSweep({
    repoRoot: root,
    lockPath: join(root, 'sweep.lock'),
    telemetryPath: join(root, 'telemetry.jsonl'),
    schedulesPath: join(root, 'schedules.json'),
    bypassSoftLaunch: true,
    readPresence: async () => [],
    execFile: async (_file, args) => {
      if (args[3] === 'list') {
        const entries = listings[Math.min(lists++, listings.length - 1)];
        if (entries === null) throw Object.assign(new Error('list failed'), { stderr: 'fatal: list failed' });
        if (lists > 1) actions.push(['list']);
        return { stdout: [registration(undefined, root), ...entries, ''].join('\0\0'), stderr: '' };
      }
      actions.push(args.slice(3));
      await onGit(args.slice(3));
      return { stdout: '', stderr: '' };
    },
    ...overrides,
  });
  return { actions, sweep };
}

const seed = (failures: number) => saveOrphanRetryState(root, new Map([[ghost, { ...identity, failures }]]));

describe('finding 1: lock is re-read right before unlock', () => {
  it.each([
    ['replaced by an operator lock', 'locked operator: keep this'],
    ['re-locked with no reason', 'locked'],
    ['re-locked with a different afk reason', 'locked afk: a newer agent lock'],
  ])('skips when the lock was %s, without unlocking or relocking', async (_label, newLock) => {
    const { actions, sweep } = fixture([[registration(afkLock)], [registration(newLock)]]);
    const result = await sweep();
    expect(actions).toEqual([['list']]);
    expect(result.removed).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining('changed since listing'));
    await expect(fs.stat(retryFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes without unlock or relock when the lock was released in between', async () => {
    const { actions, sweep } = fixture([[registration(afkLock)], [registration()]], (args) => {
      if (args[0] === 'remove') throw new Error('remove failed');
    });
    await sweep();
    expect(actions).toEqual([['list'], ['remove', '--', ghost]]);
  });

  it('fails safe (no unlock, no charge) when the re-read itself fails', async () => {
    const { actions, sweep } = fixture([[registration(afkLock)], null]);
    const result = await sweep();
    expect(actions).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining('Could not re-read the lock'));
    await expect(fs.stat(retryFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('unlock fails AND the path reappears: no removal, no relock, budget not charged', async () => {
    await seed(2);
    const { actions, sweep } = fixture([[registration(afkLock)]], async (args) => {
      if (args[0] === 'unlock') {
        await fs.mkdir(ghost);
        throw new Error('unlock failed');
      }
    });
    const result = await sweep();
    expect(actions).toEqual([['list'], ['unlock', '--', ghost]]);
    expect(result.removed).toEqual([]);
    expect((await readOrphanRetryState(root)).has(ghost)).toBe(false);
  });

  it('restores exactly the reason observed at re-read time after a failed removal', async () => {
    const { actions, sweep } = fixture([[registration(afkLock)]], (args) => {
      if (args[0] === 'remove') throw new Error('remove failed');
    });
    await sweep();
    expect(actions).toEqual([
      ['list'], ['unlock', '--', ghost], ['remove', '--', ghost],
      ['lock', '--reason', 'afk: kept by agent', '--', ghost],
    ]);
  });
});

describe('finding 2: retry-state parent swapped between check and write', () => {
  it('refuses to commit state into a directory swapped in after the check', async () => {
    const realDir = join(root, '.afk-worktrees');
    const moved = join(root, 'moved-original');
    const target = join(root, 'attacker-target');
    await fs.mkdir(target);
    hooks.beforeAtomicWrite = async () => {
      hooks.beforeAtomicWrite = undefined;
      await fs.rename(realDir, moved);
      await fs.symlink(target, realDir, 'junction');
    };
    await expect(saveOrphanRetryState(root, new Map([[ghost, { ...identity, failures: 1 }]])))
      .rejects.toThrow(/changed during the write/);
    expect(await fs.readdir(target)).toEqual([]);
    expect(await fs.readdir(moved)).toEqual([]);
  });

  it('warns instead of saving when the swap happens during a sweep', async () => {
    const target = join(root, 'attacker-target');
    await fs.mkdir(target);
    const { sweep } = fixture([[registration()]], async (args) => {
      if (args[0] !== 'remove') return;
      hooks.beforeAtomicWrite = async () => {
        hooks.beforeAtomicWrite = undefined;
        await fs.rename(join(root, '.afk-worktrees'), join(root, 'moved-original'));
        await fs.symlink(target, join(root, '.afk-worktrees'), 'junction');
      };
      throw new Error('remove failed');
    });
    expect((await sweep()).warnings).toContainEqual(expect.stringContaining('Could not save orphan retry state'));
    expect(await fs.readdir(target)).toEqual([]);
  });
});

describe('finding 3: warnings carry no terminal control characters', () => {
  // eslint-disable-next-line no-control-regex
  const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

  it('strips escapes from git stderr and foreign lock reasons', async () => {
    const evilLock = 'locked operator \x1b]0;pwned\x07 \x9b2J';
    const { sweep } = fixture([[registration(), registration(evilLock, join(root, 'second missing'))]], () => {
      throw Object.assign(new Error('x'), { code: 1, stderr: 'fatal: \x1b[2J\x1b]8;;http://evil\x07bad\x9b31m\r\n' });
    });
    const result = await sweep();
    expect(result.warnings.some((w) => w.includes('fatal:'))).toBe(true);
    for (const line of [...result.warnings, ...result.candidates.map((c) => c.blocker)]) {
      expect(line).not.toMatch(CONTROL);
    }
  });

  it('escapes C0, DEL and C1 characters in foreign paths', () => {
    const quoted = quoteForWarning('/tmp/a\x1b[2J\x07b\x7f\x9b31mc\nd');
    expect(quoted).not.toMatch(CONTROL);
    expect(quoted).toContain('\\u001b');
    expect(quoted).toContain('\\u009b');
  });
});

describe('finding 4: EACCES / EIO probe is unknown, not present', () => {
  it.each(['EACCES', 'EIO'])('keeps the persisted budget and does not act when the probe hits %s', async (code) => {
    await seed(3);
    const before = await fs.readFile(retryFile, 'utf8');
    hooks.lstatFault.set(ghost, code);
    const { actions, sweep } = fixture([[registration()]]);
    const result = await sweep();
    expect(actions).toEqual([]);
    expect(result.candidates).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining('Could not determine whether'));
    expect(await fs.readFile(retryFile, 'utf8')).toBe(before);
  });

  it('keeps the budget when the probe fails after a failed removal', async () => {
    await seed(2);
    const { sweep } = fixture([[registration()]], (args) => {
      if (args[0] !== 'remove') return;
      hooks.lstatFault.set(ghost, 'EACCES');
      throw new Error('remove failed');
    });
    await sweep();
    expect((await readOrphanRetryState(root)).get(ghost)).toEqual({ ...identity, failures: 2 });
  });
});

describe('finding 5: preview agrees with apply on externally locked orphans', () => {
  it('previews an external lock as a blocked non-prunable row, matching what apply removes', async () => {
    const own = join(root, 'own missing');
    const listing = [registration('locked operator hold'), registration(afkLock, own)];
    const preview = await fixture([listing]).sweep({ dryRun: true });
    const blocked = preview.candidates.find((c) => c.path === ghost);
    expect(blocked).toMatchObject({ verdict: 'locked', blocker: expect.stringContaining('locked outside afk') });
    expect(preview.candidates.find((c) => c.path === own)).toMatchObject({ verdict: 'orphaned-registration', blocker: '' });
    expect(countPrunable(preview.candidates)).toBe(1);
    const applied = await fixture([listing]).sweep();
    expect(applied.removed).toEqual([own]);
  });
});

describe('finding 6: scoped sweeps never stat foreign registration paths', () => {
  it.each(['interactive', 'diagnose'] as const)('does not lstat a foreign path in %s scope', async (scope) => {
    await fixture([[registration()]]).sweep({ scope, dryRun: true });
    expect(hooks.lstatCalls).not.toContain(ghost);
  });

  it('probes it in all scope', async () => {
    await fixture([[registration()]]).sweep({ dryRun: true });
    expect(hooks.lstatCalls).toContain(ghost);
  });
});
