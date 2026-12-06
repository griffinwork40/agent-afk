/**
 * Tests for goal-quality-gate.ts — Phase 2a shell-check quality gates.
 *
 * All tests use an injected `spawnFn` stub so no real child processes are
 * forked. The stub returns canned `SpawnResult` values (stdout/stderr as
 * plain strings — no Buffer dependency needed in tests).
 */

import { describe, expect, it } from 'vitest';
import {
  parseChecksEnv,
  runGoalQualityGates,
  MAX_OUTPUT_BYTES,
  CHECKS_SEPARATOR,
  type GateSpawnFn,
} from './goal-quality-gate.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function alwaysPassFn(stdout = ''): GateSpawnFn {
  return (_command, _opts) => ({ status: 0, stdout, stderr: '' });
}

function alwaysFailFn(stderr = 'error', exitCode = 1): GateSpawnFn {
  return (_command, _opts) => ({ status: exitCode, stdout: '', stderr });
}

function timeoutFn(): GateSpawnFn {
  const err = Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' });
  return (_command, _opts) => ({
    status: null,
    stdout: '',
    stderr: '',
    error: err,
  });
}

function signalKillFn(signal = 'SIGKILL'): GateSpawnFn {
  return (_command, _opts) => ({ status: null, stdout: '', stderr: '', signal });
}

function spawnErrorFn(code: string, message: string): GateSpawnFn {
  const err = Object.assign(new Error(message), { code });
  return (_command, _opts) => ({ status: null, stdout: '', stderr: '', error: err });
}

function maxBufferFn(): GateSpawnFn {
  const err = Object.assign(
    new Error('stdout maxBuffer length exceeded'),
    { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
  );
  return (_command, _opts) => ({
    status: null,
    stdout: 'partial output',
    stderr: '',
    error: err,
  });
}

/** Build a stub that returns different results keyed by command string. */
function perCommandFn(
  responses: Record<string, { status: number; stdout?: string; stderr?: string }>,
): GateSpawnFn {
  return (command, _opts) => {
    const r = responses[command];
    if (!r) return { status: 0, stdout: '', stderr: '' };
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
}

// ── parseChecksEnv ────────────────────────────────────────────────────────────

describe('parseChecksEnv', () => {
  it('returns [] for undefined', () => {
    expect(parseChecksEnv(undefined)).toEqual([]);
  });

  it('returns [] for empty string', () => {
    expect(parseChecksEnv('')).toEqual([]);
  });

  it('returns [] for whitespace-only string', () => {
    expect(parseChecksEnv('   ')).toEqual([]);
  });

  it('splits on colon separator', () => {
    expect(parseChecksEnv('pnpm test:pnpm lint')).toEqual(['pnpm test', 'pnpm lint']);
  });

  it('trims whitespace around each command', () => {
    expect(parseChecksEnv(' pnpm test : pnpm lint ')).toEqual(['pnpm test', 'pnpm lint']);
  });

  it('filters out empty segments from consecutive separators', () => {
    expect(parseChecksEnv('pnpm test::pnpm lint')).toEqual(['pnpm test', 'pnpm lint']);
  });

  it('handles a single command with no separator', () => {
    expect(parseChecksEnv('pnpm test')).toEqual(['pnpm test']);
  });

  it('uses the CHECKS_SEPARATOR constant (colon)', () => {
    expect(CHECKS_SEPARATOR).toBe(':');
  });
});

// ── runGoalQualityGates — empty checks ───────────────────────────────────────

describe('runGoalQualityGates — no checks configured', () => {
  it('returns passed=true with empty results when checks is []', () => {
    const report = runGoalQualityGates([], { spawnFn: alwaysPassFn() });
    expect(report.passed).toBe(true);
    expect(report.results).toHaveLength(0);
    expect(report.completedAt).toBeTruthy();
  });

  it('sets commitSha to null when git fails', () => {
    const report = runGoalQualityGates([], {
      spawnFn: alwaysFailFn('not a repo', 128),
      cwd: '/fake',
    });
    expect(report.commitSha).toBeNull();
  });
});

// ── runGoalQualityGates — single passing command ─────────────────────────────

describe('runGoalQualityGates — single passing command', () => {
  it('returns passed=true when exit code is 0', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: alwaysPassFn('all tests passed'),
      cwd: '/fake',
    });
    expect(report.passed).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.command).toBe('pnpm test');
    expect(report.results[0]!.status).toBe('passed');
    expect(report.results[0]!.exitCode).toBe(0);
    expect(report.results[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('captures stdout in output', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: alwaysPassFn('Test suite passed'),
      cwd: '/fake',
    });
    expect(report.results[0]!.output).toContain('Test suite passed');
  });
});

