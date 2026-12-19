import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

export const digest = z.string().regex(/^[a-f0-9]{64}$/);
const absolutePath = z.string().min(1).max(32768).refine(path =>
  !path.includes('\0') && (process.platform === 'win32' ? /^[a-z]:[\\/][^:]*$/i.test(path) : isAbsolute(path)));
export const identitySchema = z.strictObject({ selectedPath: absolutePath, canonicalPath: absolutePath, sha256: digest });
export type ReviewedIdentity = Readonly<z.infer<typeof identitySchema>>;

/** Never resolve through PATH or substitute a newly discovered executable for the one reviewed. */
export function matchesExecutable({ selectedPath, canonicalPath, sha256 }: ReviewedIdentity): boolean {
  try {
    if (realpathSync.native(selectedPath) !== canonicalPath || !statSync(canonicalPath).isFile()) return false;
    accessSync(selectedPath, constants.X_OK);
    const fd = openSync(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size === 0n || before.size > 512n * 1024n * 1024n) return false;
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(128 * 1024);
      let remaining = Number(before.size);
      while (remaining > 0) {
        const count = readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
        if (!count) return false;
        hash.update(buf.subarray(0, count));
        remaining -= count;
      }
      // An open descriptor alone won't catch atomic replacement or a symlink retarget during hashing.
      const current = statSync(selectedPath, { bigint: true });
      return hash.digest('hex') === sha256 && before.dev === current.dev && before.ino === current.ino &&
        before.size === current.size && before.ctimeNs === current.ctimeNs && before.mtimeNs === current.mtimeNs &&
        realpathSync.native(selectedPath) === canonicalPath;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}
