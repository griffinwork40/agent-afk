/**
 * Reusable primitives for afk-managed git worktrees.
 *
 * Factored out of `handlers/worktree.ts` so BOTH the `worktree` lifecycle tool
 * AND the `agent` tool's `isolation: "worktree"` path (subagent-executor.ts)
 * create and tear down worktrees through the SAME git argv + meta protocol —
 * `.afk-worktrees/<slug>` trees carrying `.afk-worktree-meta.json`, reclaimed
 * by the sweep engine (`worktree-sweep.ts`).
 *
 * Invariant: the git argv emitted here must stay byte-identical to what the
 * `worktree` handler emitted before this extraction — `worktree.test.ts`
 * asserts exact argv, and any drift silently changes the sweep engine's
 * contract. Every git call goes through an injectable {@link ExecFileFn}
 * (mocked in tests); nothing here shells out except through it.
 *
 * @module agent/tools/handlers/worktree-managed
 */

import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import { join, resolve, isAbsolute, dirname } from 'node:path';
import type { ExecFileFn } from '../../worktree/worktree-sweep.js';
import { registerWorktreeRoot } from '../../worktree/worktree-root-registry.js';
import { writeJsonFileAsync } from '../../../utils/json-file.js';
import { probeNonRebuildableIgnoredFiles } from '../../worktree/worktree-ignored-probe.js';
import { env } from '../../../config/env.js';
import { errorMessage } from '../../../utils/errors.js';
import { debugLog } from '../../../utils/debug.js';
import { sleep } from '../../../utils/sleep.js';
import { ensureAfkExcludes } from '../../worktree/worktree-scratch.js';
import { runWorktreeSetup, type SetupCommandRunner, type WorktreeSetupResult } from '../../worktree/worktree-setup.js';

/** Default git runner. Exported so callers without their own can reuse it. */
export const defaultExecFile: ExecFileFn = promisify(execFileCallback) as ExecFileFn;

export interface RepoContext {
  /** MAIN checkout root (resolved via --git-common-dir, worktree-safe). */
  repoRoot: string;
  /** `<repoRoot>/.afk-worktrees` — where all managed trees live. */
  afkWorktreesRoot: string;
}

/**
 * Resolve the repo root from `cwd` via `--git-common-dir` so the answer is the
 * MAIN checkout even when `cwd` itself is a linked worktree. Throws when `cwd`
 * is not inside a git repository.
 *
 * When `explicitRepo` is provided (an absolute path supplied by the caller),
 * it is used as the anchor for `--git-common-dir` instead of `cwd`. This lets
 * the `worktree` tool work when the session cwd is not inside any git repo
 * (e.g. daemon tasks running with cwd $HOME, research sessions in scratch dirs).
 */
export async function resolveRepoContext(
  execFile: ExecFileFn,
  cwd: string,
  explicitRepo?: string,
): Promise<RepoContext> {
  const anchor = explicitRepo ?? cwd;
  const result = await execFile('git', ['--no-optional-locks', '-C', anchor, 'rev-parse', '--git-common-dir']);
  const raw = result.stdout.trim();
  if (!raw) throw new Error('Not in a git repository.');
  const absoluteGitDir = isAbsolute(raw) ? raw : resolve(anchor, raw);
  const repoRoot = dirname(absoluteGitDir);
  return { repoRoot, afkWorktreesRoot: join(repoRoot, '.afk-worktrees') };
}

/** Lowercase-kebab sanitization for worktree slugs / branch fragments. */
export function sanitizeSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80);
}

/**
 * Probe for the remote's default branch ref (e.g. `origin/main`) at `repoRoot`
 * without hitting the network. Tries `refs/remotes/origin/HEAD` first (set by
 * `git clone`), then the conventional `origin/main` / `origin/master` tracking
 * refs. Returns `undefined` when no remote default is discoverable (local-only
 * repo, or no `origin` remote configured).
 *
 * All calls are local ref reads — no fetch. The returned value is a short
 * tracking-ref name (e.g. `"origin/main"`), not a SHA — callers resolve it.
 *
 * **Limitations (acceptable for current use-cases):**
 * - Only the `origin` remote is probed; repos with a differently-named upstream
 *   (e.g. `upstream`, `github`) will return `undefined` even when a default branch
 *   is otherwise discoverable.
 * - The conventional-name fallback only checks `origin/main` and `origin/master`;
 *   other default-branch names (e.g. `origin/trunk`, `origin/develop`) are not
 *   tried and will also yield `undefined`.
 *
 * Exported only for testing.
 * @internal
 */
