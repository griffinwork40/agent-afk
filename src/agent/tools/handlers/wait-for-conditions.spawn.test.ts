/**
 * evaluateCommand against REAL child processes: pins the outcomes the previous
 * `execSync` implementation gave for spawn failure and `maxBuffer` overflow.
 *
 * Also includes an integration test that goes through waitForHandler to prove
 * a command that outlasts one poll interval still succeeds (regression guard
 * for the fix that gives commands their own 30 s signal instead of the
 * per-poll signal).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { evaluateCommand } from './wait-for-conditions.js';
import { waitForHandler } from './wait-for.js';
import { rmRetry } from '../../../__test-utils__/rm-retry.js';

const MIB = 1024 * 1024;
const miss = { met: false, detail: 'command exited -1', data: { exitCode: -1 } };

// These tests run `true` and `cat` as bare command strings.  They work on
// Windows because evaluateCommand spawns via resolveShell(), which uses Git
// Bash on Windows CI — the same shell the bash tool uses — so POSIX utilities
// like `true`, `cat`, and `sleep` are available on every supported platform.
describe('evaluateCommand with real processes', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-for-spawn-'));
    fs.writeFileSync(path.join(dir, 'exact.txt'), 'a'.repeat(MIB));
    fs.writeFileSync(path.join(dir, 'over.txt'), 'a'.repeat(MIB + 1));
  });
  afterAll(() => rmRetry(dir));

  it('reports a miss when cwd does not exist', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'true', cwd: path.join(dir, 'missing') });
    expect(result).toMatchObject(miss);
  });

  it('reports a miss, not an abort, when cwd is a file', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'true', cwd: path.join(dir, 'exact.txt') });
    expect(result).toMatchObject(miss);
    expect(result.data?.['timedOut']).toBeUndefined();
  });

  it('accepts exactly 1 MiB of stdout', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'cat exact.txt', cwd: dir });
    expect(result.met).toBe(true);
  });

  it('reports a miss when stdout exceeds 1 MiB', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'cat over.txt', cwd: dir });
    expect(result).toMatchObject(miss);
  });
});

describe('waitForHandler — command outlasts poll interval (regression guard)', () => {
  let binDir: string;

  beforeAll(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-for-gh-stub-'));

    // Write a stub `gh` that sleeps 1.5 s then echoes a known value.
    // Uses `sleep` which is available on POSIX and Git Bash on Windows.
    // resolveShell() uses Git Bash on Windows CI, so the script runs via bash
    // and `sleep` is available.  Avoid /bin/sh literals (posix-guard).
    const stubContent = [
      '#!/usr/bin/env sh',
      'sleep 1.5',
      'echo "completed"',
    ].join('\n');
    const stubPath = path.join(binDir, 'gh');
    fs.writeFileSync(stubPath, stubContent, { mode: 0o755 });

    // Prepend stub bin dir so our fake `gh` wins over any real one.
    vi.stubEnv('PATH', binDir + path.delimiter + (process.env['PATH'] ?? ''));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rmRetry(binDir);
  });

  it(
    'succeeds when the command takes longer than poll_interval_ms',
    async () => {
      // poll_interval_ms (1 000 ms) < stub sleep (1 500 ms):
      // with the old code the per-poll signal killed the child on attempt 1;
      // with the fix the command gets its own 30 s signal and survives.
      const result = await waitForHandler(
        {
          type: 'command',
          // `gh run list` is on the read-only allowlist
          command: 'gh run list --limit 1 --json status --jq \'.[0].status\'',
          poll_interval_ms: 1000,
          timeout_ms: 15_000,
          stdout_equals: 'completed',
        },
        new AbortController().signal,
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain('succeeded');
      expect(result.content).toContain('1 attempt)');
    },
    20_000, // explicit vitest timeout: stub sleeps 1.5 s, give generous headroom
  );
});
