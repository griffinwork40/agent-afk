/**
 * Temporary git repository on a named branch, for tests that depend on the
 * current branch. Never use the checkout under test for that: CI checks pull
 * requests out with a detached HEAD, and pushes to main on the default branch.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Run git in `cwd` with a fixed identity and no commit signing. */
export function runGit(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.email=test@test.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: ['ignore', 'ignore', 'ignore'], timeout: 10_000 },
  );
}

/** Create `<parentDir>/tmp-git-repo` with one empty commit on `branch`; returns its path. */
export function makeTmpGitRepo(parentDir: string, branch: string): string {
  const repoDir = join(parentDir, 'tmp-git-repo');
  mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, 'init', '-b', branch);
  runGit(repoDir, 'commit', '--allow-empty', '-m', 'init');
  return repoDir;
}