export async function detectRemoteDefaultRef(
  execFile: ExecFileFn,
  repoRoot: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFile('git', [
      '-C', repoRoot, 'symbolic-ref', '--short', '--quiet', 'refs/remotes/origin/HEAD',
    ]);
    const ref = stdout.trim();
    if (ref.length > 0) return ref; // e.g. "origin/main"
  } catch (err) {
    debugLog('[worktree-managed] detectRemoteDefaultRef: refs/remotes/origin/HEAD not set, trying conventional names:', errorMessage(err));
  }

  for (const candidate of ['origin/main', 'origin/master']) {
    try {
      const { stdout } = await execFile('git', [
        '-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`,
      ]);
      if (stdout.trim().length > 0) return candidate;
    } catch { /* tracking ref not present locally */ }
  }
  return undefined;
}

/**
 * Contract: resolve the DEFAULT base ref at `anchor` — the calling session's own
 * checkout — returning a concrete SHA.
 *
 * `git worktree add` must run from the MAIN repo root, so handing it the literal
 * `HEAD` resolves against the MAIN checkout's HEAD rather than the caller's. A
 * session working inside worktree A that requests a new tree with no explicit
 * base therefore silently got a branch based on main's tip (#760), while the
 * design intent is the opposite: `docs/proposals/first-class-worktree-isolation.md`
 * line 107 — "Base = HEAD of `this.currentCwd`'s repo".
 *
 * Resolving to a SHA here (rather than passing a ref through) is what makes the
 * base unambiguous at the add site, which runs with a different `-C`.
 *
 * Documented fallback: when the anchor has no resolvable HEAD (not a git repo, or
 * an unborn branch) this returns the literal `'HEAD'` — the pre-#760 behaviour —
 * so the change can never turn a previously working create into a failure.
 *
 * #2749: prefer the remote's default branch over the mutable local `HEAD`. When
 * multiple concurrent sessions share the same main checkout, `HEAD` is a live
 * pointer that changes under each git checkout/merge/rebase, causing different
 * sessions to silently receive different bases. `origin/HEAD` (or the conventional
 * `origin/main` / `origin/master` fallback) is only updated by `git fetch`, which
 * is far less frequent and never triggered by local workspace operations — making
 * it a stable, session-safe default. The fallback to local `HEAD` is preserved so
 * local-only repos (no remote) continue to work unchanged.
 */
export async function resolveAnchorBaseRef(
  execFile: ExecFileFn,
  anchor: string,
): Promise<string> {
  // #2749: try the remote default branch first (stable across concurrent sessions).
  try {
    const remoteRef = await detectRemoteDefaultRef(execFile, anchor);
    if (remoteRef !== undefined) {
      const out = await execFile('git', ['--no-optional-locks', '-C', anchor, 'rev-parse', remoteRef]);
      const sha = out.stdout.trim();
      if (sha) return sha;
    }
  } catch { /* fall through to local HEAD */ }

  // Fall back to the local HEAD (backward-compat for repos with no remote).
  try {
    const out = await execFile('git', ['--no-optional-locks', '-C', anchor, 'rev-parse', 'HEAD']);
    const sha = out.stdout.trim();
    if (sha) return sha;
  } catch { /* fall through to the literal ref */ }
  return 'HEAD';
}

export interface CreateManagedWorktreeArgs {
  execFile: ExecFileFn;
  /** MAIN repo root (from {@link resolveRepoContext}). */
  repoRoot: string;
  /** Absolute checkout path (caller confines it under `.afk-worktrees/`). */
  worktreePath: string;
  /** Full branch name to create, e.g. `afk/my-feature`. */
  branch: string;
  /** Git ref the new branch is based on, e.g. `HEAD`. */
  baseRef: string;
  /** Meta `owner` tag. Default `'agent'`. */
  owner?: string;
  /** Session abort signal; cancels a running repo-declared setup (#3601). */
  signal?: AbortSignal;
  /** Injectable setup command runner (tests). */
  setupRunner?: SetupCommandRunner;
}

