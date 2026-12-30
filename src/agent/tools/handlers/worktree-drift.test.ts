import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ToolHandlerContext } from '../types.js';
import { writeFileHandler } from './write-file.js';
import { editFileHandler } from './edit-file.js';
import { patchApplyHandler } from './patch-apply.js';
import { bashHandler } from './bash.js';
import { bashCheckoutDenial } from './bash.worktree-drift.js';

const signal = new AbortController().signal;
let primary: string, own: string, sibling: string, gitDir: string;
let ctx: ToolHandlerContext;
const bound = (cwd: string): ToolHandlerContext => ({
  resolveBase: cwd, isolatedWorktreePath: cwd, allowAll: true, writeRoots: [primary],
});
const write = (file_path: string, content = 'wrong', context = ctx) =>
  writeFileHandler({ file_path, content }, signal, context);
const edit = (file_path: string) => editFileHandler({ file_path, old_string: 'initial', new_string: 'changed' }, signal, ctx);
const patch = (target: string) => patchApplyHandler({ changes: [
  { path: 'note', content: 'changed' }, { path: target, content: 'changed' },
] }, signal, ctx);

beforeEach(async () => {
  primary = await realpath(await mkdtemp(path.join(tmpdir(), 'repo with spaces-')));
  own = path.join(primary, '.afk-worktrees', 'child');
  sibling = `${own}-other`;
  gitDir = path.join(primary, '.git', 'worktrees', 'child1');
  await mkdir(gitDir, { recursive: true });
  for (const dir of [own, sibling, primary]) {
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'note'), 'initial');
  }
  await writeFile(path.join(own, '.git'), `gitdir: ${gitDir}\n`);
  await symlink(primary, path.join(own, 'main'), 'junction');
  await symlink(sibling, path.join(own, 'other'), 'junction');
  ctx = bound(own);
});
afterEach(async () => { await rm(primary, { recursive: true, force: true }); });

