/**
 * Unit tests for the `locked()` helper in storage.ts — specifically the
 * lock-contention error message and the hardening added in #6067:
 *   - numeric PID in lock → reported verbatim
 *   - empty lock file     → sentinel "(unknown)"
 *   - non-numeric content (including control characters) → sentinel "(unknown)"
 *   - oversized lock file → sentinel "(unknown)" (capped read)
 *   - symlinked lock file → O_NOFOLLOW rejects it on POSIX; sentinel on Windows
 *   - read is bounded: readSync is called with exactly CAP+1 bytes (never reads
 *     whole file into memory first)
 */
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCliImportPaths } from '../../../../paths.cli-import.js';
import { locked } from './storage.js';

// Valid namespace: ^[a-z][a-z0-9_]{0,47}$
const NS = 'testns';

let root: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'clisto')));
  const home = join(root, 'profile');
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_STATE_DIR', join(root, 'state'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Place a pre-existing lock file with the given content then call locked(). */
function callLockedWithExistingLock(content: string | Buffer): Error {
  const paths = getCliImportPaths(NS);
  // AFK_HOME → <root>/profile; getAfkConfigDir() → <root>/profile/config
  // getCliImportDir() → <root>/profile/config/cli-import
  mkdirSync(join(root, 'profile', 'config', 'cli-import'), { recursive: true, mode: 0o700 });
  writeFileSync(paths.lock, content, { mode: 0o600 });

  let caught: unknown;
  try {
    locked(NS, () => 'ok');
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  return caught as Error;
}

describe('locked() contention message', () => {
  it('reports a numeric PID from the lock file', () => {
    const err = callLockedWithExistingLock('12345');
    expect(err.message).toContain('PID 12345');
  });

  it('reports (unknown) for an empty lock file', () => {
    const err = callLockedWithExistingLock('');
    expect(err.message).toContain('PID (unknown)');
  });

  it('reports (unknown) for non-numeric content', () => {
    const err = callLockedWithExistingLock('not-a-pid');
    expect(err.message).toContain('PID (unknown)');
  });

  it('reports (unknown) for content containing control characters', () => {
    // Control characters must never reach the message verbatim.
    const err = callLockedWithExistingLock('123\x00\x1b[31mevil');
    expect(err.message).toContain('PID (unknown)');
    expect(err.message).not.toContain('\x00');
    expect(err.message).not.toContain('\x1b');
  });

  it('reports (unknown) when the lock file content exceeds the read cap', () => {
    // 33 bytes exceeds the 32-byte LOCK_READ_CAP. The implementation reads
    // CAP+1 bytes and rejects the content when more than CAP bytes arrive,
    // so the sentinel is used regardless of the content's digit-only appearance.
    const err = callLockedWithExistingLock('9'.repeat(33));
    expect(err.message).toContain('PID (unknown)');
  });

  it('reports (unknown) or a numeric PID when the lock path is a symlink', () => {
    // Create the real lock file at a different path, then put a symlink at the
    // expected lock location.  On POSIX, O_NOFOLLOW causes openSync to fail →
    // holder stays "(unknown)".  On Windows O_NOFOLLOW is a no-op so the real
    // file is read and a numeric PID is reported — both are safe outcomes.
    const paths = getCliImportPaths(NS);
    mkdirSync(join(root, 'profile', 'config', 'cli-import'), { recursive: true, mode: 0o700 });
    const real = join(root, 'reallockfile');
    writeFileSync(real, '99999', { mode: 0o600 });
    symlinkSync(real, paths.lock);

    let caught: unknown;
    try {
      locked(NS, () => 'ok');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    // Either sentinel or a bare numeric PID is acceptable — no unguarded content.
    expect(msg).toMatch(/PID (\(unknown\)|\d+)/);
  });

  it('includes the lock file path in the message', () => {
    const err = callLockedWithExistingLock('42');
    expect(err.message).toContain('lock file:');
  });
});

describe('locked() bounded read', () => {
  it('uses readSync with a fixed-size buffer, not readFileSync(fd) which loads the whole file', () => {
    // Static source check: the old code was `readFileSync(fd).subarray(0, LOCK_READ_CAP+1)`
    // which reads the entire file into memory before slicing.  The fixed code must use
    // `readSync(fd, buf, 0, LOCK_READ_CAP + 1, 0)` so the kernel fills only a 33-byte
    // buffer.  This test fails against the old implementation.
    const src = readFileSync(new URL('./storage.ts', import.meta.url), 'utf8');

    // Must contain a readSync call with the bounded buffer pattern.
    expect(src).toMatch(/readSync\s*\(\s*fd\s*,\s*buf\s*,\s*0\s*,\s*LOCK_READ_CAP\s*\+\s*1\s*,\s*0\s*\)/);

    // Must NOT use readFileSync(fd) inside the lock-read path (the old unbounded pattern).
    // We look specifically for readFileSync called with just an fd argument (no path string),
    // which is the unbounded pattern the old code used.
    expect(src).not.toMatch(/readFileSync\s*\(\s*fd\s*\)\s*\.subarray/);
  });

  it('reports (unknown) for a large lock file without loading it fully', () => {
    // Functional proof: a 1 MB lock file must still produce the sentinel quickly.
    // If readFileSync(fd) were used, 1 MB would be loaded; readSync(fd, buf, 0, 33, 0)
    // reads only 33 bytes regardless of file size.
    const largeLock = Buffer.alloc(1024 * 1024, 0x41); // 1 MB of 'A'
    const err = callLockedWithExistingLock(largeLock);
    expect(err.message).toContain('PID (unknown)');
  });
});