// ── runGoalQualityGates — single failing command ──────────────────────────────

describe('runGoalQualityGates — single failing command', () => {
  it('returns passed=false when exit code is non-zero', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: alwaysFailFn('3 tests failed', 1),
      cwd: '/fake',
    });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.status).toBe('failed');
    expect(report.results[0]!.exitCode).toBe(1);
  });

  it('captures stderr in output', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: alwaysFailFn('3 tests failed'),
      cwd: '/fake',
    });
    expect(report.results[0]!.output).toContain('3 tests failed');
  });
});

// ── runGoalQualityGates — multiple commands ───────────────────────────────────

describe('runGoalQualityGates — multiple commands', () => {
  it('runs all commands and reports each result', () => {
    const spawnFn = perCommandFn({
      'pnpm test': { status: 0, stdout: 'ok' },
      'pnpm lint': { status: 0, stdout: 'lint ok' },
    });
    const report = runGoalQualityGates(['pnpm test', 'pnpm lint'], {
      spawnFn,
      cwd: '/fake',
    });
    expect(report.passed).toBe(true);
    expect(report.results).toHaveLength(2);
    expect(report.results[0]!.command).toBe('pnpm test');
    expect(report.results[1]!.command).toBe('pnpm lint');
  });

  it('returns passed=false if any command fails', () => {
    const spawnFn = perCommandFn({
      'pnpm test': { status: 0, stdout: 'ok' },
      'pnpm lint': { status: 1, stderr: 'lint error' },
    });
    const report = runGoalQualityGates(['pnpm test', 'pnpm lint'], {
      spawnFn,
      cwd: '/fake',
    });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.status).toBe('passed');
    expect(report.results[1]!.status).toBe('failed');
  });

  it('continues running subsequent commands even after a failure', () => {
    const spawnFn = perCommandFn({
      'pnpm test': { status: 1, stderr: 'fail' },
      'pnpm lint': { status: 0, stdout: 'lint ok' },
    });
    const report = runGoalQualityGates(['pnpm test', 'pnpm lint'], {
      spawnFn,
      cwd: '/fake',
    });
    expect(report.results).toHaveLength(2);
    expect(report.results[1]!.status).toBe('passed');
  });
});

// ── runGoalQualityGates — timeout ─────────────────────────────────────────────

describe('runGoalQualityGates — timeout', () => {
  it('records failed status with null exitCode on ETIMEDOUT', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: timeoutFn(),
      cwd: '/fake',
      timeoutMs: 100,
    });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.status).toBe('failed');
    expect(report.results[0]!.exitCode).toBeNull();
    expect(report.results[0]!.output).toContain('timed out');
  });
});

// ── runGoalQualityGates — output truncation ───────────────────────────────────

describe('runGoalQualityGates — output truncation', () => {
  it('truncates combined output exceeding MAX_OUTPUT_BYTES', () => {
    const bigOutput = 'x'.repeat(MAX_OUTPUT_BYTES + 100);
    const spawnFn: GateSpawnFn = () => ({ status: 0, stdout: bigOutput, stderr: '' });
    const report = runGoalQualityGates(['pnpm test'], { spawnFn, cwd: '/fake' });
    expect(report.results[0]!.output).toContain('truncated');
    expect(report.results[0]!.output.length).toBeLessThan(MAX_OUTPUT_BYTES + 200);
  });

  it('does not truncate output within MAX_OUTPUT_BYTES', () => {
    const smallOutput = 'all good';
    const spawnFn: GateSpawnFn = () => ({ status: 0, stdout: smallOutput, stderr: '' });
    const report = runGoalQualityGates(['pnpm test'], { spawnFn, cwd: '/fake' });
    expect(report.results[0]!.output).toBe(smallOutput);
  });
});

