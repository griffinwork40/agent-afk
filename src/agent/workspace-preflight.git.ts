import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileAsync } from '../utils/exec-file.js';
import { buildGateEnv } from './tools/handlers/bash-env-scrub.js';
import {
  enumerateFilterDrivers, filterNeutralisingEnv, GIT_READ_EXEC_GUARD_ARGS,
} from './tools/handlers/git-read.exec-guard.js';

const GLOBAL = [
  '--no-pager', '--no-optional-locks', '--no-replace-objects',
  '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'color.ui=false', '-c', 'status.submoduleSummary=false',
  '-c', 'credential.interactive=false', '-c', 'remote.origin.followRemoteHEAD=never',
  ...GIT_READ_EXEC_GUARD_ARGS,
];
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** One budget for the entire observation, including both local samples. */
export function preflightGit(cwd: string, fresh: boolean) {
  const deadline = performance.now() + (fresh ? 30_000 : 8_000);
  const env = buildGateEnv();
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  Object.assign(env, {
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
  });
  function remaining(): number {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error('preflight deadline');
    return ms;
  }
  return async (command: string, ...args: string[]): Promise<string> => {
    const network = command === 'fetch' || command === 'ls-remote';
    if (network && !fresh) throw new Error('local only');
    const childEnv = { ...env };
    if (network) childEnv['GIT_ALLOW_PROTOCOL'] = 'file:https:http:ssh:git';
    if (command === 'status') {
      const drivers = await enumerateFilterDrivers(GLOBAL, cwd, env, AbortSignal.timeout(remaining()));
      if (!drivers.ok) throw new Error('cannot disable filters');
      Object.assign(childEnv, filterNeutralisingEnv(drivers.names));
    }
    const { stdout, stderr } = await execFileAsync('git', [...GLOBAL, command, ...args], {
      cwd, env: childEnv, shell: false, windowsHide: true, killSignal: 'SIGKILL',
      timeout: remaining(), maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    });
    // A warning about an unreadable directory, for example, can hide changes.
    if ((!network && stderr) || stdout.includes('\uFFFD')) throw new Error('incomplete git output');
    return stdout;
  };
}

type Run = ReturnType<typeof preflightGit>;

function parseStatus(raw: string) {
  const modified: string[] = [];
  const untracked: string[] = [];
  const conflicts: string[] = [];
  let head: string | undefined;
  let branch: string | undefined;
  if (!raw.endsWith('\0')) throw new Error('incomplete status');
  for (const row of raw.slice(0, -1).split('\0')) {
    if (row.startsWith('# branch.oid ')) head = row.slice(13);
    else if (row.startsWith('# branch.head ')) branch = row.slice(14);
    else if (row.startsWith('# ')) continue;
    else if (row.startsWith('? ')) untracked.push(row.slice(2));
    else {
      // Porcelain v2: eight fixed fields on ordinary records, ten on unmerged.
      // --no-renames exposes both paths; never split the filename on whitespace.
      const path = /^(?:1 (?:\S+ ){7}|u (?:\S+ ){9})(.+)$/s.exec(row)?.[1];
      if (!path) throw new Error('unexpected status record');
      modified.push(path);
      if (row.startsWith('u ')) conflicts.push(path);
    }
  }
  if (!branch || !head || !(head === '(initial)' || OID.test(head))) throw new Error('missing HEAD');
  const detached = branch === '(detached)';
  return {
    head: head === '(initial)' ? null : head, branch: detached ? null : branch, detached,
    modified, untracked, conflicts,
  };
}

