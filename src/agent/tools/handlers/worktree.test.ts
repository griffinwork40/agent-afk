/**
 * Tests for the `worktree` lifecycle tool handler.
 *
 * Uses a mocked ExecFileFn (same pattern as worktree-sweep.test.ts) so no
 * real git operations run. Each test verifies the guard/validation logic
 * and the exact git argv the handler emits.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { createWorktreeHandler } from './worktree.js';
import type { ExecFileFn } from '../../worktree/worktree-sweep.js';

const SIGNAL = new AbortController().signal;

interface Call { file: string; args: string[] }

function makeMock(
  responder: (call: Call) => Promise<{ stdout: string; stderr: string }> | { stdout: string; stderr: string },
): ExecFileFn & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (file: string, args: string[]) => {
    const call = { file, args };
    calls.push(call);
    return responder(call);
  }) as ExecFileFn & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

/** Porcelain block for `git worktree list --porcelain`. */
function block(path: string, opts?: { branch?: string; locked?: boolean }): string {
  const lines = [`worktree ${path}`, 'HEAD abc123'];
  if (opts?.branch) lines.push(`branch ${opts.branch}`);
  if (opts?.locked) lines.push('locked');
  return lines.join('\n');
}

let repoRoot: string;
let afkRoot: string;

beforeEach(async () => {
  repoRoot = mkdtempSync(join(tmpdir(), 'wt-handler-'));
  afkRoot = join(repoRoot, '.afk-worktrees');
  await fs.mkdir(afkRoot, { recursive: true });
});

afterEach(() => {
  rmSync(repoRoot, { recursive: true, force: true });
});