export interface ManagedWorktreeInfo {
  path: string;
  branch: string;
  baseRef: string;
  /** Resolved SHA of `baseRef` at creation ('' if rev-parse failed). */
  baseSha: string;
  /**
   * Outcome of the repo-declared `.afk/worktree-setup.json` (#3601). Absent
   * when the repo declares nothing, so undeclared repos see the exact
   * pre-#3601 shape.
   */
  setup?: WorktreeSetupResult;
}

/**
 * Create a worktree + branch and stamp `.afk-worktree-meta.json`.
 *
 * Emits `git worktree add -b <branch> <path> <baseRef>`, then best-effort
 * `rev-parse <baseRef>` (for `baseSha`) and the meta write — neither of which
 * fails the create (mirrors the pre-extraction handler behavior exactly).
 * Finally runs the repo's opt-in setup declaration, if any (#3601).
 */
export async function createManagedWorktree(
  args: CreateManagedWorktreeArgs,
): Promise<ManagedWorktreeInfo> {
  const { execFile, repoRoot, worktreePath, branch, baseRef } = args;
  await execFile('git', [
    '-C', repoRoot, 'worktree', 'add', '-b', branch, worktreePath, baseRef,
  ]);
  // The sweep is per-root, so a root the daemon never resolves is a root whose
  // trees leak forever (#761). This covers the `worktree` tool's create action
  // and the agent tool's isolation path, which both funnel through here — but
  // it is NOT the only registration site: the `afk -w` session launcher
  // (cli/commands/interactive/worktree.ts) builds a managed tree with its own
  // `git worktree add` and registers alongside it. Any future managed-create
  // path must do the same. Awaited but non-throwing, so it orders before the
  // meta write without being able to fail the create.
  await registerWorktreeRoot(repoRoot);
  // Shared info/exclude entries: `/.afk-scratch/` (hidden from git status, but
  // disposable only because the meta below opts this tree in; the probe
  // requires each tree's own opt-in) and `/.afk-worktree-meta.json` (applies to
  // every tree, so the meta file alone never reads as dirty). Never throws.
  await ensureAfkExcludes(execFile, repoRoot);
  // Meta write is what makes this tree a first-class citizen of the sweep
  // protocol (age from createdAt, PID liveness). Best-effort: never fail the
  // create over the rev-parse or the write.
  let baseSha = '';
  try {
    const sha = await execFile('git', ['--no-optional-locks', '-C', repoRoot, 'rev-parse', baseRef]);
    baseSha = sha.stdout.trim();
  } catch { /* non-fatal */ }
  try {
    await writeJsonFileAsync(join(worktreePath, '.afk-worktree-meta.json'), {
      owner: args.owner ?? 'agent',
      pid: process.pid,
      createdAt: new Date().toISOString(),
      baseSha,
      baseBranch: baseRef,
      scratchDisposable: true,
    });
  } catch { /* best-effort */ }
  // Invariant (#3601): setup runs only AFTER the meta write, so the sweep
  // never sees a meta-less tree mid-setup, and runWorktreeSetup never throws,
  // so a setup failure can never reach createIsolatedWorktree's
  // LOCK_CONTENTION retry and re-run `git worktree add` on a live branch.
  const setup = await runWorktreeSetup({
    worktreePath,
    ...(args.signal !== undefined ? { signal: args.signal } : {}),
    ...(args.setupRunner !== undefined ? { runCommand: args.setupRunner } : {}),
  });
  return { path: worktreePath, branch, baseRef, baseSha, ...(setup.status !== 'none' ? { setup } : {}) };
}

/** True when the worktree has uncommitted changes (unreadable → dirty). */
export async function isManagedWorktreeDirty(
  execFile: ExecFileFn,
  worktreePath: string,
): Promise<boolean> {
  try {
    const status = await execFile('git', ['--no-optional-locks', '-C', worktreePath, 'status', '--porcelain']);
    return status.stdout.trim().length > 0;
  } catch {
    return true; // unreadable → treat as dirty (safe fallback)
  }
}

