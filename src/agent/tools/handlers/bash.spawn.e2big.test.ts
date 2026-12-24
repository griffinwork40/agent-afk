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
 * Integration tests use 1,100 KB (1,126,400 bytes) — above both limits — to
 * trigger E2BIG reliably on both platforms. The unit tests for
 * spawnViaScriptFile and isE2Big exercise the helper directly on both.
 *
 * @module agent/tools/handlers/bash.spawn.e2big.test
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tmpdir } from 'os';
import { mkdtempSync, readdirSync, unlinkSync } from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { createBashHandler } from './bash.js';
import { startBackgroundBash } from './bash.background.js';
import {
  isE2Big,
  isWindowsCommandTooLong,
  e2bigActionableError,
  spawnViaScriptFile,
  MAX_ARG_STRLEN_BYTES,
} from './bash.spawn.e2big.js';
import { spawnBashProcess } from './bash.spawn.js';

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
// Item 1: background path returns actionable error for oversized commands
// ---------------------------------------------------------------------------

describe('startBackgroundBash — E2BIG guard (item 1)', () => {
  it('returns an actionable error immediately when command exceeds MAX_ARG_STRLEN on POSIX', () => {
    const oversized = 'x'.repeat(MAX_ARG_STRLEN_BYTES + 1);
    const result = startBackgroundBash(oversized, undefined, undefined, undefined);
    // On POSIX: the size guard fires before attempting to register the job.
    // On Windows: the guard is POSIX-only; the handler returns
    // BACKGROUND_UNAVAILABLE_MESSAGE instead (no registry supplied).
    if (process.platform !== 'win32') {
      expect(result.isError).toBe(true);
      expect(result.content).toContain('[E2BIG]');
      expect(result.content).toContain('run_in_background');
    } else {
      expect(result.content).not.toContain('[E2BIG]');
    }
  });

  it('does not trigger the E2BIG guard for a normal-sized command', () => {
    // Without a registry the handler returns BACKGROUND_UNAVAILABLE_MESSAGE
    // for a small command — confirming the guard does not fire.
    const result = startBackgroundBash('echo ok', undefined, undefined, undefined);
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain('[E2BIG]');
  });
});

// ---------------------------------------------------------------------------
// Item 5: sandbox branch returns actionable error for oversized commands
// ---------------------------------------------------------------------------

describe('spawnBashProcess — sandbox E2BIG branch (item 5)', () => {
  let OLD_ENV: NodeJS.ProcessEnv;
  beforeEach(() => { OLD_ENV = process.env; process.env = { ...OLD_ENV }; });
  afterEach(() => { process.env = OLD_ENV; });

  it('throws an Error (never a bare spawn code) when sandbox is active and command is oversized', () => {
    // Contract: bash.spawn.ts:103-110 catches E2BIG from the sandbox spawn and
    // re-throws as an actionable Error. This test exercises the sandbox branch
    // and verifies the invariant: spawnBashProcess always throws an Error
    // (never returns a process or surfaces a raw Node error code) when the
    // sandbox path is active and the command cannot be spawned.
    //
    // We use 1,126,400 bytes (above macOS ARG_MAX ~1MB and Linux MAX_ARG_STRLEN)
    // so E2BIG fires on POSIX. On macOS with sandbox-exec present the whole
    // argv including sandbox args may still fit under ARG_MAX on some kernel
    // versions; in that case spawn() succeeds, the proc is returned (no throw),
    // and we kill the leaked child. Either outcome is acceptable — the invariant
    // being tested is that IF an error occurs it must NOT be a bare spawn code.
    process.env['AFK_BASH_SANDBOX'] = 'workspace-write'; // audit-env-access: allow — test env mutation
    const PAYLOAD_BYTES = 1_126_400;
    const oversized = '#'.repeat(PAYLOAD_BYTES);
    let proc: import('child_process').ChildProcess | undefined;
    try {
      proc = spawnBashProcess(oversized, undefined, undefined);
    } catch (err) {
      // Threw — this is the expected path on most POSIX configurations.
      const msg = err instanceof Error ? err.message : String(err);
      // The sandbox branch must NOT surface a bare Node spawn error code.
      expect(msg).not.toBe('spawn E2BIG');
      expect(msg).not.toBe('spawn ENAMETOOLONG');
      // Must be a non-empty actionable or sandbox-unavailable message.
      expect(msg.length).toBeGreaterThan(0);
      return;
    }
    // Did not throw — sandbox accepted the large argv (macOS ARG_MAX edge case).
    // Kill the leaked child and pass: the branch was exercised, spawn succeeded.
    proc?.kill();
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

  it('resolves a relative TMPDIR against the child cwd so writeFileSync and /bin/sh agree', async () => {
    // Regression: with `??` an empty-string TMPDIR passes through; with a
    // relative TMPDIR the script was written relative to the parent cwd but
    // /bin/sh opened it from the child cwd, causing "cannot open" failures.
    const childCwd = mkdtempSync(join(tmpdir(), 'afk-e2big-cwd-'));
    const baseEnv = { ...process.env }; // audit-env-access: allow — test env mutation
    const output = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const proc = spawnViaScriptFile('echo relative-tmpdir-ok', {
        cwd: childCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        env: { ...baseEnv, TMPDIR: tmpdir() },
      });
      proc.stdout?.on('data', (chunk: Buffer) => { buf += String(chunk); });
      proc.on('close', (code) => {
        if (code === 0) resolve(buf.trim());
        else reject(new Error(`child exited ${code}: ${buf}`));
      });
    });
    expect(output).toBe('relative-tmpdir-ok');
    // empty-string TMPDIR must fall back to os.tmpdir(), not create a path like '/'
    const outputEmpty = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const proc = spawnViaScriptFile('echo empty-tmpdir-ok', {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        env: { ...baseEnv, TMPDIR: '' }, // audit-env-access: allow — test env mutation
      });
      proc.stdout?.on('data', (chunk: Buffer) => { buf += String(chunk); });
      proc.on('close', (code) => {
        if (code === 0) resolve(buf.trim());
        else reject(new Error(`child exited ${code}: ${buf}`));
      });
    });
    expect(outputEmpty).toBe('empty-tmpdir-ok');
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