describe('explicit isolated checkout, including bypass and temp roots', () => {
  it.each(['main', 'other'])('denies all writes through %s, with no partial patch', async alias => {
    const root = alias === 'main' ? primary : sibling;
    for (const dir of [root, alias, path.relative(own, root)]) {
      for (const result of [await write(path.join(dir, 'missing', 'new')), await edit(path.join(dir, 'note')), await patch(path.join(dir, 'note'))]) {
        expect(result.isError, result.content).toBe(true);
        expect(result.content).toContain('isolated worktree');
      }
    }
    await expect(realpath(path.join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const dir of [root, own]) expect(await readFile(path.join(dir, 'note'), 'utf8')).toBe('initial');
  });

  it('rechecks dangling file links before creating parents', async () => {
    const target = path.join(primary, 'created');
    await symlink(target, path.join(own, 'dangling'), 'file');
    expect((await write('dangling')).isError).toBe(true);
    expect((await patch('dangling')).isError).toBe(true);
    await expect(realpath(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps simultaneous children independent and allows own writes, edits and patches', async () => {
    await Promise.all([own, sibling].map(async (cwd, i, roots) => {
      const context = bound(cwd);
      expect((await write('local', String(i), context)).isError).not.toBe(true);
      expect((await write(path.join(roots[1 - i]!, 'local'), 'wrong', context)).isError).toBe(true);
    }));
    expect(await readFile(path.join(own, 'local'), 'utf8')).toBe('0');
    expect(await readFile(path.join(sibling, 'local'), 'utf8')).toBe('1');
    expect((await edit('note')).isError).not.toBe(true);
    expect((await patch(path.join(own, 'local'))).isError).not.toBe(true);
    expect(await readFile(path.join(own, 'local'), 'utf8')).toBe('changed');
  });

  it('keeps two live child dispatchers independent on a shared OpenAI-compatible provider', async () => {
    const { OpenAICompatibleProvider } = await import('../../providers/openai-compatible/index.js');
    const provider = new OpenAICompatibleProvider();
    const roots = [own, sibling];
    const queries = roots.map(cwd => provider.query({
      prompt: (async function* () { yield { content: 'unused' }; })(),
      config: {
        model: 'gpt-4o-mini', apiKey: 'sk-test-key', permissionMode: 'bypassPermissions',
        cwd, isolatedWorktreePath: cwd, writeRoots: [primary],
      },
    }) as import('../../providers/openai-compatible/query.js').OpenAICompatibleQuery);
    try {
      await Promise.all(queries.map(async (query, i) => {
        const dispatcher = query.toolDispatcher!;
        const put = (id: string, file_path: string) => dispatcher.execute({
          id, name: 'write_file', input: { file_path, content: String(i) }, signal,
        });
        expect((await put(`own-${i}`, 'child.txt')).isError).not.toBe(true);
        const cross = await put(`cross-${i}`, path.join(roots[1 - i]!, 'child.txt'));
        expect(cross.isError, cross.content).toBe(true);
        expect(cross.content).toContain('isolated worktree');
      }));
      for (const [i, cwd] of roots.entries()) expect(await readFile(path.join(cwd, 'child.txt'), 'utf8')).toBe(String(i));
    } finally {
      for (const q of queries) q.close();
    }
  });

  it('does not infer isolation from cwd or narrow ordinary bypass', async () => {
    const ordinary = { resolveBase: own, allowAll: true };
    expect((await write(path.join(primary, 'ok'), 'ok', ordinary)).isError).not.toBe(true);
    expect((await bashHandler({ command: 'cd ../..' }, signal, ordinary)).isError).not.toBe(true);
  });
});

describe('pre-spawn checkout drift', () => {
  it('refuses foreground drift before even the first command runs', async () => {
    const result = await bashHandler({ command: `echo ran > marker; cd -- "${primary}"` }, signal, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('isolated worktree');
    await expect(realpath(path.join(own, 'marker'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects explicit checkout changes before background registration', async () => {
    const start = vi.fn(() => { throw new Error('unexpected spawn'); });
    const context = { ...ctx, processJobs: { start } as never };
    for (const command of [
      `cd '${primary}' && git status`, `pushd "${sibling}"`, 'cd -P ../..', 'pwd; cd main/src',
      'git -C other status', 'git -C src -C ../../.. status', 'cd src && git -C ../../.. status',
      `env X=1 git --no-pager -c a.b=c -C "${primary}" diff`,
      `git --work-tree='${sibling}' status`, 'git --work-tree ../.. status',
      `git --git-dir="${primary}/.git" status`, 'git --git-dir ../child-other/.git status',
      `git --git-dir "${primary}/.git/worktrees/other" status`,
      'git -C other/../child-other status', 'git -C main/src/.. status',
      'if cd other; then pwd; fi', 'git -C../child-other status',
      `git -C ${sibling.replace(/\\/g, '\\\\').replace(/ /g, '\\ ')} status`,
      // item 1 (#5939): in-script $VAR used as git -C target
      `x=${sibling}; git -C $x status`,
      `x=other; git -C $x status`,
      // item 3 (#5939): exec unwrap
      `exec git -C other status`,
      `exec git --work-tree='${sibling}' status`,
      // item 4 (#5939): GIT_DIR / GIT_WORK_TREE env selectors before git (relative paths)
      `GIT_DIR=../../.git git status`,
      `GIT_WORK_TREE=.. git status`,
      `GIT_DIR=../child-other/.git GIT_WORK_TREE=../child-other git status`,
      // remaining items (#5939 follow-up):
      // item 1b: unquoted $() / backtick in git -C / --git-dir stripped by tokenizer
      'git -C $(echo ..) status',
      'git -C `echo ..` status',
      'git --git-dir=`echo ..`/.git status',
      'git --git-dir $(echo ..) status',
      // item 2: git -C ~ / git -C ~/x
      'git -C ~ status',
      'git -C ~/other status',
      // item 3b: exec -a foo git -C ..
      'exec -a foo git -C other status',
      'exec --argv0 foo git -C other status',
      // item 4b: GIT_COMMON_DIR env selector
      'GIT_COMMON_DIR=../../.git git status',
      // #6098 item 2: tilde-prefixed GIT_DIR env selector and $VAR expanded to `~`
      'GIT_DIR=~/x git status',
      `x=~; git --git-dir $x status`,
    ]) {
      const result = await bashHandler({ command, run_in_background: true }, signal, context);
      expect(result.content, command).toContain('isolated worktree');
    }
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    '(cd src); git -C .. status',
    'cd src | cat; cd ..',
    'pushd src; popd +0; cd ..',
    'cat | cd src; cd ..',
    'pushd src && popd && git -C .. status',
    'pushd src; (popd); popd; cd ..',
    'pushd src >/dev/null; popd >/dev/null; cd ..',
    'echo "$(git -C .. status)"; cd src',
    'true |\n cd src\n git -C .. status',
    'true |& cd src; git -C .. status',
    'cd src & git -C .. status',
    'cd missing; git -C .. status',
    'cd missing && pwd; cd ..',
    'cd src; cd -; git -C .. status',
    'cd -; git status',
    'cd; git status',
    'cd ~; git status',
    'cd "$HOME"; git status',
    'env -C .. git status',
    'env --chdir=.. git status',
    'env -C src -C ../.. git status',
    'sudo -D .. git status',
    'builtin cd ..',
    'env -S "git -C .. status"',
    // env strips the inner quotes, so this is `git -C .. status`.
    `env -S 'git -C ".." status'`,
    `env -S "git -C '..' status"`,
    String.raw`env -S 'git -C \.\. status'`,
    `env -S 'git -C $HOME status'`,
    // $VAR inside a larger word, or unknown to the script, cannot be resolved.
    'x=..; git -C $x/other status',
    'git -C $HOME status',
    'git -C "$HOME" status',
    'git -C${HOME} status',
    'x=..; git --git-dir=$x/.git status',
    'git --work-tree $HOME status',
    'GIT_DIR=$HOME/.git git status',
    'GIT_WORK_TREE=$x git status',
    'env -iC .. git status',
    'env -i -C.. git status',
    'true | # c\ncd src\ngit -C .. status',
    'CDPATH=..; cd child-other',
    'export CDPATH=..; cd child-other',
    'cd src/deep; OLDPWD=../../..; cd -',
    Array.from({ length: 20 }, (_, i) => `cd missing${i}`).join('; '),
  ])('checks drift from the restored directory: %s', async command => {
    const start = vi.fn(() => { throw new Error('unexpected spawn'); });
    const context = { ...ctx, processJobs: { start } as never };
    const result = await bashHandler({ command, run_in_background: true }, signal, context);
    expect(result.content).toContain('isolated worktree');
    expect(start).not.toHaveBeenCalled();
  });

  it('bounds the cost of many cds into missing directories', async () => {
    const command = Array.from({ length: 20 }, (_, i) => `cd missing${i}`).join('; ');
    const startedAt = performance.now();
    const result = await bashHandler({ command, run_in_background: true }, signal, ctx);
    expect(performance.now() - startedAt).toBeLessThan(100);
    expect(result.content).toContain('cannot be resolved');
  });

  it('allows own selectors, linked git metadata, command arguments and reads', async () => {
    const start = vi.fn(() => { throw new Error('spawn reached'); });
    const context = { ...ctx, processJobs: { start } as never };
    for (const command of [
      `cd '${own}' && git status`, 'cd src && cd .. && git -C . diff', 'git -C src -C .. status',
      'cd src && git -C .. status', 'cd src && (cd ..) && git -C .. status',
      'cd src && pushd .. && popd && git -C .. status',
      'cd src && pushd .. && popd +0 && cd ..',
      'pushd src; popd +1; cd ..',
      'cd src || exit; cd .. | cat; cd ..',
      `echo '(cd ..)' "pushd src; popd; git -C .. status"`,
      `(cd src && echo ')' && git -C .. status)`,
      'cd src && echo "$(git -C .. status)" && cd ..',
      `git --git-dir='${gitDir}' --work-tree='${own}' status`, 'git --git-dir .git status',
      `cat '${primary}/note'`, `echo "cd ${primary}"`, 'git diff -C HEAD', 'git commit -C HEAD',
      'cd src; cd -; git -C . status', 'cd src; cd -; cd src', 'env -C src git -C .. status',
      'true |& cat; git status', 'echo ok 2>&1 | cat; cd src', 'sleep 1 &>/dev/null; cd src',
      'mkdir -p build && cd build && cd .. && ls', 'mkdir -p a/b && cd a/b && cd ../.. && git status',
      'echo "# not a comment" && cd src', 'cd src # cd ../..',
      `git -C ${own.replace(/\\/g, '\\\\').replace(/ /g, '\\ ')} status`, `cat <<'EOF'\ncd '${primary}'\nEOF`,
      // item 6 (#5939): env -S with no path traversal must not be a false deny
      "env -S 'ls -la'", "env -S 'git status'", "env -S 'git log --oneline'",
    ]) {
      start.mockClear();
      await bashHandler({ command, run_in_background: true }, signal, context);
      expect(start, command).toHaveBeenCalledOnce();
    }
  });
});

// #5941: directory states the guard must not assume were reached.
describe('bashCheckoutDenial directory-state uncertainty', () => {
  it.each([
    'git -C .. status',
    'false && mkdir -p a/b; cd a/b; git -C ../.. status',
    '(false && mkdir -p a/b); cd a/b; git -C ../.. status',
    'cd "$(dirname "$PWD")"; git status',
    // Windows treats backslashes as directory separators, POSIX as escapes.
    process.platform === 'win32' ? 'cd .\\..; git status' : 'cd .\\.; git status',
    process.platform === 'win32' ? 'cd src\\..\\..' : 'c\\d ..',
    'false && cd src; git -C .. status',
    'false || cd src; git -C .. status',
    // #5967 item 1: and-or list cd bypass — the conditional cd must not be assumed
    // to have moved the shell when a later command in the same list runs.
    'false && cd src || git -C .. status',
    'true || cd src && git -C .. status',
    'false && cd src || cd ..; git status',
    // #6096 item 1: cd may be skipped (&&-predecessor failed) or may have failed (||)
    // — guard must not assume the cd moved the shell when a later git runs.
    // Real shell: `cd missing` fails, `|| true` succeeds, `&& git` runs from original cwd.
    'cd missing || true && git -C .. status',
    // Real shell: subshell `(false && cd src)` exits non-zero; `||` fires; git runs from own.
    '(false && cd src) || git -C .. status',
    // Real shell: `false` → cd skipped → `||` fires → git runs in subshell from own.
    'false && cd src || (git -C .. status)',
    // The `cd` itself may not have run or may have failed, so a later `||` or `;`
    // still has to consider the directory before it.
    'true || echo x && false && cd src; git -C .. status',
    'true || echo x && cd missing; git -C .. status',
    'true || echo x && cd missing || git -C .. status',
    'true || echo x && false && cd src || git -C .. status',
    'true || cd src && cd sub && git -C ../.. status',
    // #6006: an unquoted substitution is an unknown part of its word, not a literal
    // directory name, and must not hide the command or option that follows it.
    'cd $(echo ..); git status', 'cd `echo ..`; git status', 'cd -- $(echo ..)',
    'pushd $(echo ..); git status', 'pushd `echo ..`; git status',
    'cd src/$(echo ../..)', 'git -C src/$(echo ../..) status', 'git -C$(echo ..) status',
    'env -C $(echo ..) git status', 'sudo -D $(echo ..) git status',
    'FOO=$(date) cd ..', 'FOO=$(date) git -C .. status', 'env FOO=$(date) git -C .. status',
    'git -c user.name=$(whoami) -C .. status', 'git $(echo --no-pager) -C .. status',
    'timeout $(echo 5) git -C .. status', '$(true) cd ..', '$(brew --prefix)/bin/git -C .. status',
    // the same inside and-or lists, whose `||` history must survive a subshell or substitution
    'true && cd $(echo ..)', 'false && cd src || cd $(echo ..)', 'false && cd src || git -C $(echo ..) status',
    'false && cd src || echo $(date) && git -C .. status', 'true || cd src && echo $(date) && git -C .. status',
    'true || cd src && echo $(git -C .. status)', 'true || cd src && (git -C .. status)',
    'true || cd src && (pwd) && git -C .. status', 'true || cd src && ls | cat && git -C .. status',
    // the shell expands a separate `~` operand
    'git --git-dir ~ status', 'git --work-tree ~ status', 'git --git-dir ~/x status', 'git --work-tree ~/x status',
    // #6098 item 1: unquoted substitution in a directory argument — guard cannot evaluate
    // whether the expansion stays in the checkout, so refuses. Intentional trade-off:
    // `git -C $(pwd) status` and `cd src/$(basename foo)` are false blocks, accepted because
    // the guard cannot distinguish in-checkout from out-of-checkout substitutions without
    // executing the shell.
    'git -C $(pwd) status', 'cd src/$(basename foo)',
    // #6098 item 2: tilde-prefixed GIT_DIR/GIT_WORK_TREE env selectors and $VAR expanded to `~`
    'GIT_DIR=~/x git status', 'x=~; git --git-dir $x status',
  ])('denies %s', command => {
    expect(bashCheckoutDenial(command, ctx)).toContain('isolated worktree');
  });

  it.each([
    'mkdir -p a/b && cd a/b && cd ../.. && git status', 'mkdir -p a/b; cd a/b; git -C ../.. status',
    'cd src || exit; cd .. | cat; cd ..', 'cd src && git -C .. status', 'cd src && cd .. && git -C . diff',
    'cd src && echo "$(git -C .. status)" && cd ..', 'echo "a\\b" && cd src', 'cd src; cd -; git -C . status',
    'cd src && pushd .. && popd && git -C .. status',
    // #6006: substitutions in ordinary commands stay allowed
    'git -C "" status', 'FOO=$(date) git status', 'git -c user.name=$(whoami) -C src status',
    'git checkout $(git rev-parse HEAD)', 'git diff $(git merge-base origin/main HEAD)..HEAD',
    'timeout $(echo 5) git status', '$(which git) status', 'kill $(lsof -ti :3000)',
    'ROOT=$(git rev-parse --show-toplevel); git -C $ROOT status', 'GIT_DIR=$(git rev-parse --git-dir) git status',
    'mkdir -p build/$(date +%s) && cd build && cd .. && git status', 'cd src && echo $(date) && git -C .. status',
    'cd src || exit 1; echo $(date); git -C .. status', 'cd src || echo no && ls $(pwd)',
    'true || cd src && git -C . log $(date)',
    // #6096 item 1 (fix): once a `cd` succeeds under `&&` after a `||`, the
    // `||`-divergent history is resolved — later `&&` commands check only the
    // post-cd cwd and must not be widened against the stale pre-`||` states.
    // Real shell: `true` short-circuits `||` (echo skipped never runs), `cd src` succeeds
    // under `&&`, git checks from src/..=own.
    'true || echo skipped && cd src && git -C .. status',
    // Real shell: `false` fires `|| true`, `cd src` succeeds under `&&`, git from src/..=own.
    'false || true && cd src && git -C .. status',
    // #6096 item 2: `!afterAndOr` branch (endList on semicolon) is exercised here.
    // Real shell: `false` → cd src skipped; semicolon resets list; git -C . = own (safe).
    'false && cd src; git -C . status',
  ])('allows %s', command => {
    expect(bashCheckoutDenial(command, ctx)).toBeUndefined();
  });
});