/**
 * Commits the worktree HEAD is ahead of its recorded base.
 *
 * Returns `{ ahead: number, errorMessage?: string }`.
 * - When meta is missing or baseSha is empty, returns `{ ahead: 0 }` (unknowable
 *   without it; the dirty/lock guards cover this path).
 * - When the rev-list git command FAILS, returns `{ ahead: 1, errorMessage }` to
 *   satisfy INV-037: commitsUnpushed fails SAFE — never derive zero-ahead from
 *   a git error. The sentinel 1 causes the caller to treat the tree as having
 *   uncommitted work and refuse removal.
 */
export async function managedWorktreeCommitsAhead(
  execFile: ExecFileFn,
  repoRoot: string,
  worktreePath: string,
): Promise<{ ahead: number; errorMessage?: string }> {
  let metaBaseSha: string | undefined;
  try {
    const metaRaw = await fs.readFile(join(worktreePath, '.afk-worktree-meta.json'), 'utf-8');
    const meta = JSON.parse(metaRaw) as { baseSha?: string };
    metaBaseSha = meta.baseSha ?? undefined;
  } catch {
    // No meta file — unknowable, same as empty baseSha.
  }
  if (!metaBaseSha) return { ahead: 0 };
  try {
    const head = await execFile('git', ['--no-optional-locks', '-C', worktreePath, 'rev-parse', 'HEAD']);
    const count = await execFile('git', [
      '--no-optional-locks', '-C', repoRoot, 'rev-list', `${metaBaseSha}..${head.stdout.trim()}`, '--count',
    ]);
    const n = parseInt(count.stdout.trim(), 10);
    return { ahead: Number.isInteger(n) && n >= 0 ? n : 1 };
  } catch (err) {
    // INV-037: rev-list failed — preserve by reporting ahead=1, never 0.
    return { ahead: 1, errorMessage: errorMessage(err) };
  }
}

/** Discriminated outcome of {@link removeManagedWorktreeGuarded}. */
export type GuardedRemoveOutcome =
  | { removed: true; branchPreserved: string | null }
  | { removed: false; reason: 'dirty' }
  | { removed: false; reason: 'commits-ahead'; commitsAhead: number }
  /**
   * `detail` is the repo-relative path of the non-rebuildable ignored entry
   * that triggered the refusal (e.g. `app/.env`, `myapp/.build/Secrets.json`),
   * or the git-error string when `because === 'git-failed'`.
   */
  | { removed: false; reason: 'ignored-local-state'; detail: string; because: 'non-rebuildable-entry' | 'git-failed' };

export interface RemoveManagedWorktreeArgs {
  execFile: ExecFileFn;
  repoRoot: string;
  /** Absolute worktree path (caller owns lock/main/outside-root checks). */
  worktreePath: string;
  /** Branch ref for the result (never deleted — removal drops the checkout only). */
  branch?: string | null;
  /** When true, remove even if dirty / commits-ahead. */
  force?: boolean;
}

/**
 * Guarded worktree removal. Refuses (returns `removed:false` + reason) a dirty,
 * commits-ahead, or ignored-local-state tree unless `force`. Emits `git
 * worktree remove [--force] <path>` on success. Never removes the branch ref.
 * Caller maps the reason to user-facing text (handler) or preserve-and-lock
 * (executor teardown).
 *
 * Invariant: `isManagedWorktreeDirty` uses bare `git status --porcelain`,
 * which never reports IGNORED entries — a worktree whose only content is a
 * non-rebuildable ignored file (`.env`, a gitignored plan) reads clean here
 * and would otherwise reach `git worktree remove` and be destroyed (#759,
 * same defect the sweep engine hardened against in `worktree-sweep.ts`; this
 * is the second, more frequently executed removal path). The
 * `hasNonRebuildableIgnoredFiles` probe closes it without changing what
 * "dirty" means for other callers of `isManagedWorktreeDirty` — it is a
 * separate guard, not a redefinition.
 */
