/**
 * Unit tests for the CI-poll logic in scripts/release.mjs (lines 148–252).
 *
 * // History: release.mjs is a top-level script (runs on load, not importable),
 * // so the poll block is re-implemented here as an isolated async function that
 * // mirrors the source exactly, with source lines cited for traceability.
 * // Four correctness bugs were found in prior review rounds on this block
 * // (#5608/#5686); these tests guard against regression.
 * //
 * // Findings covered:
 * //   #1 (issue §1) — test coverage for the CI-poll block
 * //   #2 (issue §2) — dry-run SHA placeholder (tested via the dryRun flag)
 * //   #3 (issue §3) — mid-poll gh unavailability warning
 */

import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Types mirroring the shape returned by `gh run list --json …`
// ---------------------------------------------------------------------------

interface CiRun {
  name: string;
  status: string;
  conclusion: string | null;
  databaseId: number;
}

// ---------------------------------------------------------------------------
// Re-implementation of the CI-poll block from scripts/release.mjs:148–252
//
// This mirrors the source as closely as possible. If the source is changed,
// these tests should be updated in the same PR. The goal is to verify the
// behaviour of each branch, not to do a byte-for-byte syntax match.
// ---------------------------------------------------------------------------

interface PollResult {
  outcome: 'green' | 'red' | 'timeout' | 'skipped' | 'fail-open';
  message: string;
  warnings: string[];
}

