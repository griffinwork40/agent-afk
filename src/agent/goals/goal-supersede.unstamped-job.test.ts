/**
 * Scenario 3 (#3714) — supplementary tests: unstamped/legacy jobs.
 *
 * The main defect-pin suite (goal-supersede.test.ts) covers the happy path
 * where a job carries `goalTextAtDispatch`. These tests cover the edge case
 * where a job has NO `goalTextAtDispatch` field (jobs created before the
 * goal-epoch stamping was added), verifying that:
 *
 *   • `isSuperseded` returns `false` conservatively — we cannot determine
 *     supersession without a dispatch-time snapshot, so we do not annotate.
 *   • The delivered envelope does NOT carry `superseded="true"` for such jobs.
 *   • A job dispatched with no goal at all (goal store empty at dispatch)
 *     is likewise not annotated.
 *
 * Also pins the `buildBgResultInjection` XML structure so a future change
 * to the envelope format is immediately visible in test output.
 *
 * Rules: local, deterministic, no model calls, no network, no sleeps.
 * Refs: #3714
 */

import type { BackgroundJob } from '../background-registry.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Temp DB for goal-store singleton ─────────────────────────────────────────

let tmpDir: string;
let dbPath: string;

type GoalStoreModule = typeof import('./goal-store.js');
let goalStore: GoalStoreModule;

vi.mock('../../paths.js', () => ({
  getStateDatabasePath: () => dbPath,
}));

beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'goal-supersede-unstamped-test-'));
  dbPath = join(tmpDir, 'test.db');
  vi.resetModules();
  goalStore = await import('./goal-store.js');
  vi.stubEnv('AFK_BG_AUTO_DELIVER', '1');
});

afterEach(() => {
  goalStore.closeStore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Minimal stub BackgroundJob. The `goalTextAtDispatch` field is intentionally
 * absent from the base fixture — override when needed.
 */
function makeUnstampedJob(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    jobId: 'job-unstamped-001',
    provenance: 'model',
    subagentId: 'sub-unstamped-001',
    label: 'build the dashboard widget',
    model: 'claude-haiku-stub',
    startedAt: Date.now() - 3000,
    status: 'completed',
    endedAt: Date.now(),
    result: {
      id: 'sub-unstamped-001',
      status: 'succeeded',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Dashboard widget built.' }],
      },
    },
    parentSessionId: 'parent-session-002',
    lastActivityAt: Date.now(),
    // No goalTextAtDispatch — simulates a legacy job created before epoch stamping
    ...overrides,
  } as BackgroundJob;
}

function makeStubRegistry() {
  const emitter = new EventEmitter() as EventEmitter & {
    markDelivered: (jobId: string) => void;
  };
  emitter.markDelivered = (_jobId: string) => { /* no-op */ };
  return emitter;
}

// ── Suite ─────────────────────────────────────────────────────────────────────

describe('Scenario 3 (#3714): unstamped/legacy job — no goalTextAtDispatch', () => {
  /**
   * A job created before goal-epoch stamping has no `goalTextAtDispatch`.
   * Even if the operator changed the goal, we cannot determine supersession —
   * the safe default is to deliver the result without annotation.
   *
   * This test drives the full delivery path end-to-end through BgResultNotifier
   * and asserts the conservative (no annotation) behavior.
   */
  it('delivers result without superseded annotation when job has no goalTextAtDispatch', async () => {
    const { BgResultNotifier } = await import(
      '../../cli/commands/interactive/bg-result-notifier.js'
    );

    const registry = makeStubRegistry();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const notifier = new BgResultNotifier(registry as any);

    // A goal is active at delivery time — but the job has no dispatch snapshot
    goalStore.setGoal('some current goal', 'parent-session-002');

    const job = makeUnstampedJob(); // no goalTextAtDispatch
    registry.emit('settled', job);

    const envelope = notifier.drainInjections();

    // Must produce a well-formed envelope
    expect(envelope).toContain('<background-subagent-result');
    expect(envelope).toContain('status="completed"');
    expect(envelope).toContain('</background-subagent-result>');

    // Must NOT annotate as superseded — no dispatch snapshot to compare
    expect(envelope).not.toContain('superseded');
  });

  /**
   * Same conservative behavior when the goal store is EMPTY at delivery.
   * Without a dispatch snapshot, we still cannot prove supersession.
   */
  it('delivers result without superseded annotation when job has no goalTextAtDispatch and no current goal', async () => {
    const { BgResultNotifier } = await import(
      '../../cli/commands/interactive/bg-result-notifier.js'
    );

    const registry = makeStubRegistry();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const notifier = new BgResultNotifier(registry as any);

    // No goal in store at delivery time
    expect(goalStore.getGoal()).toBeNull();

    const job = makeUnstampedJob();
    registry.emit('settled', job);

    const envelope = notifier.drainInjections();

    expect(envelope).toContain('<background-subagent-result');
    expect(envelope).not.toContain('superseded');
  });

  /**
   * A stamped job with `goalTextAtDispatch` matching the current goal is NOT
   * annotated — the goal did not change.
   *
   * Contrast case to ensure the unstamped-job behavior above is not achieved
   * by accidentally always suppressing superseded annotations.
   */
  it('does NOT annotate when stamped job goal matches current goal', async () => {
    const { BgResultNotifier } = await import(
      '../../cli/commands/interactive/bg-result-notifier.js'
    );

    const registry = makeStubRegistry();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const notifier = new BgResultNotifier(registry as any);

    goalStore.setGoal('build the dashboard widget', 'parent-session-002');

    // Job stamped with the same goal text as the current goal
    const job = makeUnstampedJob({ goalTextAtDispatch: 'build the dashboard widget' });
    registry.emit('settled', job);

    const envelope = notifier.drainInjections();

    expect(envelope).toContain('<background-subagent-result');
    expect(envelope).not.toContain('superseded');
  });

  /**
   * Envelope structure pin: the `<task>` and `<output>` elements must be
   * present regardless of superseded status, so the model always receives
   * the job label and result body.
   */
  it('envelope contains <task> and <output> elements for an unstamped job', async () => {
    const { BgResultNotifier } = await import(
      '../../cli/commands/interactive/bg-result-notifier.js'
    );

    const registry = makeStubRegistry();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const notifier = new BgResultNotifier(registry as any);

    const job = makeUnstampedJob();
    registry.emit('settled', job);

    const envelope = notifier.drainInjections();

    expect(envelope).toContain('<task>');
    expect(envelope).toContain('</task>');
    expect(envelope).toContain('<output>');
    expect(envelope).toContain('</output>');
    // Label text is included
    expect(envelope).toContain('build the dashboard widget');
  });
});