export async function removeManagedWorktreeGuarded(
  args: RemoveManagedWorktreeArgs,
): Promise<GuardedRemoveOutcome> {
  const { execFile, repoRoot, worktreePath, force } = args;
  if (!force) {
    // Re-ensure before the dirty check: trees made before the meta-file entry
    // existed (or whose create-time write failed) then stop reading dirty for
    // that file alone. Does not opt older trees into disposable scratch: the
    // probe still requires their own creation-time metadata.
    const excludesOk = await ensureAfkExcludes(execFile, worktreePath);
    if (!excludesOk) {
      // The write failed — the meta file or scratch dir may still appear dirty,
      // so warn here rather than leaving the user to wonder why the worktree was
      // kept. The subsequent dirty-check is still run: if the tree is otherwise
      // clean, git will have cached the patterns from an earlier successful write.
      console.warn(
        `[worktree] Warning: could not write afk exclude entries for ${worktreePath}. ` +
        `If the worktree is kept, this may be why.`,
      );
    }
    if (await isManagedWorktreeDirty(execFile, worktreePath)) {
      return { removed: false, reason: 'dirty' };
    }
    const ignoredProbe = await probeNonRebuildableIgnoredFiles(execFile, worktreePath);
    if (ignoredProbe.protect) {
      return { removed: false, reason: 'ignored-local-state', detail: ignoredProbe.detail, because: ignoredProbe.because };
    }
    const aheadResult = await managedWorktreeCommitsAhead(execFile, repoRoot, worktreePath);
    if (aheadResult.errorMessage !== undefined) {
      // INV-037: rev-list failed — preserve to avoid destroying unpushed work.
      console.warn(
        `[worktree] Warning: commits-ahead check failed for ${worktreePath} — preserving ` +
        `(${aheadResult.errorMessage})`,
      );
      return { removed: false, reason: 'commits-ahead', commitsAhead: aheadResult.ahead };
    }
    if (aheadResult.ahead > 0) {
      // Allow removal when every commit is already reachable from the upstream
      // tracking ref (i.e. the branch was pushed or merged). The work is durable
      // on the remote, so the checkout is safe to drop without force (#4829).
      const unpushed = await probeUnpushedCommits(execFile, worktreePath);
      if (unpushed) {
        return { removed: false, reason: 'commits-ahead', commitsAhead: aheadResult.ahead };
      }
      // All commits are upstream-reachable — fall through to removal.
    }
  }
  const gitArgs = ['-C', repoRoot, 'worktree', 'remove'];
  if (force) gitArgs.push('--force');
  gitArgs.push(worktreePath);
  await execFile('git', gitArgs);
  return { removed: true, branchPreserved: args.branch ?? null };
}

/**
 * Create an isolated worktree for a subagent dispatch. Resolves the repo root
 * from `cwd`, derives a collision-safe slug + branch, and creates the tree.
 * Throws when `cwd` is not a git repo — the caller MUST fail loudly rather than
 * fall back to the shared tree (that reintroduces the cross-contamination bug
 * isolation exists to prevent).
 */
export async function createIsolatedWorktree(args: {
  execFile?: ExecFileFn;
  /** Session cwd to resolve the repo root from. */
  cwd: string;
  /** Raw slug hint (sanitized here); e.g. `iso-agent-tool-3-a1b2c3`. */
  slugHint: string;
  /** Base ref for the branch. Default: HEAD of `cwd`'s checkout (#760). */
  baseRef?: string;
  /** Abort signal forwarded to the repo-declared setup (#3601). */
  signal?: AbortSignal;
  /** Injectable setup command runner (tests). */
  setupRunner?: SetupCommandRunner;
}): Promise<ManagedWorktreeInfo & { repoRoot: string }> {
  const execFile = args.execFile ?? defaultExecFile;
  const ctx = await resolveRepoContext(execFile, args.cwd); // throws if non-git
  const slug = sanitizeSlug(args.slugHint) || 'iso';
  const worktreePath = join(ctx.afkWorktreesRoot, slug);
  const prefix = env.AFK_WORKTREE_BRANCH_PREFIX ?? 'afk/';
  const branch = `${prefix}${slug}`;
  // Default base is the ANCHOR's HEAD (args.cwd), not the main checkout's (#760).
  const baseRef = args.baseRef ?? await resolveAnchorBaseRef(execFile, args.cwd);
  // Invariant: isolation:"worktree" fans out SEVERAL parallel dispatches, each
  // running `git worktree add` against the SAME main repo — which serializes on
  // the repo/index lock. A burst can transiently fail with a lock error, so we
  // retry the create EXACTLY ONCE after a short backoff. Retry is scoped to
  // lock contention ONLY (regex below): a non-lock error — not-a-git-repo,
  // branch/path already exists, etc. — is deterministic and MUST propagate
  // immediately (retrying it would just fail again, or worse, mask a real bug).
  // Note: resolveRepoContext above stays OUTSIDE this retry — it is the non-git
  // precondition and must fail loud. Only createManagedWorktree is wrapped.
  const LOCK_CONTENTION =
    /could not lock|index\.lock|already locked|unable to create .*\.lock|File exists/i;
  const create = () =>
    createManagedWorktree({
      execFile,
      repoRoot: ctx.repoRoot,
      worktreePath,
      branch,
      baseRef,
      ...(args.signal !== undefined ? { signal: args.signal } : {}),
      ...(args.setupRunner !== undefined ? { setupRunner: args.setupRunner } : {}),
    });
  let info: ManagedWorktreeInfo;
  try {
    info = await create();
  } catch (err) {
    const message = errorMessage(err);
    if (!LOCK_CONTENTION.test(message)) throw err; // non-lock → propagate, no retry
    await sleep(100); // brief backoff, then retry once
    info = await create();
  }
  return { repoRoot: ctx.repoRoot, ...info };
}