async function fileStamp(path: string): Promise<string | null> {
  try {
    const s = await lstat(path, { bigint: true });
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const IN_PROGRESS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];

export async function sampleWorkspace(run: Run) {
  const identity = await run('rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel',
    '--absolute-git-dir', '--is-shallow-repository');
  const lines = identity.split('\n');
  const [common, root, dir, shallow, end] = lines;
  if (lines.length !== 5 || !common || !root || !dir || end !== '' || (shallow !== 'true' && shallow !== 'false')) {
    throw new Error('invalid worktree identity');
  }
  const [commonDir, worktreeRoot, gitDir] = await Promise.all([realpath(common), realpath(root), realpath(dir)]);
  const index = await fileStamp(join(gitDir, 'index'));
  const status = await run('status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
    '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty');
  const paths = parseStatus(status);
  const changed = [...paths.modified, ...paths.untracked];
  if (changed.length > 4096) throw new Error('too many changed paths');
  const stamps = await Promise.all(changed.map(path => fileStamp(join(worktreeRoot, path))));
  const operations = await Promise.all(IN_PROGRESS.map(name => fileStamp(join(gitDir, name))));
  const indexLocked = await fileStamp(join(gitDir, 'index.lock')) !== null;
  // Status can silently omit assume-unchanged and skip-worktree entries.
  // Do not recurse into submodules with a different filter configuration.
  const entries = await run('ls-files', '-v', '--stage', '-z', '--', ':/');
  const hasSubmodules = /(?:^|\0). 160000 /.test(entries);
  const hiddenEntries = /(?:^|\0)[a-zS] /.test(entries);
  const current = paths.branch && paths.head ? `refs/heads/${paths.branch}` : null;
  const refs = await run('for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)',
    'refs/remotes/origin/HEAD', ...(current ? [current] : []));
  const rows = refs.split('\n').map(line => line.split('\0'));
  const localDefault = rows.find(row => row[0] === 'refs/remotes/origin/HEAD')?.[2];
  const branch = rows.find(row => row[0] === current);
  if (current && branch?.[1] !== paths.head) throw new Error('HEAD moved');
  const upstream = branch?.[3] ? { ref: branch[3], remote: branch[4]!, remoteRef: branch[5]! } : null;
  const facts = {
    commonDir, worktreeRoot, gitDir, ...paths, shallow: shallow === 'true', upstream,
    localDefault: localDefault?.startsWith('refs/remotes/origin/') ? localDefault.slice('refs/remotes/origin/'.length) : null,
    inProgress: operations.some(Boolean), indexLocked, hasSubmodules, hiddenEntries,
  };
  // Compare raw XY state as well as file metadata: editing an already-dirty
  // path or staging another version need not change the set of dirty names.
  return { facts, status, index, stamps, operations, refs };
}

export type WorkspaceFacts = Awaited<ReturnType<typeof sampleWorkspace>>['facts'];

async function compare(run: Run, head: string, oid: string) {
  const counts = await run('rev-list', '--left-right', '--count', `${head}...${oid}`, '--');
  if (!/^\d+\s+\d+\n$/.test(counts)) throw new Error('invalid divergence');
  const [ahead, behind] = counts.trim().split(/\s+/);
  return { oid, ahead: Number(ahead), behind: Number(behind) };
}

async function advertised(run: Run, ref: string | null) {
  const raw = await run('ls-remote', '--symref', '--', 'origin', 'HEAD', ...(ref ? [ref] : []));
  const lines = raw.split('\n');
  const name = lines.find(line => line.startsWith('ref: refs/heads/') && line.endsWith('\tHEAD'));
  const defaultBranch = name?.slice('ref: refs/heads/'.length, -5);
  const oidFor = (key: string) => lines.find(line => line.endsWith(`\t${key}`) && !line.startsWith('ref: '))?.split('\t')[0];
  const base = oidFor('HEAD');
  const upstream = ref ? oidFor(ref) : undefined;
  if (!defaultBranch || !base || !OID.test(base) || (upstream && !OID.test(upstream))) {
    throw new Error('unknown remote HEAD');
  }
  return { defaultBranch, base, upstream };
}

/** Fetch advertised objects, not tracking refs. Do not write FETCH_HEAD, tags
 * or shared remote-tracking branches, even with a custom fetch refspec. */
export async function freshDivergence(run: Run, head: string, ref: string | null) {
  const origin = await run('remote', 'get-url', 'origin');
  const tips = await advertised(run, ref);
  const ids = new Set([tips.base, ...(tips.upstream ? [tips.upstream] : [])]);
  await run('fetch', '--quiet', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-auto-maintenance',
    '--no-write-fetch-head', '--no-write-commit-graph', '--refmap=', '--', 'origin', ...ids);
  const base = await compare(run, head, tips.base);
  const upstream = tips.upstream ? await compare(run, head, tips.upstream) : null;
  const after = await advertised(run, ref);
  if (origin !== await run('remote', 'get-url', 'origin') || tips.base !== after.base ||
      tips.upstream !== after.upstream || tips.defaultBranch !== after.defaultBranch) return null;
  return { defaultBranch: tips.defaultBranch, base, upstream };
}