/** Standard responder: repo-root resolution + a porcelain listing. */
function standardResponder(porcelain: string, overrides?: (call: Call) => { stdout: string; stderr: string } | undefined) {
  return (call: Call) => {
    if (overrides) {
      const hit = overrides(call);
      if (hit) return hit;
    }
    if (call.args.includes('--git-common-dir')) {
      return { stdout: `${repoRoot}/.git\n`, stderr: '' };
    }
    if (call.args.includes('list') && call.args.includes('--porcelain')) {
      return { stdout: porcelain, stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
}

describe('worktree handler — input validation', () => {
  it('rejects non-object input', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    const result = await handler('nope', SIGNAL);
    expect(result.isError).toBe(true);
  });

  it('rejects unknown action', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    const result = await handler({ action: 'frobnicate' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('action must be one of');
  });

  it('create requires name', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    const result = await handler({ action: 'create' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('name required');
  });

  it('keep/release/remove require path', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    for (const action of ['keep', 'release', 'remove']) {
      const result = await handler({ action }, SIGNAL);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('path required');
    }
  });

  it('rejects repo: null with explicit error (not silent fallback)', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    const result = await handler({ action: 'list', repo: null }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('null and empty string are not accepted');
  });

  it('rejects repo: "" with explicit error (not silent fallback)', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    const result = await handler({ action: 'list', repo: '' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('null and empty string are not accepted');
  });

  it('rejects repo pointing to a non-existent path with distinct error', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    const result = await handler({ action: 'list', repo: '/nonexistent/path/that/does/not/exist' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('does not exist on disk');
    // Must NOT say "does not appear to be inside a git repository" (the misleading ENOENT message)
    expect(result.content).not.toContain('does not appear to be inside a git repository');
  });

  it('rejects a file path with a "not a directory" error (not a misleading git error)', async () => {
    const filePath = join(repoRoot, 'not-a-dir.txt');
    const handler = createWorktreeHandler(repoRoot, {
      execFile: makeMock(standardResponder('')),
      stat: async (_p: string) => ({ isDirectory: () => false } as any),
    });
    const result = await handler({ action: 'list', repo: filePath }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not a directory');
    expect(result.content).toContain(filePath);
    // Must NOT fall through to the git layer and produce a misleading git error.
    expect(result.content).not.toContain('does not appear to be inside a git repository');
  });
});

describe('worktree handler — create', () => {
  it('creates under .afk-worktrees/ with sanitized slug, branch prefix, and meta', async () => {
    const wtPath = join(afkRoot, 'my-feature');
    const mock = makeMock(standardResponder(block(repoRoot), (call) => {
      if (call.args.includes('add')) {
        // Simulate git creating the dir so the meta write has a target.
        // (mkdir synchronously inside the responder.)
        return fs.mkdir(wtPath, { recursive: true }).then(() => ({ stdout: '', stderr: '' }));
      }
      // Two distinct rev-parses now run: `rev-parse HEAD` at the anchor to
      // resolve the default base (#760), then `rev-parse <base>` for meta's
      // baseSha. Real git answers both with the same commit — emulate that.
      // `--git-common-dir` is also a rev-parse, so it must not be shadowed.
      // `--verify refs/heads/...` is the branch-exists check (#4875) — return
      // empty stdout so the branch is treated as absent (no collision).
      if (call.args.includes('rev-parse') && !call.args.includes('--git-common-dir') && !call.args.includes('--verify')) {
        return { stdout: 'base-sha-123\n', stderr: '' };
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'create', name: 'My Feature!' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(String(result.content)) as { path: string; branch: string; note: string };
    expect(parsed.path).toBe(wtPath);
    expect(parsed.branch).toBe('afk/my-feature');

    // Surfaces a deps-not-installed note so the caller installs before build/test (#439).
    expect(typeof parsed.note).toBe('string');
    expect(parsed.note).toMatch(/not installed/i);
    expect(parsed.note).toContain(wtPath);
    // The note also points the agent at the sanctioned scratch dir.
    expect(parsed.note).toContain(`${join(wtPath, '.afk-scratch')}/`);
    expect(parsed.note).toMatch(/deleted with the worktree/);

    // git worktree add argv shape. #760: an unspecified base is resolved to the
    // anchor's HEAD sha before the add, since the add itself runs `-C repoRoot`
    // where a literal `HEAD` would mean the MAIN checkout's tip.
    const addCall = mock.calls.find((c) => c.args.includes('add'));
    expect(addCall?.args).toEqual([
      '-C', repoRoot, 'worktree', 'add', '-b', 'afk/my-feature', wtPath, 'base-sha-123',
    ]);

    // Meta written with owner 'agent' + pid
    const metaRaw = await fs.readFile(join(wtPath, '.afk-worktree-meta.json'), 'utf-8');
    const meta = JSON.parse(metaRaw) as Record<string, unknown>;
    expect(meta['owner']).toBe('agent');
    expect(meta['pid']).toBe(process.pid);
    expect(meta['baseSha']).toBe('base-sha-123');
    expect(typeof meta['createdAt']).toBe('string');
  });

  // #760: the calling session is usually INSIDE a worktree whose HEAD differs
  // from the main checkout's. Because `git worktree add` must run from the main
  // repo root, a literal `HEAD` base resolved there — silently basing the new
  // branch on main's tip. The default must follow the anchor instead.
  it("bases an unspecified create on the ANCHOR's HEAD, not the main checkout's", async () => {
    const anchor = join(afkRoot, 'calling-session');
    const wtPath = join(afkRoot, 'derived');
    const mock = makeMock(standardResponder(block(repoRoot), (call) => {
      if (call.args.includes('add')) {
        return fs.mkdir(wtPath, { recursive: true }).then(() => ({ stdout: '', stderr: '' }));
      }
      // Distinguish the two checkouts by the `-C <dir>` the caller used.
      if (call.args.includes('rev-parse') && call.args.includes('HEAD')) {
        const dir = call.args[call.args.indexOf('-C') + 1];
        return { stdout: dir === anchor ? 'anchor-sha\n' : 'main-sha\n', stderr: '' };
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(anchor, { execFile: mock });
    const result = await handler({ action: 'create', name: 'derived' }, SIGNAL);
    expect(result.isError).toBeUndefined();

    const addCall = mock.calls.find((c) => c.args.includes('add'));
    expect(addCall?.args.at(-1)).toBe('anchor-sha');
    expect(addCall?.args.at(-1)).not.toBe('main-sha');
    // The add itself still runs from the MAIN repo root — only the base moved.
    expect(addCall?.args.slice(0, 2)).toEqual(['-C', repoRoot]);
  });

  it('honours an explicit base ref unchanged (no anchor resolution)', async () => {
    const wtPath = join(afkRoot, 'pinned');
    const mock = makeMock(standardResponder(block(repoRoot), (call) => {
      if (call.args.includes('add')) {
        return fs.mkdir(wtPath, { recursive: true }).then(() => ({ stdout: '', stderr: '' }));
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler(
      { action: 'create', name: 'pinned', base: 'origin/main' },
      SIGNAL,
    );
    expect(result.isError).toBeUndefined();
    const addCall = mock.calls.find((c) => c.args.includes('add'));
    expect(addCall?.args.at(-1)).toBe('origin/main');
  });

  // #1516: on a name collision the handler auto-retries with a 4-char hex
  // suffix instead of surfacing an error.
  it('auto-retries with a suffixed slug when the original name is already taken', async () => {
    const wtPath = join(afkRoot, 'taken');
    // The porcelain listing contains the original slug but NOT the suffixed one,
    // so the auto-retry succeeds and creates the worktree.
    const mock = makeMock(standardResponder(block(repoRoot), (call) => {
      if (call.args.includes('list') && call.args.includes('--porcelain')) {
        return { stdout: `${block(repoRoot)}\n\n${block(wtPath)}\n`, stderr: '' };
      }
      if (call.args.includes('add')) {
        // The actual add path will be the suffixed path — mkdir to let meta write succeed.
        const addPath = call.args[call.args.indexOf('-b') + 2];
        return fs.mkdir(addPath, { recursive: true }).then(() => ({ stdout: '', stderr: '' }));
      }
      // `--verify refs/heads/...` is the branch-exists check (#4875) — return
      // empty stdout so the branch is treated as absent (no collision).
      if (call.args.includes('rev-parse') && !call.args.includes('--git-common-dir') && !call.args.includes('--verify')) {
        return { stdout: 'base-sha\n', stderr: '' };
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'create', name: 'taken' }, SIGNAL);
    // Should succeed, not error.
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(String(result.content)) as { path: string; branch: string };
    // Path and branch must include a 4-char hex suffix.
    expect(parsed.path).toMatch(/taken-[0-9a-f]{4}$/);
    expect(parsed.branch).toMatch(/taken-[0-9a-f]{4}$/);
    // The suffixed path must be inside .afk-worktrees/.
    expect(parsed.path.startsWith(afkRoot + sep)).toBe(true);
  });

  // #4875: create must auto-suffix when the branch ref already exists (left by a
  // prior remove) even if no worktree is currently checked out at that path.
  it('auto-suffixes when the branch ref already exists but no worktree is checked out (#4875)', async () => {
    const slug = 'stale-branch';
    const wtPath = join(afkRoot, `${slug}-ab12`);
    const fixedSuffix = 'ab12';
    const mock = makeMock(standardResponder(block(repoRoot), (call) => {
      // Porcelain: only the main worktree — no existing checked-out worktree at slug.
      if (call.args.includes('list') && call.args.includes('--porcelain')) {
        return { stdout: block(repoRoot), stderr: '' };
      }
      // rev-parse --verify refs/heads/afk/<slug>: branch exists (non-zero exit would mean absent).
      if (call.args.includes('rev-parse') && call.args.includes('--verify') && call.args.some((a) => a.endsWith(`refs/heads/afk/${slug}`))) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      // rev-parse --verify refs/heads/afk/<slug>-ab12: branch does NOT exist.
      if (call.args.includes('rev-parse') && call.args.includes('--verify') && call.args.some((a) => a.endsWith(`refs/heads/afk/${slug}-${fixedSuffix}`))) {
        throw new Error('fatal: Needed a single revision');
      }
      if (call.args.includes('add')) {
        return fs.mkdir(wtPath, { recursive: true }).then(() => ({ stdout: '', stderr: '' }));
      }
      if (call.args.includes('rev-parse') && !call.args.includes('--git-common-dir') && !call.args.includes('--verify')) {
        return { stdout: 'base-sha\n', stderr: '' };
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock, generateSuffix: () => fixedSuffix });
    const result = await handler({ action: 'create', name: slug }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(String(result.content)) as { path: string; branch: string };
    expect(parsed.branch).toBe(`afk/${slug}-${fixedSuffix}`);
    expect(parsed.path).toBe(wtPath);
  });

  // #1516: when BOTH the original and auto-suffixed paths are taken, surface an error.
  // Use a injectable suffix via WorktreeHandlerDeps so the test is deterministic.
  it('errors when the original slug and the auto-suffixed slug are both taken', async () => {
    const base = 'double-occ';
    const fixedSuffix = 'ab12';
    const wtPath = join(afkRoot, base);
    const suffixedPath = join(afkRoot, `${base}-${fixedSuffix}`);
    const mock = makeMock(standardResponder(
      `${block(repoRoot)}\n\n${block(wtPath)}\n\n${block(suffixedPath)}\n`,
    ));
    // Pass the fixed suffix via deps so the handler derives `double-occ-ab12`.
    const handler = createWorktreeHandler(repoRoot, {
      execFile: mock,
      generateSuffix: () => fixedSuffix,
    });
    const result = await handler({ action: 'create', name: base }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('already exists');
    expect(result.content).toContain('auto-suffixed path');
  });

  // #5387: when the auto-suffixed BRANCH ref also already exists (stillBranchTaken path),
  // the handler must surface an error — zero test coverage before this fix.
  it('errors when the original slug is path-taken and the auto-suffixed branch ref also exists', async () => {
    const base = 'branch-double';
    const fixedSuffix = 'cd34';
    const wtPath = join(afkRoot, base);
    const suffixedSlug = `${base}-${fixedSuffix}`;
    // Porcelain: original slug path is checked out; suffixed path is NOT checked out.
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      // rev-parse --verify refs/heads/afk/<suffixedSlug>: branch EXISTS (stillBranchTaken).
      if (
        call.args.includes('rev-parse') &&
        call.args.includes('--verify') &&
        call.args.some((a) => a.endsWith(`refs/heads/afk/${suffixedSlug}`))
      ) {
        return { stdout: 'deadbeef\n', stderr: '' };
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, {
      execFile: mock,
      generateSuffix: () => fixedSuffix,
    });
    const result = await handler({ action: 'create', name: base }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('already exists');
    expect(result.content).toContain('auto-suffixed path');
    // Must NOT call git worktree add.
    expect(mock.calls.some((c) => c.args.includes('add'))).toBe(false);
  });

  it('rejects a name that sanitizes to empty', async () => {
    const handler = createWorktreeHandler(repoRoot, { execFile: makeMock(standardResponder('')) });
    const result = await handler({ action: 'create', name: '///' }, SIGNAL);
    expect(result.isError).toBe(true);
  });

  it('rejects a short-flag-like base (-x)', async () => {
    const mock = makeMock(standardResponder(block(repoRoot)));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'create', name: 'evil2', base: '-x' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(mock.calls.some((c) => c.args.includes('add'))).toBe(false);
  });

  it('rejects a name containing .. path-traversal segments', async () => {
    const mock = makeMock(standardResponder(block(repoRoot)));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'create', name: '../../etc' }, SIGNAL);
    // sanitizeSlug strips slashes/dots into a plain segment, so this either
    // rejects outright or creates a harmless slug confined to afkRoot — either
    // way it must never land outside .afk-worktrees/.
    if (!result.isError) {
      const parsed = JSON.parse(String(result.content)) as { path: string };
      expect(parsed.path.startsWith(afkRoot + sep)).toBe(true);
    }
  });

  it('rejects a flag-like base ref before git worktree add', async () => {
    const mock = makeMock(standardResponder(block(repoRoot)));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler(
      { action: 'create', name: 'safe-name', base: '--upload-pack=evil' },
      SIGNAL,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('base must be a git ref');
    expect(mock.calls.some((c) => c.args.includes('add'))).toBe(false);
  });

  // #439: the note's install command reflects the lockfile in the created
  // worktree (populated by `git worktree add` at `base`), not the main checkout.
  const lockfileCases: Array<[string, string]> = [
    ['pnpm-lock.yaml', 'pnpm install'],
    ['package-lock.json', 'npm install'],
    ['yarn.lock', 'yarn install'],
    ['bun.lockb', 'bun install'],
  ];
  for (const [lockfile, command] of lockfileCases) {
    it(`note recommends "${command}" when ${lockfile} is present in the created worktree`, async () => {
      const wtPath = join(afkRoot, 'lock-detect');
      const mock = makeMock(standardResponder(block(repoRoot), (call) => {
        if (call.args.includes('add')) {
          // `git worktree add` checks out `base` into wtPath; simulate that by
          // creating the dir and writing the worktree's lockfile into it.
          return fs.mkdir(wtPath, { recursive: true })
            .then(() => fs.writeFile(join(wtPath, lockfile), ''))
            .then(() => ({ stdout: '', stderr: '' }));
        }
        return undefined;
      }));
      const handler = createWorktreeHandler(repoRoot, { execFile: mock });
      const result = await handler({ action: 'create', name: 'lock-detect' }, SIGNAL);
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(String(result.content)) as { note: string };
      expect(parsed.note).toContain(command);
    });
  }

  it('note falls back to "pnpm install" when no lockfile is present', async () => {
    // beforeEach creates repoRoot with no lockfiles, and the created worktree
    // below has none either → fall back to the repo-convention default.
    const wtPath = join(afkRoot, 'no-lock');
    const mock = makeMock(standardResponder(block(repoRoot), (call) => {
      if (call.args.includes('add')) {
        return fs.mkdir(wtPath, { recursive: true }).then(() => ({ stdout: '', stderr: '' }));
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'create', name: 'no-lock' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(String(result.content)) as { note: string };
    expect(parsed.note).toContain('pnpm install');
  });

  it('note reflects the created worktree\'s lockfile, not the repo root\'s (#439 P2)', async () => {
    // Regression pin for the P2: when `base` checks out a lockfile that
    // differs from the main checkout, detection must inspect the worktree.
    // repoRoot has package-lock.json (→ npm); the created worktree has
    // pnpm-lock.yaml (→ pnpm). The note must recommend the WORKTREE's manager.
    await fs.writeFile(join(repoRoot, 'package-lock.json'), '');
    const wtPath = join(afkRoot, 'lock-mismatch');
    const mock = makeMock(standardResponder(block(repoRoot), (call) => {
      if (call.args.includes('add')) {
        return fs.mkdir(wtPath, { recursive: true })
          .then(() => fs.writeFile(join(wtPath, 'pnpm-lock.yaml'), ''))
          .then(() => ({ stdout: '', stderr: '' }));
      }
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'create', name: 'lock-mismatch' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(String(result.content)) as { note: string };
    // Recommends the worktree's manager (pnpm), NOT the repo root's (npm).
    // Match the backtick-wrapped command so `npm install` (a substring of
    // `pnpm install`) can't cause a false pass/fail.
    expect(parsed.note).toContain('`pnpm install`');
    expect(parsed.note).not.toContain('`npm install`');
  });
});

describe('worktree handler — keep / release', () => {
  it('locks a managed worktree with an afk-prefixed reason', async () => {
    const wtPath = join(afkRoot, 'important');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler(
      { action: 'keep', path: 'important', reason: 'unmerged spike' },
      SIGNAL,
    );
    expect(result.isError).toBeUndefined();
    const lockCall = mock.calls.find((c) => c.args.includes('lock'));
    expect(lockCall?.args).toEqual([
      '-C', repoRoot, 'worktree', 'lock', '--reason', 'afk: unmerged spike', wtPath,
    ]);
  });

  it('refuses paths outside .afk-worktrees/', async () => {
    const mock = makeMock(standardResponder(block(repoRoot)));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'keep', path: '/tmp/elsewhere' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('outside .afk-worktrees/');
    expect(result.content).toContain('/tmp/elsewhere');
    expect(mock.calls.some((c) => c.args.includes('lock'))).toBe(false);
  });

  it('refuses unregistered worktrees', async () => {
    const mock = makeMock(standardResponder(block(repoRoot)));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'keep', path: 'ghost' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('No registered git worktree');
  });

  it('accepts a repo-relative .afk-worktrees path', async () => {
    const wtPath = join(afkRoot, 'important');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    // Use join() so the path separator is platform-correct (backslash on Windows).
    const result = await handler(
      { action: 'keep', path: join('.afk-worktrees', 'important'), reason: 'unmerged spike' },
      SIGNAL,
    );
    expect(result.isError).toBeUndefined();
    const lockCall = mock.calls.find((c) => c.args.includes('lock'));
    expect(lockCall?.args.at(-1)).toBe(wtPath);
  });

  it('refuses a relative .. path-traversal escaping .afk-worktrees/', async () => {
    const mock = makeMock(standardResponder(block(repoRoot)));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'keep', path: '../../etc' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('outside .afk-worktrees/');
    expect(result.content).toContain('../../etc');
    expect(mock.calls.some((c) => c.args.includes('lock'))).toBe(false);
  });

  it('release unlocks a managed worktree', async () => {
    const wtPath = join(afkRoot, 'kept');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath, { locked: true })}\n`));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'release', path: 'kept' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const unlockCall = mock.calls.find((c) => c.args.includes('unlock'));
    expect(unlockCall?.args).toEqual(['-C', repoRoot, 'worktree', 'unlock', wtPath]);
  });

  // #4875: release on a worktree that is not locked must succeed (idempotent).
  // The requested end-state (unlocked) already holds — no git call needed.
  it('release on an already-unlocked worktree returns success with a note (#4875)', async () => {
    const wtPath = join(afkRoot, 'not-locked');
    // Porcelain does NOT include 'locked' for this entry.
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'release', path: 'not-locked' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(String(result.content)) as { locked: boolean; note: string };
    expect(parsed.locked).toBe(false);
    expect(parsed.note).toMatch(/already unlocked/i);
    // Must NOT call git worktree unlock — the worktree isn't locked.
    expect(mock.calls.some((c) => c.args.includes('unlock'))).toBe(false);
  });

  // #5387: keep on an already-locked worktree must succeed without calling
  // git worktree lock again (symmetric guard to release's unlocked check).
  it('keep on an already-locked worktree returns success with a note (#5387)', async () => {
    const wtPath = join(afkRoot, 'already-locked');
    // Porcelain includes 'locked' for this entry.
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath, { locked: true })}\n`));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'keep', path: 'already-locked', reason: 'still needed' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(String(result.content)) as { locked: boolean; note: string };
    expect(parsed.locked).toBe(true);
    expect(parsed.note).toMatch(/already locked/i);
    // Must NOT call git worktree lock — it's already locked.
    expect(mock.calls.some((c) => c.args.includes('lock'))).toBe(false);
  });
});

describe('worktree handler — remove guards', () => {
  it('refuses a locked worktree', async () => {
    const wtPath = join(afkRoot, 'locked-wt');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath, { locked: true })}\n`));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'locked-wt' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('locked');
    expect(mock.calls.some((c) => c.args.includes('remove'))).toBe(false);
  });

  it('refuses a locked worktree even when force: true is passed (lock check wins)', async () => {
    const wtPath = join(afkRoot, 'locked-force-wt');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath, { locked: true })}\n`));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'locked-force-wt', force: true }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('locked');
    expect(mock.calls.some((c) => c.args.includes('remove'))).toBe(false);
  });

  it('refuses a relative .. path-traversal escaping .afk-worktrees/', async () => {
    const mock = makeMock(standardResponder(block(repoRoot)));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: '../../etc' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('outside .afk-worktrees/');
    expect(mock.calls.some((c) => c.args.includes('remove'))).toBe(false);
  });

  it('refuses a dirty worktree without force', async () => {
    const wtPath = join(afkRoot, 'dirty-wt');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('status')) return { stdout: ' M file.ts\n', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'dirty-wt' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('uncommitted changes');
  });

  it('refuses a worktree with commits ahead without force', async () => {
    const wtPath = join(afkRoot, 'ahead-wt');
    await fs.mkdir(wtPath, { recursive: true });
    await fs.writeFile(
      join(wtPath, '.afk-worktree-meta.json'),
      JSON.stringify({ owner: 'agent', createdAt: new Date().toISOString(), baseSha: 'base123' }),
    );
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      if (call.args.includes('rev-parse') && call.args.includes('HEAD') && call.args.includes(wtPath)) {
        return { stdout: 'tip456\n', stderr: '' };
      }
      if (call.args.includes('rev-list')) return { stdout: '2\n', stderr: '' };
      // log @{upstream}..HEAD → non-empty means commits are NOT yet pushed
      if (call.args.includes('log')) return { stdout: 'tip456 some unpushed commit\n', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'ahead-wt' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('commit(s) ahead');
  });

  // #4829: when every commit ahead of base is already on the remote (pushed /
  // merged), allow removal without force — the branch ref survives, so the
  // work is durable.
  it('removes a worktree with commits ahead without force when all commits are pushed (#4829)', async () => {
    const wtPath = join(afkRoot, 'ahead-pushed-wt');
    await fs.mkdir(wtPath, { recursive: true });
    await fs.writeFile(
      join(wtPath, '.afk-worktree-meta.json'),
      JSON.stringify({ owner: 'agent', createdAt: new Date().toISOString(), baseSha: 'base123' }),
    );
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      if (call.args.includes('rev-parse') && call.args.includes('HEAD') && call.args.includes(wtPath)) {
        return { stdout: 'tip456\n', stderr: '' };
      }
      if (call.args.includes('rev-list')) return { stdout: '2\n', stderr: '' };
      // log @{upstream}..HEAD → empty means all commits are upstream-reachable
      if (call.args.includes('log')) return { stdout: '', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'ahead-pushed-wt' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const removeCall = mock.calls.find((c) => c.args.includes('remove'));
    expect(removeCall).toBeDefined();
    // Must NOT pass --force
    expect(removeCall?.args).not.toContain('--force');
  });

  // #759 (second removal path): a tree whose only content is a non-rebuildable
  // ignored file (`.env`) reads clean to bare `status --porcelain` and used to
  // reach `git worktree remove` undefended.
  it('refuses a worktree holding a non-rebuildable ignored file without force', async () => {
    const wtPath = join(afkRoot, 'dotenv-wt');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('--ignored')) return { stdout: '!! .env\n', stderr: '' };
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'dotenv-wt' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('non-rebuildable ignored files');
    expect(mock.calls.some((c) => c.args.includes('remove'))).toBe(false);
  });

  it('force removes a worktree holding a non-rebuildable ignored file with --force', async () => {
    const wtPath = join(afkRoot, 'dotenv-force-wt');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('--ignored')) return { stdout: '!! .env\n', stderr: '' };
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'dotenv-force-wt', force: true }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const removeCall = mock.calls.find((c) => c.args.includes('remove'));
    expect(removeCall?.args).toContain('--force');
  });

  it('removes a clean worktree and preserves the branch', async () => {
    const wtPath = join(afkRoot, 'clean-wt');
    const mock = makeMock(
      standardResponder(`${block(repoRoot)}\n\n${block(wtPath, { branch: 'refs/heads/afk/clean-wt' })}\n`),
    );
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'clean-wt' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const removeCall = mock.calls.find((c) => c.args.includes('remove'));
    expect(removeCall?.args).toEqual(['-C', repoRoot, 'worktree', 'remove', wtPath]);
    // No --force, no branch -d.
    expect(removeCall?.args).not.toContain('--force');
    expect(mock.calls.some((c) => c.args.includes('branch') && c.args.includes('-d'))).toBe(false);
  });

  it('force removes a dirty worktree with --force', async () => {
    const wtPath = join(afkRoot, 'force-wt');
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('status')) return { stdout: ' M dirty.ts\n', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'force-wt', force: true }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const removeCall = mock.calls.find((c) => c.args.includes('remove'));
    expect(removeCall?.args).toContain('--force');
  });
});

// Item 4 (handler path): the `worktree` tool `remove` action on a scratch-only tree.
// The existing remove tests cover .env and dirty/clean/force paths. These tests pin
// that the ignored-file probe on `.afk-scratch/` lines is the decisive signal when
// a tree's only content is scratch files, and that the scratchDisposable opt-in
// (read by the probe from meta) controls whether the removal is allowed or refused.
describe('worktree handler — remove with .afk-scratch/ (item 4)', () => {
  // A scratch-only tree WITHOUT scratchDisposable opt-in must be refused: the
  // probe sees `!! .afk-scratch/file` and has no opt-in meta to skip it.
  it('refuses removal of a scratch-only tree without scratchDisposable opt-in', async () => {
    const wtPath = join(afkRoot, 'scratch-no-optin');
    await fs.mkdir(wtPath, { recursive: true });
    // No .afk-worktree-meta.json written — missing meta → no opt-in.
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('--ignored')) {
        return { stdout: '!! .afk-scratch/\n!! .afk-scratch/notes.md\n', stderr: '' };
      }
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'scratch-no-optin' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('non-rebuildable ignored files');
    expect(mock.calls.some((c) => c.args.includes('remove'))).toBe(false);
  });

  // A scratch-only tree with meta present but scratchDisposable: false (explicit opt-out)
  // must also be refused — the probe sees `!! .afk-scratch/` and the meta has no opt-in.
  it('refuses removal of a scratch-only tree with scratchDisposable: false in meta', async () => {
    const wtPath = join(afkRoot, 'scratch-explicit-optout');
    await fs.mkdir(wtPath, { recursive: true });
    await fs.writeFile(
      join(wtPath, '.afk-worktree-meta.json'),
      JSON.stringify({ owner: 'agent', scratchDisposable: false, createdAt: new Date().toISOString(), baseSha: 'abc' }),
    );
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('--ignored')) {
        return { stdout: '!! .afk-scratch/\n!! .afk-scratch/notes.md\n', stderr: '' };
      }
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'scratch-explicit-optout' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('non-rebuildable ignored files');
    expect(mock.calls.some((c) => c.args.includes('remove'))).toBe(false);
  });

  // A scratch-only tree WITH scratchDisposable: true in meta IS allowed.
  // The probe reads the meta, sees the opt-in, and skips .afk-scratch/ lines.
  it('allows removal of a scratch-only tree with scratchDisposable opt-in', async () => {
    const wtPath = join(afkRoot, 'scratch-opted-in');
    await fs.mkdir(wtPath, { recursive: true });
    await fs.writeFile(
      join(wtPath, '.afk-worktree-meta.json'),
      JSON.stringify({ owner: 'agent', scratchDisposable: true, createdAt: new Date().toISOString(), baseSha: 'abc' }),
    );
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('--ignored')) {
        return { stdout: '!! .afk-scratch/\n!! .afk-scratch/pr-body.md\n', stderr: '' };
      }
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'scratch-opted-in' }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const removeCall = mock.calls.find((c) => c.args.includes('remove'));
    expect(removeCall).toBeDefined();
  });

  // force: true bypasses the probe entirely, so even without opt-in the tree
  // is removed. The existing force tests cover this for .env; pin it for scratch.
  it('force removes a scratch-only tree without opt-in when force: true is passed', async () => {
    const wtPath = join(afkRoot, 'scratch-force');
    await fs.mkdir(wtPath, { recursive: true });
    const mock = makeMock(standardResponder(`${block(repoRoot)}\n\n${block(wtPath)}\n`, (call) => {
      if (call.args.includes('--ignored')) {
        return { stdout: '!! .afk-scratch/\n!! .afk-scratch/secret.md\n', stderr: '' };
      }
      if (call.args.includes('status')) return { stdout: '', stderr: '' };
      return undefined;
    }));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'remove', path: 'scratch-force', force: true }, SIGNAL);
    expect(result.isError).toBeUndefined();
    const removeCall = mock.calls.find((c) => c.args.includes('remove'));
    expect(removeCall?.args).toContain('--force');
  });
});

describe('worktree handler — errors surface as isError', () => {
  it('git failures return isError instead of throwing', async () => {
    const wtPath = join(afkRoot, 'boom');
    const mock = makeMock((call) => {
      if (call.args.includes('--git-common-dir')) return { stdout: `${repoRoot}/.git\n`, stderr: '' };
      if (call.args.includes('list') && call.args.includes('--porcelain')) {
        return { stdout: `${block(repoRoot)}\n\n${block(wtPath)}\n`, stderr: '' };
      }
      if (call.args.includes('lock')) throw new Error('git exploded');
      return { stdout: '', stderr: '' };
    });
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'keep', path: 'boom' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('git exploded');
  });

  it('unresolvable repo root returns isError', async () => {
    const mock = makeMock(() => { throw new Error('not a git repo'); });
    const handler = createWorktreeHandler('/nowhere', { execFile: mock });
    const result = await handler({ action: 'list' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Cannot resolve git repo root');
  });

  // #1915: the error message when the worktree tool is called from a non-git
  // directory must be actionable — tell the caller to pass an explicit `cwd`.
  it('non-git cwd error includes actionable hint to set cwd on subagent dispatch (#1915)', async () => {
    const mock = makeMock(() => {
      throw new Error('fatal: not a git repository (or any of the parent directories): .git');
    });
    const handler = createWorktreeHandler('/tmp/not-a-repo', { execFile: mock });
    const result = await handler({ action: 'list' }, SIGNAL);
    expect(result.isError).toBe(true);
    // Base error preserved
    expect(result.content).toContain('Cannot resolve git repo root');
    // Actionable hint: tells the caller to set cwd on dispatch
    expect(result.content).toMatch(/subagent.*dispatched.*without.*explicit.*cwd/i);
    expect(result.content).toMatch(/pass.*cwd.*project root|cwd.*set.*project root|cwd.*pointing.*git/i);
    // Mentions .afk-worktrees/ so the caller understands what the tool needs
    expect(result.content).toContain('.afk-worktrees/');
  });
});

// ---------------------------------------------------------------------------
// #3755: explicit `repo` parameter — resolve from a path other than session cwd
// ---------------------------------------------------------------------------

describe('worktree handler — explicit repo parameter (#3755)', () => {
  it('uses the repo parameter as the git anchor instead of session cwd', async () => {
    // Session cwd is not a git repo; repo points at the real repo.
    const mock = makeMock(standardResponder(''));
    // standardResponder answers --git-common-dir with repoRoot regardless of -C,
    // so we verify the -C argument is the explicit repo, not the (non-git) cwd.
    const handler = createWorktreeHandler('/home/user', { execFile: mock });
    const result = await handler({ action: 'list', repo: repoRoot }, SIGNAL);
    expect(result.isError).toBeFalsy();
    const gitCommonDirCall = mock.calls.find((c) => c.args.includes('--git-common-dir'));
    expect(gitCommonDirCall).toBeDefined();
    // -C <anchor> must be the explicit repo, not the handler's cwd
    const cIdx = gitCommonDirCall!.args.indexOf('-C');
    expect(gitCommonDirCall!.args[cIdx + 1]).toBe(repoRoot);
  });

  it('rejects a non-absolute repo path', async () => {
    const mock = makeMock(standardResponder(''));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'list', repo: 'relative/path' }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/absolute path/i);
  });

  it('rejects a non-string repo value', async () => {
    const mock = makeMock(standardResponder(''));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'list', repo: 42 }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/repo must be a string/i);
  });

  it('error when explicit repo exists but is not a git repo names the repo path and mentions the repo param', async () => {
    // repoRoot exists on disk (created in beforeEach) but we make git reject it.
    const mock = makeMock(() => { throw new Error('fatal: not a git repository'); });
    const handler = createWorktreeHandler('/home/user', { execFile: mock });
    const result = await handler({ action: 'list', repo: repoRoot }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain(`Cannot resolve git repo root from ${repoRoot}`);
    // Error message should mention the repo parameter so the user knows what to fix
    expect(result.content).toMatch(/\`repo\` parameter/i);
  });

  it('passes explicit repo through to create action (git -C uses explicit repo root)', async () => {
    const wtPath = join(afkRoot, 'feat-explicit');
    const mock = makeMock((call) => {
      if (call.args.includes('--git-common-dir')) return { stdout: `${repoRoot}/.git\n`, stderr: '' };
      if (call.args.includes('list') && call.args.includes('--porcelain')) {
        // No existing worktrees (collision check returns nothing)
        return { stdout: block(repoRoot), stderr: '' };
      }
      if (call.args.includes('add')) {
        return fs.mkdir(wtPath, { recursive: true }).then(() => ({ stdout: '', stderr: '' }));
      }
      if (call.args.includes('symbolic-ref')) throw new Error('not set');
      if (call.args.includes('--verify')) return { stdout: '', stderr: '' };
      if (call.args.includes('rev-parse')) return { stdout: 'deadbeef\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    // Session cwd is something non-git; explicit repo supplied
    const handler = createWorktreeHandler('/home/user', { execFile: mock, generateSuffix: () => '1234' });
    const result = await handler({ action: 'create', name: 'feat-explicit', repo: repoRoot }, SIGNAL);
    expect(result.isError).toBeFalsy();
    const addCall = mock.calls.find((c) => c.args.includes('add'));
    expect(addCall).toBeDefined();
    // git worktree add must run with -C <repoRoot> (the explicit repo root)
    expect(addCall!.args[1]).toBe(repoRoot);
  });

  it('returns a clear error when repo exists but git throws ENOENT', async () => {
    const enoentError = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    const mock = makeMock((call) => {
      if (call.args.includes('--git-common-dir')) throw enoentError;
      return { stdout: '', stderr: '' };
    });
    const handler = createWorktreeHandler('/home/user', {
      execFile: mock,
      stat: async (_p: string) => ({ isDirectory: () => true } as any),
    });
    const result = await handler({ action: 'list', repo: repoRoot }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Cannot resolve git repo root');
    expect(result.content).toContain('repo');
    expect(result.content).not.toContain('does not exist on disk');
  });

  it('omitting repo falls back to session cwd as before (backward compat)', async () => {
    const mock = makeMock(standardResponder(''));
    const handler = createWorktreeHandler(repoRoot, { execFile: mock });
    const result = await handler({ action: 'list' }, SIGNAL);
    expect(result.isError).toBeFalsy();
    const gitCommonDirCall = mock.calls.find((c) => c.args.includes('--git-common-dir'));
    expect(gitCommonDirCall).toBeDefined();
    const cIdx = gitCommonDirCall!.args.indexOf('-C');
    expect(gitCommonDirCall!.args[cIdx + 1]).toBe(repoRoot);
  });
});