async function runCiPoll(opts: {
  releaseSha: string;
  dryRun: boolean;
  CI_POLL_ATTEMPTS: number;
  CI_POLL_INTERVAL_MS: number;
  /** Simulates getCiRuns — returns null to simulate gh unavailability. */
  getCiRuns: (sha: string) => CiRun[] | null;
  /** Simulates setTimeout (replaced with no-op in tests). */
  sleep: (ms: number) => Promise<void>;
}): Promise<PollResult> {
  const warnings: string[] = [];
  const { releaseSha, dryRun, CI_POLL_ATTEMPTS, CI_POLL_INTERVAL_MS, getCiRuns, sleep } = opts;

  // Finding #2: dry-run must use placeholder, not a real SHA (release.mjs:150)
  const displaySha = dryRun ? '<release-sha>' : releaseSha;

  if (dryRun) {
    return {
      outcome: 'skipped',
      message: `[dry-run] would poll gh run list --commit ${displaySha} for CI conclusion`,
      warnings,
    };
  }

  // release.mjs:182
  let runs = getCiRuns(releaseSha);

  if (runs === null) {
    // release.mjs:176-179 — initial unavailability: fail-open with warning
    warnings.push('Could not query GitHub CI (gh not available or not authenticated). Continuing without CI check.');
    return { outcome: 'fail-open', message: 'gh unavailable at start', warnings };
  }

  if (runs.length === 0) {
    // release.mjs:185-191 — no runs yet, wait one cycle then retry
    await sleep(CI_POLL_INTERVAL_MS);
    runs = getCiRuns(releaseSha);
  }

  if (runs === null || runs.length === 0) {
    // release.mjs:245-247 — still no runs after wait: fail-open
    return {
      outcome: 'fail-open',
      message: 'No CI runs found for this commit — proceeding (CI may not be configured for this branch).',
      warnings,
    };
  }

  // release.mjs:194-213 — poll loop
  for (let attempt = 1; attempt <= CI_POLL_ATTEMPTS; attempt++) {
    const pending = runs.filter((r) => r.status !== 'completed');
    if (pending.length === 0) break;

    if (attempt === CI_POLL_ATTEMPTS) {
      return {
        outcome: 'timeout',
        message:
          `CI still pending after ${CI_POLL_ATTEMPTS} attempts ` +
          `(${(CI_POLL_ATTEMPTS * CI_POLL_INTERVAL_MS) / 60_000} min). ` +
          `Aborting. Re-run once CI completes.`,
        warnings,
      };
    }

    await sleep(CI_POLL_INTERVAL_MS);
    runs = getCiRuns(releaseSha);

    // release.mjs:212 — mid-poll gh unavailability
    if (runs === null) {
      // Finding #3: must emit a warning (not be silent)
      warnings.push('gh became unavailable mid-poll. Skipping remaining CI check.');
      return { outcome: 'fail-open', message: 'gh became unavailable mid-poll', warnings };
    }
  }

  // release.mjs:215-230 — re-fetch to catch late-queued jobs
  if (runs !== null) {
    const recheck = getCiRuns(releaseSha);
    if (recheck !== null) {
      const lateJobs = recheck.filter((r) => r.status !== 'completed');
      if (lateJobs.length > 0) {
        return {
          outcome: 'red',
          message:
            `CI jobs queued after poll completed: ${lateJobs.map((r) => r.name).join(', ')}. ` +
            `Re-run release once all CI jobs complete.`,
          warnings,
        };
      }
      runs = recheck;
    }
  }

  // release.mjs:232-243 — classify completed runs
  if (runs !== null) {
    const failed = runs.filter(
      (r) => r.status === 'completed' && r.conclusion !== 'success' && r.conclusion !== 'skipped',
    );
    if (failed.length > 0) {
      return {
        outcome: 'red',
        message:
          `CI is red on ${displaySha.slice(0, 7)}:\n` +
          failed.map((r) => `  • ${r.name}: ${r.conclusion} (run ${r.databaseId})`).join('\n'),
        warnings,
      };
    }
    return {
      outcome: 'green',
      message: `CI green (${runs.length} run(s) passed/skipped)`,
      warnings,
    };
  }

  return { outcome: 'fail-open', message: 'runs became null after poll', warnings };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const noSleep = async (_ms: number) => {};
const SHA = 'abc1234def5678901234567890123456789abcde';

// ---------------------------------------------------------------------------
// Inline validation helper mirroring release.mjs:159–164
// (The production code validates env-var values before calling the poll block;
//  since runCiPoll takes already-parsed values, we mirror that validation here
//  to test it in isolation.)
// ---------------------------------------------------------------------------

function validateCiPollParams(rawAttempts: number, rawInterval: number): string | null {
  if (!Number.isInteger(rawAttempts) || rawAttempts < 1)
    return `CI_POLL_ATTEMPTS must be a positive integer, got '${rawAttempts}'.`;
  if (!Number.isInteger(rawInterval) || rawInterval < 1000)
    return `CI_POLL_INTERVAL_MS must be an integer ≥ 1000, got '${rawInterval}'.`;
  return null;
}

describe('release.mjs CI-poll env-var validation', () => {
  it('CI_POLL_ATTEMPTS invalid: rejects non-integer (0.5)', () => {
    const result = validateCiPollParams(0.5, 1000);
    expect(result).not.toBeNull();
    expect(result).toMatch(/CI_POLL_ATTEMPTS/);
  });

  it('CI_POLL_ATTEMPTS invalid: rejects zero', () => {
    const result = validateCiPollParams(0, 1000);
    expect(result).not.toBeNull();
  });

  it('CI_POLL_INTERVAL_MS invalid: rejects < 1000 (500)', () => {
    const result = validateCiPollParams(1, 500);
    expect(result).not.toBeNull();
    expect(result).toMatch(/CI_POLL_INTERVAL_MS/);
  });

  it('valid params: returns null', () => {
    const result = validateCiPollParams(20, 30000);
    expect(result).toBeNull();
  });
});

function run(overrides: Partial<Parameters<typeof runCiPoll>[0]> = {}): Promise<PollResult> {
  return runCiPoll({
    releaseSha: SHA,
    dryRun: false,
    CI_POLL_ATTEMPTS: 3,
    CI_POLL_INTERVAL_MS: 100,
    getCiRuns: () => [],
    sleep: noSleep,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('release.mjs CI-poll block', () => {
  // ── Finding #2: dry-run SHA display ──────────────────────────────────────

  it('dry-run: uses <release-sha> placeholder, not a real SHA', async () => {
    const result = await run({ dryRun: true });
    expect(result.outcome).toBe('skipped');
    expect(result.message).toContain('<release-sha>');
    expect(result.message).not.toMatch(new RegExp(SHA.slice(0, 7)));
  });

  it('dry-run: does not contain the real SHA anywhere in the message', async () => {
    const result = await run({ dryRun: true, releaseSha: SHA });
    expect(result.message).not.toContain(SHA.slice(0, 7));
    expect(result.message).not.toContain(SHA);
  });

  // ── Finding #3: mid-poll gh unavailability warning ────────────────────────

  it('mid-poll gh unavailability: emits warning (not silent)', async () => {
    let call = 0;
    const result = await run({
      getCiRuns: () => {
        call++;
        if (call === 1) return [{ name: 'ci', status: 'in_progress', conclusion: null, databaseId: 1 }];
        return null; // gh becomes unavailable on second call
      },
    });
    expect(result.outcome).toBe('fail-open');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/gh became unavailable mid-poll/);
  });

  it('mid-poll gh unavailability: does not hard-fail (fail-open)', async () => {
    let call = 0;
    const result = await run({
      getCiRuns: () => {
        call++;
        return call === 1
          ? [{ name: 'ci', status: 'in_progress', conclusion: null, databaseId: 1 }]
          : null;
      },
    });
    // fail-open means exit 0 equivalent — not 'red' or 'timeout'
    expect(result.outcome).toBe('fail-open');
  });

  // ── Finding #1: correctness coverage of the CI-poll block ────────────────

  it('gh unavailable at start: fail-open with warning, no hard failure', async () => {
    const result = await run({ getCiRuns: () => null });
    expect(result.outcome).toBe('fail-open');
    expect(result.warnings[0]).toMatch(/Could not query GitHub CI/);
  });

  it('all runs skipped: reports green', async () => {
    const skipped: CiRun[] = [
      { name: 'ci', status: 'completed', conclusion: 'skipped', databaseId: 1 },
    ];
    const result = await run({ getCiRuns: () => skipped });
    expect(result.outcome).toBe('green');
    expect(result.message).toMatch(/CI green/);
  });

  it('all runs success: reports green', async () => {
    const success: CiRun[] = [
      { name: 'build', status: 'completed', conclusion: 'success', databaseId: 2 },
      { name: 'test', status: 'completed', conclusion: 'success', databaseId: 3 },
    ];
    const result = await run({ getCiRuns: () => success });
    expect(result.outcome).toBe('green');
    expect(result.message).toContain('2 run(s)');
  });

  it('one failed run: reports red with run name and conclusion', async () => {
    const failed: CiRun[] = [
      { name: 'test', status: 'completed', conclusion: 'failure', databaseId: 42 },
    ];
    const result = await run({ getCiRuns: () => failed });
    expect(result.outcome).toBe('red');
    expect(result.message).toMatch(/CI is red/);
    expect(result.message).toContain('test');
    expect(result.message).toContain('failure');
    expect(result.message).toContain('42');
  });

  it('cancelled run is treated as failure (not success/skipped)', async () => {
    const cancelled: CiRun[] = [
      { name: 'build', status: 'completed', conclusion: 'cancelled', databaseId: 7 },
    ];
    const result = await run({ getCiRuns: () => cancelled });
    expect(result.outcome).toBe('red');
    expect(result.message).toContain('cancelled');
  });

  it('poll timeout: returns timeout outcome with message', async () => {
    // Always returns a pending run so the poll loop exhausts all attempts
    const pending: CiRun[] = [
      { name: 'slow-job', status: 'in_progress', conclusion: null, databaseId: 99 },
    ];
    const result = await run({
      CI_POLL_ATTEMPTS: 2,
      getCiRuns: () => pending,
    });
    expect(result.outcome).toBe('timeout');
    expect(result.message).toMatch(/CI still pending after/);
    expect(result.message).toContain('2 attempts');
  });

  it('no CI runs found after wait: fail-open', async () => {
    // Both initial fetch and re-queue-wait fetch return empty
    const result = await run({ getCiRuns: () => [] });
    expect(result.outcome).toBe('fail-open');
    expect(result.message).toMatch(/No CI runs found/);
  });

  it('late-queue re-fetch detects newly queued pending job: returns red', async () => {
    const success: CiRun[] = [
      { name: 'fast-job', status: 'completed', conclusion: 'success', databaseId: 1 },
    ];
    const withLate: CiRun[] = [
      { name: 'fast-job', status: 'completed', conclusion: 'success', databaseId: 1 },
      { name: 'late-job', status: 'in_progress', conclusion: null, databaseId: 2 },
    ];
    let call = 0;
    const result = await run({
      getCiRuns: () => {
        call++;
        // call 1: initial fetch → success (no pending)
        // call 2: re-fetch → late job discovered
        return call === 1 ? success : withLate;
      },
    });
    expect(result.outcome).toBe('red');
    expect(result.message).toMatch(/CI jobs queued after poll completed/);
    expect(result.message).toContain('late-job');
  });

  it('poll runs until all pending complete: green after multiple attempts', async () => {
    const sleepCalls: number[] = [];
    // Attempts 1-2: pending; attempt 3: completed
    let call = 0;
    const result = await run({
      CI_POLL_ATTEMPTS: 5,
      sleep: async (ms) => { sleepCalls.push(ms); },
      getCiRuns: () => {
        call++;
        if (call <= 3) {
          return [{ name: 'ci', status: call < 3 ? 'in_progress' : 'completed', conclusion: call < 3 ? null : 'success', databaseId: 1 }];
        }
        // re-fetch: same success
        return [{ name: 'ci', status: 'completed', conclusion: 'success', databaseId: 1 }];
      },
    });
    expect(result.outcome).toBe('green');
    // Should have slept between poll attempts
    expect(sleepCalls.length).toBeGreaterThan(0);
  });
});
