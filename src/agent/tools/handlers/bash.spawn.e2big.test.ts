/**
 * Integration tests for the E2BIG bash-spawn fallback.
 *
 * These tests verify that:
 *   1. A command larger than MAX_ARG_STRLEN (131,072 bytes on Linux; the same
 *      threshold triggers on macOS via ARG_MAX) succeeds via the script-file
 *      fallback instead of dying with a bare "spawn E2BIG".
 *   2. A normal small command is completely unaffected (no regression).
 *   3. The temp script file is deleted after the child exits.
 *   4. The actionable error messages for sandbox / windows / background modes
 *      name the byte length, the limit, and the corrective action.
 *   5. isE2Big() correctly identifies E2BIG errors and ignores others.
 *
 * # Test size strategy
 *
 * Linux: MAX_ARG_STRLEN = 131,072 bytes per argv element.
 * macOS: ARG_MAX ≈ 1,048,576 bytes for the whole argv+env block.
 *
 * We use 200,000 bytes of payload (well above Linux's per-arg limit). On macOS,
 * 200 KB usually does not hit ARG_MAX so the command may run via the direct path
 * — either way the test asserts success. The unit tests for spawnViaScriptFile
 * and isE2Big exercise the helper directly on both platforms.
 *
 * @module agent/tools/handlers/bash.spawn.e2big.test
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tmpdir } from 'os';
import { readdirSync, unlinkSync } from 'fs';
import { randomBytes } from 'crypto';
import { createBashHandler } from './bash.js';
import {
  isE2Big,
  isWindowsCommandTooLong,
  e2bigActionableError,
  spawnViaScriptFile,
  MAX_ARG_STRLEN_BYTES,
} from './bash.spawn.e2big.js';

// ---------------------------------------------------------------------------
// Unit tests for the helper module (no real spawns needed)
// ---------------------------------------------------------------------------

describe('isE2Big', () => {
  it('returns true for an error with code E2BIG', () => {
    const err = Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' });
    expect(isE2Big(err)).toBe(true);
  });

  it('returns false for ENOENT', () => {
    const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    expect(isE2Big(err)).toBe(false);
  });

  it('returns false for null / non-object', () => {
    expect(isE2Big(null)).toBe(false);
    expect(isE2Big('E2BIG')).toBe(false);
    expect(isE2Big(42)).toBe(false);
  });
});

describe('isWindowsCommandTooLong', () => {
  it('matches ENAMETOOLONG, which is what Windows raises for an oversized command line', () => {
    expect(isWindowsCommandTooLong(Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG' }))).toBe(true);
    expect(isWindowsCommandTooLong(Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' }))).toBe(true);
  });

  it('does not match unrelated spawn errors', () => {
    expect(isWindowsCommandTooLong(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))).toBe(false);
    expect(isWindowsCommandTooLong(null)).toBe(false);
  });

  it('POSIX predicate stays narrow: ENAMETOOLONG is not E2BIG', () => {
    expect(isE2Big(Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG' }))).toBe(false);
  });
});

describe('e2bigActionableError', () => {
  it('mentions byte length, limit, and write_file guidance for sandbox mode', () => {
    const msg = e2bigActionableError(200_000, 'sandbox');
    expect(msg).toContain('200,000');
    expect(msg).toContain(MAX_ARG_STRLEN_BYTES.toLocaleString());
    expect(msg).toContain('write_file');
    expect(msg).toContain('sandbox');
    expect(msg).toContain('[E2BIG]');
  });

  it('mentions write_file guidance for windows mode', () => {
    const msg = e2bigActionableError(200_000, 'windows');
    expect(msg).toContain('write_file');
    expect(msg).toContain('windows');
  });

  it('mentions run_in_background guidance for background mode', () => {
    const msg = e2bigActionableError(200_000, 'background');
    expect(msg).toContain('run_in_background');
    expect(msg).toContain('[E2BIG]');
  });
});

// ---------------------------------------------------------------------------
// Unit test: spawnViaScriptFile deletes the temp file after spawn
// ---------------------------------------------------------------------------

describe('spawnViaScriptFile', () => {
  it('removes the temp script file after the process closes', async () => {
    const before = new Set(readdirSync(tmpdir()).filter(f => f.startsWith('.afk-bash-')));

    const proc = spawnViaScriptFile('exit 0', {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });

    // Wait for the process to exit — the 'close' handler deletes the file.
    await new Promise<void>((resolve) => { proc.on('close', () => resolve()); });

    // After close, the temp file should be gone.
    const after = readdirSync(tmpdir()).filter(f => f.startsWith('.afk-bash-'));
    const newFiles = after.filter(f => !before.has(f));
    expect(newFiles).toHaveLength(0);
  });

  it('runs the command and produces the expected output', async () => {
    const output = await new Promise<string>((resolve) => {
      let buf = '';
      const proc = spawnViaScriptFile('echo hello-from-script', {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
      });
      proc.stdout?.on('data', (chunk: Buffer) => { buf += String(chunk); });
      proc.on('close', () => resolve(buf.trim()));
    });
    expect(output).toBe('hello-from-script');
  });
});

// ---------------------------------------------------------------------------
// Integration test: oversized command via createBashHandler
// ---------------------------------------------------------------------------

/**
 * Build a command that writes a known number of bytes to a temp file and prints
 * its size. The command is padded with a no-op comment to exceed both:
 *   - Linux MAX_ARG_STRLEN = 131,072 bytes (per-arg limit)
 *   - macOS ARG_MAX ≈ 1,015–1,024 KB (total argv+env limit, varies by kernel)
 *
 * We use 1,100 KB (1,126,400 bytes) to trigger E2BIG reliably on both platforms.
 */