// ── runGoalQualityGates — commitSha ───────────────────────────────────────────

describe('runGoalQualityGates — commitSha', () => {
  it('populates commitSha when git rev-parse succeeds', () => {
    const fakeSha = 'abc1234def5678901234567890123456789012345';
    let callCount = 0;
    // Contract: first call is git rev-parse HEAD; subsequent calls are the checks.
    const spawnFn: GateSpawnFn = (_command) => {
      callCount++;
      if (callCount === 1) {
        // git rev-parse HEAD
        return { status: 0, stdout: fakeSha + '\n', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const report = runGoalQualityGates(['pnpm test'], { spawnFn, cwd: '/fake' });
    expect(report.commitSha).toBe(fakeSha);
  });

  it('sets commitSha to null when git fails', () => {
    const spawnFn: GateSpawnFn = () => ({ status: 128, stdout: '', stderr: 'not a git repo' });
    const report = runGoalQualityGates(['pnpm test'], { spawnFn, cwd: '/fake' });
    expect(report.commitSha).toBeNull();
  });
});

// ── runGoalQualityGates — signal kill ────────────────────────────────────────

describe('runGoalQualityGates — signal kill', () => {
  it('records signal name and failed status when process is signal-killed', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: signalKillFn('SIGKILL'),
      cwd: '/fake',
    });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.status).toBe('failed');
    expect(report.results[0]!.exitCode).toBeNull();
    expect(report.results[0]!.signal).toBe('SIGKILL');
    expect(report.results[0]!.output).toContain('SIGKILL');
  });

  it('does not label a signal kill as timed out', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: signalKillFn('SIGTERM'),
      cwd: '/fake',
    });
    expect(report.results[0]!.output).not.toContain('timed out');
    expect(report.results[0]!.signal).toBe('SIGTERM');
  });
});

// ── runGoalQualityGates — spawn errors (ENOENT, ENOBUFS) ─────────────────────

describe('runGoalQualityGates — spawn errors', () => {
  it('labels ENOENT as spawn error, not timed out', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: spawnErrorFn('ENOENT', 'spawn pnpm ENOENT'),
      cwd: '/fake',
    });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.status).toBe('failed');
    expect(report.results[0]!.exitCode).toBeNull();
    expect(report.results[0]!.output).not.toContain('timed out');
    expect(report.results[0]!.output).toContain('ENOENT');
  });

  it('labels ENOBUFS as spawn error, not timed out', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: spawnErrorFn('ENOBUFS', 'spawnSync ENOBUFS'),
      cwd: '/fake',
    });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.output).not.toContain('timed out');
    expect(report.results[0]!.output).toContain('ENOBUFS');
  });
});

// ── runGoalQualityGates — maxBuffer exceeded ─────────────────────────────────

describe('runGoalQualityGates — maxBuffer exceeded', () => {
  it('labels ERR_CHILD_PROCESS_STDIO_MAXBUFFER with distinct diagnostic', () => {
    const report = runGoalQualityGates(['pnpm test'], {
      spawnFn: maxBufferFn(),
      cwd: '/fake',
    });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.status).toBe('failed');
    expect(report.results[0]!.output).toContain('maxBuffer');
    expect(report.results[0]!.output).not.toContain('timed out');
    expect(report.results[0]!.output).not.toContain('spawn error');
  });
});

// ── runGoalQualityGates — spawn throws ───────────────────────────────────────

describe('runGoalQualityGates — spawn throws', () => {
  it('records failed result when spawnFn throws', () => {
    const spawnFn: GateSpawnFn = () => {
      throw new Error('spawn failed: ENOENT');
    };
    const report = runGoalQualityGates(['pnpm test'], { spawnFn, cwd: '/fake' });
    expect(report.passed).toBe(false);
    expect(report.results[0]!.status).toBe('failed');
    expect(report.results[0]!.exitCode).toBeNull();
    expect(report.results[0]!.output).toContain('spawn failed');
  });
});
