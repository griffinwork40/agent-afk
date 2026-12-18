/**
 * Binary identity review: user-selected absolute path → canonical path + hash.
 *
 * No PATH lookup and no cwd/workspace resolution: a relative path or bare
 * command name is rejected outright.
 *
 * @module agent/tools/cli-import/discovery/identity
 */

import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { ReviewedIdentity } from './types.js';

/** Upper bound on the size of a binary we are willing to hash. */
const MAX_BINARY_BYTES = 512 * 1024 * 1024;

export type IdentityOutcome = { ok: true; identity: ReviewedIdentity } | { ok: false; error: string };

export async function reviewBinary(selectedPath: string): Promise<IdentityOutcome> {
  if (typeof selectedPath !== 'string' || selectedPath.length === 0 || selectedPath.includes('\0')) {
    return { ok: false, error: 'selected path must be a non-empty string' };
  }
  if (!isAbsolute(selectedPath)) {
    return { ok: false, error: 'selected path must be absolute; workspace and PATH resolution are not performed' };
  }
  try {
    const canonicalPath = await realpath(selectedPath);
    const info = await stat(canonicalPath);
    if (!info.isFile()) return { ok: false, error: 'selected path is not a regular file' };
    if (info.size > MAX_BINARY_BYTES) return { ok: false, error: 'selected binary is too large to review' };
    const sha256 = createHash('sha256').update(await readFile(canonicalPath)).digest('hex');
    return { ok: true, identity: { selectedPath, canonicalPath, sha256 } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    return { ok: false, error: `cannot review selected binary (${code})` };
  }
}

/**
 * True when the selection still resolves to the same canonical file with the
 * same bytes. Any change (relinked symlink, rebuilt binary, deletion) is a swap.
 */
export async function identityUnchanged(identity: ReviewedIdentity): Promise<boolean> {
  const now = await reviewBinary(identity.selectedPath);
  return now.ok && now.identity.canonicalPath === identity.canonicalPath && now.identity.sha256 === identity.sha256;
}