function buildOversizedCommand(tmpFile: string): string {
  const PAYLOAD_BYTES = 1_126_400; // 1100 KB — above both Linux and macOS limits
  const core = `printf '%01024d' 0 > ${tmpFile} && wc -c < ${tmpFile} | tr -d ' '`;
  const padLen = Math.max(0, PAYLOAD_BYTES - core.length - 2);
  const padding = `# ${'x'.repeat(padLen)}`;
  return `${core}\n${padding}`;
}

describe('createBashHandler — oversized command (E2BIG fallback)', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = `${tmpdir()}/.afk-e2big-test-${randomBytes(4).toString('hex')}.txt`;
  });

  afterEach(() => {
    try { unlinkSync(tmpFile); } catch { /* already gone */ }
  });

  it('succeeds for a command > MAX_ARG_STRLEN bytes via script-file fallback', async () => {
    const handler = createBashHandler('bypassPermissions');
    const command = buildOversizedCommand(tmpFile);

    const byteLen = Buffer.byteLength(command, 'utf-8');
    expect(byteLen).toBeGreaterThan(MAX_ARG_STRLEN_BYTES);

    const controller = new AbortController();
    if (process.platform === 'win32') {
      // No script-file fallback on Windows: the handler must fail with the
      // actionable message, never a bare `spawn ENAMETOOLONG`.
      await expect(handler({ command, timeout_ms: 30_000 }, controller.signal))
        .rejects.toThrow(/Command too large for direct spawn \(windows mode\).*write_file/s);
      return;
    }
    const result = await handler({ command, timeout_ms: 30_000 }, controller.signal);

    expect(result.isError ?? false).toBe(false);
    expect(result.content.trim()).toContain('1024');
  }, 30_000);

  it('leaves no .afk-bash-* temp files in os.tmpdir() after completion', async () => {
    const before = new Set(readdirSync(tmpdir()).filter(f => f.startsWith('.afk-bash-')));

    const handler = createBashHandler('bypassPermissions');
    const command = buildOversizedCommand(tmpFile);
    const controller = new AbortController();
    // On Windows the handler rejects (see above); either way nothing may leak.
    await handler({ command, timeout_ms: 30_000 }, controller.signal).catch(() => undefined);

    const after = readdirSync(tmpdir()).filter(f => f.startsWith('.afk-bash-'));
    const leaked = after.filter(f => !before.has(f));
    expect(leaked).toHaveLength(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Regression test: small commands are completely unaffected
// ---------------------------------------------------------------------------

describe('createBashHandler — small command (no regression)', () => {
  it('runs a normal echo command and returns its output', async () => {
    const handler = createBashHandler('bypassPermissions');
    const controller = new AbortController();
    const result = await handler({ command: 'echo regression-ok', timeout_ms: 10_000 }, controller.signal);
    expect(result.isError ?? false).toBe(false);
    expect(result.content).toContain('regression-ok');
  });
});
