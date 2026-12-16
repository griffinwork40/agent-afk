import { lstatSync } from 'node:fs';
import { errorMessage, isEnoent } from '../../utils/errors.js';
import { sanitizeForDisplay } from '../../utils/terminal-sanitize.js';
import { type ParsedWorktree, parseWorktreeList, shortBranchName } from './worktree-sweep.classify.js';
import { type OrphanRetryState, readOrphanRetryState, saveOrphanRetryState } from './worktree-sweep.orphan-retry.js';
import type { ExecFileFn, SweepCandidateSummary, SweepResult } from './worktree-sweep.js';

const RETRY_CAP = 5;
/** Bound for the pre-unlock re-read of `git worktree list` (Node's 1 MB default rejects on overflow). */
const LIST_MAX_BUFFER = 16 * 1024 * 1024;
type CleanupOutcome = 'removed' | 'skipped' | 'failed';
type GitWorktree = (...args: string[]) => ReturnType<ExecFileFn>;

/** `missing` is proven absence (ENOENT). Any other lstat error is `unknown`, never "present". */
export type RegistrationPresence = 'missing' | 'present' | 'unknown';

/** A dangling symlink is still an entry on disk, so it is `present`. */
export function probeRegistrationPath(path: string): RegistrationPresence {
  try {
    lstatSync(path);
    return 'present';
  } catch (err) {
    return isEnoent(err) ? 'missing' : 'unknown';
  }
}

/**
 * Quote untrusted text (foreign paths, lock reasons) for a warning line.
 * JSON escapes C0 controls but leaves DEL and C1 (incl. 8-bit CSI 0x9B) raw.
 */
