import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { resolve } from 'node:path';
import { getAfkConfigDir, getAfkHome } from '../../../../paths.js';
import { getCliImportDir, getCliImportPaths } from '../../../../paths.cli-import.js';
import { atomicWriteFile } from '../../../../utils/atomic-write.js';
import { isErrnoCode } from '../../../../utils/errors.js';

// O_NOFOLLOW is POSIX-only; node:constants does not export it on Windows.
// Fall back to 0 (no-op flag) so openSync() works on all platforms.
// The symlink-following protection remains active on Linux/macOS (SEC-4).
const O_NOFOLLOW: number = (constants as Record<string, number>)['O_NOFOLLOW'] ?? 0;
// Opening a FIFO read-only blocks until a writer appears, before fstat can reject it.
const O_NONBLOCK: number = (constants as Record<string, number>)['O_NONBLOCK'] ?? 0;
/** Maximum bytes accepted from a lock file when reporting contention. A PID string
 *  is at most ~7 decimal digits; 32 bytes is ample. We read CAP+1 bytes so that a
 *  file longer than CAP can be detected and rejected as oversized. */
const LOCK_READ_CAP = 32;

export type Paths = ReturnType<typeof getCliImportPaths>;
export const MAX_DEFINITION_BYTES = 4 * 1024 * 1024;

function checkOwner(stat: Stats, mask: number): void {
  // Windows: `process.getuid` is undefined — POSIX mode-bit and uid checks are
  // skipped entirely.  Ownership and permission enforcement on Windows is out of
  // scope; the user's private config-directory ACL (set by the OS at profile
  // creation) is the security boundary there.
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
    if (isErrnoCode(err, 'EEXIST')) {
      let holder = '(unknown)';
      try {
        // Open with O_NOFOLLOW (falls back to 0 on Windows) so a symlink at the
        // lock path cannot redirect reads to an attacker-controlled file.
        // Read at most LOCK_READ_CAP bytes to cap any amplification.
        const fd = openSync(paths.lock, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        try {
          // Reject FIFOs and other non-regular files (O_NONBLOCK kept the open from hanging).
          // Throw so the outer catch swallows it and holder stays '(unknown)'.
          if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
          // Bounded read: allocate exactly CAP+1 bytes and use readSync so the
          // kernel fills only our buffer — readFileSync(fd) reads the whole file
          // into memory first before we can subarray it.
          const buf = Buffer.allocUnsafe(LOCK_READ_CAP + 1);
          const n = readSync(fd, buf, 0, LOCK_READ_CAP + 1, 0);
          // Reject oversized content (real PID ≤ 7 digits; anything larger is
          // suspicious). Accept only a bare decimal integer; anything else
          // (empty, path, control characters) stays as the sentinel.
          if (n <= LOCK_READ_CAP) {
            const raw = buf.subarray(0, n).toString('utf8').trim();
            if (/^\d+$/.test(raw)) holder = raw;
          }
        } finally {
          closeSync(fd);
        }
      } catch { /* ignore — holder stays '(unknown)' */ }
      throw new Error(
        `CLI import locked by PID ${holder} — lock file: ${paths.lock}. ` +
        'If that process is no longer running, delete the lock file and retry.',
      );
    }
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