/** Result of {@link teardownIsolatedWorktree}. */
export interface IsolatedTeardownResult {
  removed: boolean;
  /** True when the tree was kept (dirty/ahead/ignored) and locked against the sweep. */
  preserved: boolean;
  reason?: 'dirty' | 'commits-ahead' | 'ignored-local-state';
  /**
   * For `ignored-local-state`: the repo-relative path that triggered the
   * refusal, or the git-error string when `because === 'git-failed'`.
   * Undefined for other reasons.
   */
  ignoredDetail?: string;
  /** Distinguishes a real find from a probe failure for `ignored-local-state`. */
  ignoredBecause?: 'non-rebuildable-entry' | 'git-failed';
}

/**
 * Human-legible label for a preserved tree's lock reason. `dirty` and
 * `commits-ahead` are self-explanatory; `ignored-local-state` is not — the
 * tree LOOKS clean to `git status`, so the lock reason is the only place the
 * operator can learn why it was kept anyway.
 *
 * When `detail` is provided, it is the repo-relative path that triggered the
 * refusal (e.g. `app/.build/Debug/secret.key`). When `because` is
 * `'git-failed'`, `detail` is a git error string and the message says so
 * explicitly rather than implying a real find.
 */
export function describePreserveReason(
  reason: NonNullable<IsolatedTeardownResult['reason']>,
  detail?: string,
  because?: 'non-rebuildable-entry' | 'git-failed',
): string {
  if (reason === 'ignored-local-state') {
    if (because === 'git-failed') {
      return `ignored-local-state: ignored-file probe failed (${detail ?? 'unknown error'}) — git status looked clean`;
    }
    if (detail !== undefined) {
      return `ignored-local-state: ${detail} — git status looked clean`;
    }
    return 'ignored-local-state: non-rebuildable ignored files present — git status looked clean';
  }
  return reason;
}

/**
 * Contract: re-probe whether commits on HEAD have been pushed since the
 * `commitsAhead` check ran. Outputs empty when all commits are upstream-
 * reachable (safe to remove); non-empty when unpushed work remains.
 * Fails SAFE — any git error returns a non-empty string so the caller
 * treats the tree as having unpushed commits and preserves it.
 */
async function probeUnpushedCommits(execFile: ExecFileFn, worktreePath: string): Promise<string> {
  try {
    const r = await execFile('git', ['--no-optional-locks', '-C', worktreePath, 'log', '--oneline', '@{upstream}..HEAD']);
    return r.stdout.trim();
  } catch {
    // @{upstream} is not configured (branch was pushed without -u). Fall back to
    // origin/<branch> if we can determine the current branch name.
    // Assumes 'origin' remote; non-standard remote names fail safe to 'probe-failed'.
    try {
      const b = await execFile('git', ['--no-optional-locks', '-C', worktreePath, 'branch', '--show-current']);
      const branch = b.stdout.trim();
      if (!branch) return 'probe-failed'; // detached HEAD — fail safe
      const r2 = await execFile('git', ['--no-optional-locks', '-C', worktreePath, 'log', '--oneline', `origin/${branch}..HEAD`]);
      return r2.stdout.trim();
    } catch { return 'probe-failed'; }
  }
}

