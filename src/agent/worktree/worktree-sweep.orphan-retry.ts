import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileAsync } from '../../utils/atomic-write.js';
import { isEnoent } from '../../utils/errors.js';

export interface OrphanRetryEntry {
  head: string;
  branch: string;
  failures: number;
}

export type OrphanRetryState = Map<string, OrphanRetryEntry>;

function retryFilePath(repoRoot: string): string {
  return join(repoRoot, '.afk-worktrees', '.orphan-retry.json');
}

function isRetryEntry(value: unknown): value is OrphanRetryEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<OrphanRetryEntry>;
  return typeof entry.head === 'string' && typeof entry.branch === 'string' &&
    typeof entry.failures === 'number' && Number.isSafeInteger(entry.failures) && entry.failures > 0;
}

async function checkRetryDirectory(path: string): Promise<void> {
  try {
    // Refuse to follow a redirected .afk-worktrees directory for state I/O.
    if (!(await fs.lstat(dirname(path))).isDirectory()) throw new Error('Retry state parent is not a real directory');
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
}

/** Only an absent file is empty state; let the caller warn on other read errors. */
export async function readOrphanRetryState(repoRoot: string): Promise<OrphanRetryState> {
  const path = retryFilePath(repoRoot);
  await checkRetryDirectory(path);
  let raw: string;
  try {
    if (!(await fs.lstat(path)).isFile()) throw new Error('Orphan retry state is not a regular file');
    raw = await fs.readFile(path, 'utf-8');
  } catch (err) {
    if (isEnoent(err)) return new Map();
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid orphan retry state');
  }
  const state: OrphanRetryState = new Map();
  for (const [path, entry] of Object.entries(parsed)) {
    if (!isRetryEntry(entry)) throw new Error(`Invalid orphan retry entry for ${JSON.stringify(path)}`);
    state.set(path, entry);
  }
  return state;
}

/** Atomically replace the file and create the parent if the repo has never had managed worktrees. */
export async function saveOrphanRetryState(repoRoot: string, state: OrphanRetryState): Promise<void> {
  const path = retryFilePath(repoRoot);
  await checkRetryDirectory(path);
  await atomicWriteFileAsync(path, JSON.stringify(Object.fromEntries(state)) + '\n', {
    secure: true,
  });
}
