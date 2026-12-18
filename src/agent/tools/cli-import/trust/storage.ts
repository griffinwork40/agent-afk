import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { resolve } from 'node:path';
import { getAfkConfigDir, getAfkHome } from '../../../../paths.js';
import { getCliImportDir, getCliImportPaths } from '../../../../paths.cli-import.js';
import { atomicWriteFile } from '../../../../utils/atomic-write.js';
import { isErrnoCode } from '../../../../utils/errors.js';

export type Paths = ReturnType<typeof getCliImportPaths>;
export const MAX_DEFINITION_BYTES = 4 * 1024 * 1024;

function checkOwner(stat: Stats, mask: number): void {
  // Windows mode bits don't describe ACLs; rely on the user's private config ACL there.
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & mask) !== 0)) {
    throw new Error('Unsafe CLI import ownership or permissions');
  }
}

/** Do not mkdir through a redirected home/config boundary, even for a new profile. */
export function storeDirectory(create: boolean): string | undefined {
  const home = resolve(getAfkHome());
  const store = getCliImportDir();
  for (const path of [home, getAfkConfigDir(), store]) {
    if (create) mkdirSync(path, { mode: 0o700, recursive: true });
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isDirectory()) throw new Error('Unsafe CLI import directory');
    checkOwner(stat, path === store ? 0o077 : 0o022);
  }
  return realpathSync.native(store);
}

/** One lock per namespace. Contention (including an abandoned lock) denies use, never steal by age. */
export function locked<T>(namespace: string, fn: (paths: Paths, store: string) => T): T {
  const paths = getCliImportPaths(namespace);
  const store = storeDirectory(true);
  if (!store) throw new Error('CLI import store unavailable');
  try {
    writeFileSync(paths.lock, String(process.pid), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (isErrnoCode(err, 'EEXIST')) throw new Error('CLI import locked; check lock owner before retrying');
    throw err;
  }
  try {
    return fn(paths, store);
  } finally {
    unlinkSync(paths.lock);
  }
}

/** Missing, malformed, redirected, or insecure files never provide authority. */
export function readJson(path: string, limit = MAX_DEFINITION_BYTES): unknown {
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit) return undefined;
    checkOwner(entry, 0o077);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      checkOwner(opened, 0o077);
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > limit ||
          entry.dev !== opened.dev || entry.ino !== opened.ino) return undefined;
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function persist(path: string, value: unknown): void {
  atomicWriteFile(path, JSON.stringify(value), { mode: 0o600, secure: true, mkdirp: false });
}

export function discard(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if (!isErrnoCode(err, 'ENOENT')) throw err;
  }
}