export function quoteForWarning(text: string): string {
  // eslint-disable-next-line no-control-regex
  return JSON.stringify(text).replace(/[\x7f-\x9f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function gitFailureDetail(err: unknown): string {
  // execFile's default error message echoes unquoted argv. Prefer Git's stderr.
  const failure = err as { stderr?: string; code?: string | number } | null;
  const stderr = sanitizeForDisplay(String(failure?.stderr ?? ''));
  if (stderr) return stderr;
  return failure?.code !== undefined
    ? `exit/error code ${sanitizeForDisplay(String(failure.code))}`
    : sanitizeForDisplay(errorMessage(err));
}

function isAfkLock(reason: string | undefined): reason is string {
  return reason?.startsWith('afk:') === true;
}

function isExternallyLocked({ locked, lockReason }: ParsedWorktree): boolean {
  return locked && !isAfkLock(lockReason);
}

function describeLock(reason: string | undefined): string {
  return reason === undefined ? 'no reason' : quoteForWarning(reason);
}

/** Preview row for a missing registration. Externally locked ones carry a blocker and are not prunable. */
export function orphanRegistrationCandidate(entry: ParsedWorktree): SweepCandidateSummary {
  const external = isExternallyLocked(entry);
  return {
    path: entry.path,
    verdict: external ? 'locked' : 'orphaned-registration',
    owner: 'unknown',
    ageMs: 0,
    branch: shortBranchName(entry.branch),
    lockReason: entry.lockReason,
    blocker: external
      ? `checkout missing but locked outside afk (${describeLock(entry.lockReason)}); not removed — inspect with git worktree list --porcelain`
      : '',
  };
}

type LockState = 'gone' | { locked: boolean; reason: string | undefined };

/** Fresh lock state for one registration. Throws on any git failure (caller fails safe). */
async function readCurrentLock(repoRoot: string, execFile: ExecFileFn, path: string): Promise<LockState> {
  const { stdout } = await execFile(
    'git', ['-C', repoRoot, 'worktree', 'list', '--porcelain', '-z'], { maxBuffer: LIST_MAX_BUFFER },
  );
  const entry = parseWorktreeList(stdout).find((e) => e.path === path);
  return entry === undefined ? 'gone' : { locked: entry.locked, reason: entry.lockReason };
}

/** After a failed step, only proven absence charges the retry budget. */
function failureOutcome(path: string): CleanupOutcome {
  return probeRegistrationPath(path) === 'missing' ? 'failed' : 'skipped';
}

async function restoreLock(git: GitWorktree, path: string, reason: string, warnings: string[]): Promise<void> {
  try {
    await git('lock', '--reason', reason, '--', path);
  } catch (err) {
    warnings.push(`[WARN] Failed to restore the original worktree lock for ${quoteForWarning(path)}: ${gitFailureDetail(err)}`);
  }
}

interface CleanupContext {
  repoRoot: string;
  execFile: ExecFileFn;
  git: GitWorktree;
  warnings: string[];
}

async function removeOrphanedRegistration(
  { repoRoot, execFile, git, warnings }: CleanupContext,
  entry: ParsedWorktree,
  failures: number,
): Promise<CleanupOutcome> {
  const { path } = entry;
  const shown = quoteForWarning(path);
  if (isExternallyLocked(entry)) {
    warnings.push(`[INFO] Skipping orphaned registration with external lock (${describeLock(entry.lockReason)}): ${shown}`);
    return 'skipped';
  }
  if (probeRegistrationPath(path) !== 'missing') {
    warnings.push(`[INFO] Orphaned registration no longer confirmed missing — skipping: ${shown}`);
    return 'skipped';
  }
  if (failures >= RETRY_CAP) {
    warnRetryCap(path, warnings);
    return 'skipped';
  }

  // Re-read the lock right before acting: an operator may have locked,
  // relocked or released it since the listing. Act only on what is seen now.
  let lock: LockState;
  try {
    lock = await readCurrentLock(repoRoot, execFile, path);
  } catch (err) {
    warnings.push(`[WARN] Could not re-read the lock for orphaned registration ${shown}; not removing it: ${gitFailureDetail(err)}`);
    return 'skipped';
  }
  if (lock === 'gone') return 'skipped';
  if (lock.locked && (lock.reason !== entry.lockReason || !isAfkLock(lock.reason))) {
    warnings.push(`[INFO] Lock on orphaned registration changed since listing (now ${describeLock(lock.reason)}) — skipping: ${shown}`);
    return 'skipped';
  }

  // Only restore a lock that was observed just now and unlocked by this pass.
  const reason = lock.locked ? lock.reason : undefined;
  if (reason !== undefined) {
    try {
      await git('unlock', '--', path);
    } catch (err) {
      warnings.push(`[WARN] Failed to unlock orphaned worktree ${shown}; not removing it: ${gitFailureDetail(err)}`);
      return failureOutcome(path);
    }
    if (probeRegistrationPath(path) !== 'missing') {
      await restoreLock(git, path, reason, warnings);
      warnings.push(`[INFO] Orphaned registration no longer confirmed missing after unlock — skipping: ${shown}`);
      return 'skipped';
    }
  }

  try {
    await git('remove', '--', path);
    return 'removed';
  } catch (err) {
    if (reason !== undefined) await restoreLock(git, path, reason, warnings);
    warnings.push(`[ERROR] Git could not remove orphaned registration ${shown}: ${gitFailureDetail(err)}`);
    return failureOutcome(path);
  }
}

function warnRetryCap(path: string, warnings: string[]): void {
  warnings.push(
    `[ERROR] Orphaned registration ${quoteForWarning(path)} reached ${RETRY_CAP} cleanup failures. ` +
    'Manual intervention required: run `git worktree list --porcelain` from the repo root ' +
    'and inspect the registration, its lock, and the checkout path before removing it.',
  );
}

/**
 * Apply-only and all-scope only. Called under the sweep lock, even with zero missing entries.
 * `uncertain` holds registrations whose presence probe failed (EACCES, EIO): their budget is kept.
 */
export async function sweepOrphanRegistrations(
  repoRoot: string,
  execFile: ExecFileFn,
  orphans: readonly ParsedWorktree[],
  result: SweepResult,
  uncertain: ReadonlySet<string> = new Set(),
): Promise<void> {
  const { warnings } = result;
  const shownRoot = quoteForWarning(repoRoot);
  let state: OrphanRetryState;
  try {
    state = await readOrphanRetryState(repoRoot);
  } catch (err) {
    warnings.push(`[WARN] Could not read orphan retry state for ${shownRoot}; skipping orphan cleanup: ${sanitizeForDisplay(errorMessage(err))}`);
    return;
  }

  let changed = false;
  const missing = new Map(orphans.map((entry) => [entry.path, entry]));
  for (const [path, previous] of state) {
    const entry = missing.get(path);
    if (!entry && uncertain.has(path)) continue;
    if (!entry || entry.head !== previous.head || entry.branch !== previous.branch) {
      state.delete(path);
      changed = true;
    }
  }

  const git: GitWorktree = (...args) => execFile('git', ['-C', repoRoot, 'worktree', ...args]);
  const ctx: CleanupContext = { repoRoot, execFile, git, warnings };
  for (const entry of orphans) {
    const { path, head, branch } = entry;
    const failures = state.get(path)?.failures ?? 0;
    const outcome = await removeOrphanedRegistration(ctx, entry, failures);
    if (outcome === 'removed') result.removed.push(path);
    if (outcome === 'removed' || (outcome === 'skipped' && probeRegistrationPath(path) === 'present')) {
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
      warnings.push(`[WARN] Could not save orphan retry state for ${shownRoot}: ${sanitizeForDisplay(errorMessage(err))}`);
    }
  }
}
