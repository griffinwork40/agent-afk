/** Standalone Git preflight. A local PASS says nothing about remote freshness. */
import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { freshDivergence, preflightGit, sampleWorkspace, type WorkspaceFacts } from './workspace-preflight.git.js';

export interface WorkspacePreflightOptions {
  cwd: string;
  /** Only fresh mode may contact origin and download Git objects. */
  mode?: 'local' | 'fresh';
  expected?: Partial<Pick<WorkspaceFacts, 'commonDir' | 'worktreeRoot' | 'branch' | 'head'>>;
  /** Exact Git paths relative to the worktree, not globs. Default: require clean. */
  allowedPaths?: readonly string[];
}

type Blocker = 'wrong-repository' | 'wrong-worktree' | 'wrong-branch' | 'head-mismatch'
  | 'default-branch' | 'detached' | 'shallow' | 'conflicts' | 'operation-in-progress'
  | 'dirty' | 'unrelated-changes' | 'stale-base' | 'upstream-behind' | 'upstream-diverged';
type Uncertainty = 'local-inspection-failed' | 'unknown-default' | 'unborn-head' | 'submodules' | 'hidden-index-entries'
  | 'concurrent-modification' | 'missing-upstream' | 'unsupported-upstream' | 'fetch-failed' | 'remote-changed';

export interface WorkspacePreflight {
  timestamp: string;
  mode: 'local' | 'fresh';
  verdict: 'PASS' | 'BLOCK' | 'ESCALATE';
  reasons: (Blocker | Uncertainty)[];
  uncertainty: Uncertainty[];
  workspace: WorkspaceFacts | null;
  unrelatedPaths: string[];
  /** Local symbolic origin/HEAD in local mode; never a fallback in fresh mode. */
  defaultBranch: string | null;
  /** Null unless both origin observations agree and fetch and comparison succeeded. */
  divergence: Awaited<ReturnType<typeof freshDivergence>>;
}

async function checkIdentity(facts: WorkspaceFacts, expected: WorkspacePreflightOptions['expected']) {
  const stops: Blocker[] = [];
  if (expected?.commonDir !== undefined && await realpath(expected.commonDir) !== facts.commonDir) {
    stops.push('wrong-repository');
  }
  if (expected?.worktreeRoot !== undefined && await realpath(expected.worktreeRoot) !== facts.worktreeRoot) {
    stops.push('wrong-worktree');
  }
  if (expected?.branch !== undefined && expected.branch !== facts.branch) stops.push('wrong-branch');
  if (expected?.head !== undefined && expected.head !== facts.head) stops.push('head-mismatch');
  return stops;
}

/** Hard stops take precedence over uncertainty. Samples bracket any network I/O;
 * this is a point-in-time observation, not a lock or permission to mutate later. */
export async function workspacePreflight(options: WorkspacePreflightOptions): Promise<WorkspacePreflight> {
  const { cwd, expected, mode = 'local', allowedPaths } = options;
  const run = preflightGit(cwd, mode === 'fresh');
  const uncertainty: Uncertainty[] = [];
  const stops: Blocker[] = [];
  let workspace: WorkspaceFacts | null = null;
  let divergence: WorkspacePreflight['divergence'] = null;
  let unrelatedPaths: string[] = [];
  let defaultBranch: string | null = null;
  try {
    const before = await sampleWorkspace(run);
    const facts = before.facts;
    workspace = facts;
    const { branch, head, upstream } = facts;
    const mismatches = await checkIdentity(facts, expected);
    stops.push(...mismatches);
    if (facts.detached) stops.push('detached');
    if (facts.shallow) stops.push('shallow');
    if (facts.conflicts.length) stops.push('conflicts');
    if (facts.inProgress) stops.push('operation-in-progress');
    if (facts.hasSubmodules) uncertainty.push('submodules');
    if (facts.hiddenEntries) uncertainty.push('hidden-index-entries');
    if (!head) uncertainty.push('unborn-head');
    const changed = [...facts.modified, ...facts.untracked];
    if (allowedPaths) {
      const allowed = new Set(allowedPaths);
      unrelatedPaths = changed.filter(path => !allowed.has(path));
      if (unrelatedPaths.length) stops.push('unrelated-changes');
    } else if (changed.length) stops.push('dirty');

    if (mode === 'local') {
      defaultBranch = facts.localDefault;
      if (!defaultBranch) uncertainty.push('unknown-default');
    } else if (head && !facts.shallow && !facts.indexLocked && !mismatches.length) {
      // Never follow an unexpected remote supplied by branch configuration.
      const supported = upstream?.remote === 'origin' && upstream.remoteRef.startsWith('refs/heads/');
      if (branch && !upstream) uncertainty.push('missing-upstream');
      else if (upstream && !supported) uncertainty.push('unsupported-upstream');
      try {
        divergence = await freshDivergence(run, head, supported ? upstream.remoteRef : null);
        if (!divergence) uncertainty.push('remote-changed');
        else if (supported && !divergence.upstream) uncertainty.push('missing-upstream');
      } catch {
        // Never expose Git diagnostics (possibly credential-bearing URLs) or
        // substitute a cached origin ref, even when it happens to equal HEAD.
        uncertainty.push('fetch-failed');
      }
    }

    const after = await sampleWorkspace(run);
    if (facts.indexLocked || !isDeepStrictEqual(before, after)) {
      uncertainty.push('concurrent-modification');
      divergence = null;
    }
    if (divergence) {
      defaultBranch = divergence.defaultBranch;
      if (divergence.base.behind) stops.push('stale-base');
      const tracking = divergence.upstream;
      if (tracking?.behind) stops.push(tracking.ahead ? 'upstream-diverged' : 'upstream-behind');
    }
    if (branch && branch === defaultBranch) stops.push('default-branch');
  } catch {
    divergence = null;
    uncertainty.push('local-inspection-failed');
  }
  return {
    timestamp: new Date().toISOString(), mode, workspace, unrelatedPaths, defaultBranch, divergence,
    verdict: stops.length ? 'BLOCK' : uncertainty.length ? 'ESCALATE' : 'PASS',
    reasons: [...stops, ...uncertainty], uncertainty,
  };
}
