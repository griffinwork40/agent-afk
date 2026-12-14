import { lstatSync } from 'node:fs';
import { errorMessage, isEnoent } from '../../utils/errors.js';
import type { ParsedWorktree } from './worktree-sweep.classify.js';
import { type OrphanRetryState, readOrphanRetryState, saveOrphanRetryState } from './worktree-sweep.orphan-retry.js';
import type { ExecFileFn, SweepResult } from './worktree-sweep.js';

const RETRY_CAP = 5;
type CleanupOutcome = 'removed' | 'skipped' | 'failed';

function gitFailureDetail(err: unknown): string {
  // execFile's default error message echoes unquoted argv. Prefer Git's stderr.
  const failure = err as { stderr?: string; code?: string | number } | null;
  return failure?.stderr?.trim() || (failure?.code !== undefined ? `exit/error code ${failure.code}` : errorMessage(err));
}

/** Only proven absence is eligible; a dangling symlink is still an entry on disk. */
export function isMissingRegistrationPath(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return isEnoent(err);
  }
}

async function restoreLock(
  git: (...args: string[]) => ReturnType<ExecFileFn>,
  path: string,
  reason: string,
  warnings: string[],
): Promise<void> {
  try {
    await git('lock', '--reason', reason, '--', path);
  } catch (err) {
    warnings.push(`[WARN] Failed to restore the original worktree lock for ${path}: ${gitFailureDetail(err)}`);
  }
}

async function removeOrphanedRegistration(
  git: (...args: string[]) => ReturnType<ExecFileFn>,
  { path, locked, lockReason }: ParsedWorktree,
  failures: number,
  warnings: string[],
): Promise<CleanupOutcome> {
  if (locked && !lockReason?.startsWith('afk:')) {
    const reason = lockReason === undefined ? 'no reason' : JSON.stringify(lockReason);
    warnings.push(`[INFO] Skipping orphaned registration with external lock (${reason}): ${path}`);
    return 'skipped';
  }
  if (!isMissingRegistrationPath(path)) {
    warnings.push(`[INFO] Orphaned registration no longer confirmed missing — skipping: ${path}`);
    return 'skipped';
  }
  if (failures >= RETRY_CAP) {
    warnRetryCap(path, warnings);
    return 'skipped';
  }

  // Only restore a lock that this pass successfully unlocked.
  const reason = locked ? lockReason : undefined;
  if (reason !== undefined) {
    try {
      await git('unlock', '--', path);
    } catch (err) {
      warnings.push(`[WARN] Failed to unlock orphaned worktree ${path}; not removing it: ${gitFailureDetail(err)}`);
      return isMissingRegistrationPath(path) ? 'failed' : 'skipped';
    }
    if (!isMissingRegistrationPath(path)) {
      await restoreLock(git, path, reason, warnings);
      warnings.push(`[INFO] Orphaned registration no longer confirmed missing after unlock — skipping: ${path}`);
      return 'skipped';
    }
  }

  try {
    await git('remove', '--', path);
    return 'removed';
  } catch (err) {
    if (reason !== undefined) await restoreLock(git, path, reason, warnings);
    warnings.push(`[ERROR] Git could not remove orphaned registration ${path}: ${gitFailureDetail(err)}`);
    return isMissingRegistrationPath(path) ? 'failed' : 'skipped';
  }
}

function warnRetryCap(path: string, warnings: string[]): void {
  warnings.push(
    `[ERROR] Orphaned registration ${JSON.stringify(path)} reached ${RETRY_CAP} cleanup failures. ` +
    'Manual intervention required: run `git worktree list --porcelain` from the repo root ' +
    'and inspect the registration, its lock, and the checkout path before removing it.',
  );
}

/** Apply-only and all-scope only. Called under the sweep lock, even with zero missing entries. */
export async function sweepOrphanRegistrations(
  repoRoot: string,
  execFile: ExecFileFn,
  orphans: readonly ParsedWorktree[],
  result: SweepResult,
): Promise<void> {
  const { warnings } = result;
  let state: OrphanRetryState;
  try {
    state = await readOrphanRetryState(repoRoot);
  } catch (err) {
    warnings.push(`[WARN] Could not read orphan retry state for ${repoRoot}; skipping orphan cleanup: ${errorMessage(err)}`);
    return;
  }

  let changed = false;
  const missing = new Map(orphans.map((entry) => [entry.path, entry]));
  for (const [path, previous] of state) {
    const entry = missing.get(path);
    if (!entry || entry.head !== previous.head || entry.branch !== previous.branch) {
      state.delete(path);
      changed = true;
    }
  }

  const git = (...args: string[]) => execFile('git', ['-C', repoRoot, 'worktree', ...args]);
  for (const entry of orphans) {
    const { path, head, branch } = entry;
    const failures = state.get(path)?.failures ?? 0;
    const outcome = await removeOrphanedRegistration(git, entry, failures, warnings);
    if (outcome === 'removed') result.removed.push(path);
    if (outcome === 'removed' || (outcome === 'skipped' && !isMissingRegistrationPath(path))) {
      changed = state.delete(path) || changed;
    } else if (outcome === 'failed') {
      state.set(path, { head, branch, failures: failures + 1 });
      changed = true;
      if (failures + 1 === RETRY_CAP) warnRetryCap(path, warnings);
    }
  }

  if (changed) {
    try {
      await saveOrphanRetryState(repoRoot, state);
    } catch (err) {
      warnings.push(`[WARN] Could not save orphan retry state for ${repoRoot}: ${errorMessage(err)}`);
    }
  }
}