/**
 * Tear down an isolated worktree after its subagent finishes. Removes a
 * clean tree; PRESERVES a dirty / commits-ahead / ignored-local-state tree
 * (WIP and untracked local state are never destroyed) and `git worktree
 * lock`s it so the sweep engine never reaps it out from under work in
 * progress. Best-effort — never throws (teardown runs in a `finally`).
 *
 * Layer 3 re-probe: when the initial guard says `commits-ahead`, we re-query
 * the upstream to catch the race where a subagent pushed its branch but the
 * teardown still sees stale commitsAhead data. If the re-probe finds the remote
 * holds all commits, the tree is removed rather than preserved.
 * Since #5367, `removeManagedWorktreeGuarded` already calls `probeUnpushedCommits`
 * internally before returning `commits-ahead`, so this second probe is technically
 * redundant. It is kept for defence-in-depth (the race window between the guard's
 * internal probe and this point is narrow but real) and can be removed in a future
 * cleanup pass. The cost is two cheap `git log` calls.
 */
export async function teardownIsolatedWorktree(args: {
  execFile?: ExecFileFn;
  repoRoot: string;
  worktreePath: string;
}): Promise<IsolatedTeardownResult> {
  const execFile = args.execFile ?? defaultExecFile;
  try {
    const outcome = await removeManagedWorktreeGuarded({
      execFile,
      repoRoot: args.repoRoot,
      worktreePath: args.worktreePath,
      force: false,
    });
    if (outcome.removed) return { removed: true, preserved: false };
    // Layer 3: re-probe push status when guard refused due to commits-ahead.
    // NOTE: as of #5367, removeManagedWorktreeGuarded already probes internally,
    // so this re-probe is redundant. It is kept for defence-in-depth (the race
    // window between the guard's internal probe and this point is narrow but real)
    // and can be removed in a future cleanup pass.
    if (outcome.reason === 'commits-ahead') {
      const unpushed = await probeUnpushedCommits(execFile, args.worktreePath);
      if (!unpushed) {
        // All commits are on the remote — safe to remove now.
        try {
          await execFile('git', ['-C', args.repoRoot, 'worktree', 'remove', args.worktreePath]);
          return { removed: true, preserved: false };
        } catch { /* fall through to preserve */ }
      }
    }
    // Dirty, commits-ahead, or ignored-local-state → preserve WIP/local state;
    // lock so the sweep never reaps it.
    const ignoredDetail = outcome.reason === 'ignored-local-state' ? outcome.detail : undefined;
    const ignoredBecause = outcome.reason === 'ignored-local-state' ? outcome.because : undefined;
    try {
      await execFile('git', [
        '-C', args.repoRoot, 'worktree', 'lock',
        '--reason', `afk: isolated-worktree preserved (${describePreserveReason(outcome.reason, ignoredDetail, ignoredBecause)})`,
        args.worktreePath,
      ]);
    } catch { /* best-effort */ }
    // Layer 2: write structured metadata AFTER locking so the sweep reconsider
    // module can query preservedReason without re-running git.
    try {
      const metaPath = join(args.worktreePath, '.afk-worktree-meta.json');
      const existing = JSON.parse(await fs.readFile(metaPath, 'utf-8')) as Record<string, unknown>;
      const patch: Record<string, unknown> = {
        preservedReason: outcome.reason,
        preservedAt: new Date().toISOString(),
      };
      if (outcome.reason === 'commits-ahead') patch['commitsAheadAtPreserve'] = outcome.commitsAhead;
      if (outcome.reason === 'ignored-local-state') {
        patch['ignoredDetailAtPreserve'] = outcome.detail;
        patch['ignoredBecauseAtPreserve'] = outcome.because;
      }
      await writeJsonFileAsync(metaPath, { ...existing, ...patch });
    } catch { /* best-effort — never fail teardown over a meta write */ }
    return { removed: false, preserved: true, reason: outcome.reason, ignoredDetail, ignoredBecause };
  } catch {
    return { removed: false, preserved: false };
  }
}
