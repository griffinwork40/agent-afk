/**
 * Tests for the consecutive-missed-slot notification latch (#4831 part 3).
 *
 * Covers:
 *   - `isCountableSkip`: which skip reasons count vs. do not count.
 *   - `MissedSlotNotifyLatch`: threshold, latch, reset, by-design skips.
 *   - `formatMissedSlotAlertMessage`: message shape.
 *   - CronScheduler integration: at most one alert per streak (counting overlap
 *     and budget alerts), reset when execution starts, startup backfill yields one message per task,
 *     notifyOn:'never' suppresses the alert.
 *
 * All tests use a tmp dir and mock the push; no real Telegram contact is made.
 *
 * @module agent/daemon/scheduler.missed-slot-notify.test
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isCountableSkip,
  MissedSlotNotifyLatch,
  formatMissedSlotAlertMessage,
  MISSED_SLOT_STREAK_THRESHOLD,
} from './scheduler.missed-slot-notify.js';
import type { SessionStartSkipReason } from './gates.js';
import type { TelemetryRecord } from './scheduler.js';

// ---------------------------------------------------------------------------
// Hoisted mocks (required by scheduler.ts transitive imports)
// ---------------------------------------------------------------------------

vi.mock('node-cron', async (importOriginal) => {
  const real = await importOriginal<typeof import('node-cron')>();
  return {
    ...real,
    schedule: vi.fn(() => ({
      start: () => {},
      stop: () => {},
      destroy: () => {},
      getStatus: () => 'stopped',
    })),
  };
});

vi.mock('../providers/index.js', () => ({
  resolveProvider: () => { throw new Error('not used in missed-slot-notify tests'); },
  providerForModel: () => 'anthropic',
}));

vi.mock('../default-hook-registry.js', () => ({
  createDefaultHookRegistry: () => ({
    registry: undefined,
    memoryStore: { close: () => {} },
  }),
}));

vi.mock('./shell-task.js', () => ({
  runShellTask: vi.fn(async (task: { taskId: string; command: string }) => ({
    taskId: task.taskId,
    command: task.command,
    trigger: 'cron' as const,
    triggeredAt: new Date().toISOString(),
    durationMs: 0,
    status: 'success' as const,
  })),
}));

import { CronScheduler } from './scheduler.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'afk-missed-slot-notify-'));
}

/** Write a minimal telemetry row to `path`. */
function writeTelemetryRow(
  path: string,
  taskId: string,
  triggeredAt: string,
  status: TelemetryRecord['status'] = 'success',
  skipReason?: SessionStartSkipReason,
): void {
  const row: Partial<TelemetryRecord> = {
    taskId,
    triggeredAt,
    status,
    command: 'run work',
    trigger: 'cron',
    durationMs: 0,
    ...(skipReason !== undefined ? { skipReason } : {}),
  };
  writeFileSync(path, `${JSON.stringify(row)}\n`, { flag: 'a' });
}

/** ISO string for a local wall-clock datetime (no Z suffix — local zone). */
function iso(localDateTime: string): string {
  return new Date(Date.parse(localDateTime)).toISOString();
}

type Notification = { record: TelemetryRecord; details: { responseText?: string } | undefined };

// ---------------------------------------------------------------------------
// isCountableSkip — unit tests
// ---------------------------------------------------------------------------

describe('isCountableSkip', () => {
  it.each<SessionStartSkipReason>(['missed', 'overlap', 'budget-over', 'disabled'])(
    'returns true for countable reason %s',
    (reason) => {
      expect(isCountableSkip(reason)).toBe(true);
    },
  );

  it.each<SessionStartSkipReason>(['not-yet', 'expired', 'malformed', 'cooldown', 'telemetry-unwritable'])(
    'returns false for by-design reason %s',
    (reason) => {
      expect(isCountableSkip(reason)).toBe(false);
    },
  );

  it('returns false for undefined', () => {
    expect(isCountableSkip(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// MissedSlotNotifyLatch — unit tests
// ---------------------------------------------------------------------------

describe('MissedSlotNotifyLatch', () => {
  let latch: MissedSlotNotifyLatch;

  beforeEach(() => {
    latch = new MissedSlotNotifyLatch();
  });

  it('MISSED_SLOT_STREAK_THRESHOLD is 2', () => {
    expect(MISSED_SLOT_STREAK_THRESHOLD).toBe(2);
  });

  it('returns false for the first countable skip', () => {
    expect(latch.recordSlot('t1', 'skipped', 'missed')).toBe(false);
    expect(latch.count('t1')).toBe(1);
    expect(latch.hasAlerted('t1')).toBe(false);
  });

  it('returns true exactly once when count reaches threshold (2)', () => {
    latch.recordSlot('t1', 'skipped', 'missed');
    expect(latch.recordSlot('t1', 'skipped', 'missed')).toBe(true);
    expect(latch.hasAlerted('t1')).toBe(true);
  });

  it('returns false for the third and further skips (latch latched)', () => {
    latch.recordSlot('t1', 'skipped', 'missed');
    latch.recordSlot('t1', 'skipped', 'missed'); // threshold — fires
    expect(latch.recordSlot('t1', 'skipped', 'missed')).toBe(false);
    expect(latch.recordSlot('t1', 'skipped', 'missed')).toBe(false);
  });

  it.each(['success', 'error'] as const)('a completion row (%s) does not touch skips recorded during that run', (status) => {
    latch.recordSlot('t1', 'skipped', 'missed');
    expect(latch.recordSlot('t1', status, undefined)).toBe(false);
    expect(latch.count('t1')).toBe(1);
    expect(latch.recordSlot('t1', 'skipped', 'missed')).toBe(true);
  });

  it('stays silent for the rest of a streak that another alert already covers', () => {
    expect(latch.recordSlot('t1', 'skipped', 'overlap', true)).toBe(false);
    expect(latch.recordSlot('t1', 'skipped', 'budget-over')).toBe(false);
    expect(latch.recordSlot('t1', 'skipped', 'budget-over')).toBe(false);
    expect(latch.count('t1')).toBe(3);
  });

  it('by-design skips do not advance count', () => {
    latch.recordSlot('t1', 'skipped', 'missed');
    latch.recordSlot('t1', 'skipped', 'not-yet');   // by-design — no advance
    latch.recordSlot('t1', 'skipped', 'expired');   // by-design — no advance
    latch.recordSlot('t1', 'skipped', 'cooldown');  // by-design — no advance
    expect(latch.count('t1')).toBe(1);
    expect(latch.recordSlot('t1', 'skipped', 'missed')).toBe(true); // now 2
  });

  it('by-design skips do not reset the streak either', () => {
    latch.recordSlot('t1', 'skipped', 'missed');
    latch.recordSlot('t1', 'skipped', 'not-yet');
    expect(latch.count('t1')).toBe(1);
  });

  it('tracks tasks independently', () => {
    latch.recordSlot('t1', 'skipped', 'missed');
    latch.recordSlot('t1', 'skipped', 'missed'); // t1 fires
    expect(latch.recordSlot('t2', 'skipped', 'missed')).toBe(false); // t2: only 1
    expect(latch.recordSlot('t2', 'skipped', 'missed')).toBe(true);  // t2: now 2
  });

  it('clear() resets a task so a new episode fires again', () => {
    latch.recordSlot('t1', 'skipped', 'missed');
    latch.recordSlot('t1', 'skipped', 'missed'); // alerted
    latch.clear('t1');
    expect(latch.count('t1')).toBe(0);
    expect(latch.hasAlerted('t1')).toBe(false);
    latch.recordSlot('t1', 'skipped', 'missed');
    expect(latch.recordSlot('t1', 'skipped', 'missed')).toBe(true);
  });

  it('_reset() clears all state', () => {
    latch.recordSlot('t1', 'skipped', 'missed');
    latch.recordSlot('t2', 'skipped', 'budget-over');
    latch._reset();
    expect(latch.count('t1')).toBe(0);
    expect(latch.count('t2')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// formatMissedSlotAlertMessage — unit tests
// ---------------------------------------------------------------------------

describe('formatMissedSlotAlertMessage', () => {
  it('includes taskId when no name', () => {
    const msg = formatMissedSlotAlertMessage('my-task', undefined, 2, 'missed', undefined);
    expect(msg).toContain('"my-task"');
    expect(msg).toContain('2 consecutive');
  });

  it('includes task name when provided', () => {
    const msg = formatMissedSlotAlertMessage('t1', 'Morning Digest', 3, 'missed', undefined);
    expect(msg).toContain('"Morning Digest"');
    expect(msg).toContain('(t1)');
  });

  it('includes cron expression when provided', () => {
    const msg = formatMissedSlotAlertMessage('t1', undefined, 2, 'overlap', '0 9 * * *');
    expect(msg).toContain('cron: 0 9 * * *');
  });

  it('includes skipReason', () => {
    const msg = formatMissedSlotAlertMessage('t1', undefined, 2, 'budget-over', undefined);
    expect(msg).toContain('budget-over');
  });

  it('mentions further skips are silent', () => {
    const msg = formatMissedSlotAlertMessage('t1', undefined, 2, 'missed', undefined);
    expect(msg).toContain('without additional alerts');
  });
});

// ---------------------------------------------------------------------------
// CronScheduler integration tests
// ---------------------------------------------------------------------------

describe('CronScheduler missed-slot notification', () => {
  let dir: string;
  let telemetryPath: string;

  beforeEach(() => {
    dir = makeTmpDir();
    telemetryPath = join(dir, 'forge-telemetry.jsonl');
    vi.stubEnv('AFK_HOME', dir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  // ── live skips via tick() ──────────────────────────────────────────────────

  it('2 consecutive overlap skips send only the overlap alert', async () => {
    const notifications: Notification[] = [];

    // Use a session factory that always produces an instant session so we can
    // manually produce overlap skips by calling tick() concurrently.
    let resolveFirst!: () => void;
    const firstRunDone = new Promise<void>((res) => { resolveFirst = res; });

    const scheduler = new CronScheduler({
      telemetryPath,
      budgetGate: async () => ({ skip: false }),
      sessionFactory: (() => ({
        sendMessage: () => firstRunDone.then(() =>
          ({ role: 'assistant' as const, content: 'done', timestamp: new Date() })),
        close: () => Promise.resolve(),
      })) as unknown as NonNullable<ConstructorParameters<typeof CronScheduler>[0]>['sessionFactory'],
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });

    scheduler.register({
      taskId: 'overlap-task',
      command: 'work',
      trigger: 'cron',
      cronExpression: '* * * * *',
      executor: 'agent',
      notifyOn: 'always',
    });

    // Start tick 1 (holds the in-flight slot)
    const tick1 = scheduler.tick('overlap-task');
    // Ticks 2 and 3 overlap while tick 1 is in progress
    const tick2 = await scheduler.tick('overlap-task');
    const tick3 = await scheduler.tick('overlap-task');

    // Unblock tick 1
    resolveFirst();
    await tick1;
    await scheduler.stop();

    expect(tick2.status).toBe('skipped');
    expect(tick2.skipReason).toBe('overlap');
    expect(tick3.status).toBe('skipped');
    expect(tick3.skipReason).toBe('overlap');

    // The overlap alert is the streak's one alert; no missed-slot alert follows.
    const overlapAlerts = notifications.filter((n) => n.record.skipReason === 'overlap');
    expect(overlapAlerts).toHaveLength(1);
    expect(overlapAlerts[0]?.details?.responseText).toContain('Overlap detected');
  });

  it('no notification after only 1 consecutive skip', async () => {
    const notifications: Notification[] = [];
    let resolveFirst!: () => void;
    const firstRunDone = new Promise<void>((res) => { resolveFirst = res; });

    const scheduler = new CronScheduler({
      telemetryPath,
      budgetGate: async () => ({ skip: false }),
      sessionFactory: (() => ({
        sendMessage: () => firstRunDone.then(() =>
          ({ role: 'assistant' as const, content: 'done', timestamp: new Date() })),
        close: () => Promise.resolve(),
      })) as unknown as NonNullable<ConstructorParameters<typeof CronScheduler>[0]>['sessionFactory'],
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });

    scheduler.register({
      taskId: 'single-skip-task',
      command: 'work',
      trigger: 'cron',
      cronExpression: '* * * * *',
      executor: 'agent',
      notifyOn: 'always',
    });

    const tick1 = scheduler.tick('single-skip-task');
    const tick2 = await scheduler.tick('single-skip-task'); // 1 overlap skip
    resolveFirst();
    await tick1;
    await scheduler.stop();

    expect(tick2.skipReason).toBe('overlap');

    const missedAlerts = notifications.filter(
      (n) => n.details?.responseText?.includes('consecutive'),
    );
    expect(missedAlerts).toHaveLength(0);
  });

  it('notifyOn:never suppresses the missed-slot alert', async () => {
    const notifications: Notification[] = [];
    let resolveFirst!: () => void;
    const firstRunDone = new Promise<void>((res) => { resolveFirst = res; });

    const scheduler = new CronScheduler({
      telemetryPath,
      budgetGate: async () => ({ skip: false }),
      sessionFactory: (() => ({
        sendMessage: () => firstRunDone.then(() =>
          ({ role: 'assistant' as const, content: 'done', timestamp: new Date() })),
        close: () => Promise.resolve(),
      })) as unknown as NonNullable<ConstructorParameters<typeof CronScheduler>[0]>['sessionFactory'],
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });

    scheduler.register({
      taskId: 'silent-task',
      command: 'work',
      trigger: 'cron',
      cronExpression: '* * * * *',
      executor: 'agent',
      notifyOn: 'never', // suppress all notifications
    });

    const tick1 = scheduler.tick('silent-task');
    await scheduler.tick('silent-task'); // overlap 1
    await scheduler.tick('silent-task'); // overlap 2 — would alert but notifyOn:never
    resolveFirst();
    await tick1;
    await scheduler.stop();

    // No missed-slot alerts — notifyOn:never suppresses them
    const missedAlerts = notifications.filter(
      (n) => n.details?.responseText?.includes('consecutive'),
    );
    expect(missedAlerts).toHaveLength(0);
  });

  // ── startup backfill via backfillOnStart() ─────────────────────────────────

  it('startup backfill of ≥2 missed slots fires exactly one notification per task', async () => {
    // Seed: last run was 3 days ago — 3 daily missed slots on startup
    writeTelemetryRow(telemetryPath, 'daily-task', iso('2026-12-19T09:00:00'));

    const notifications: Notification[] = [];
    const nowMs = Date.parse('2026-12-22T09:30:00');

    const scheduler = new CronScheduler({
      telemetryPath,
      now: () => nowMs,
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });

    scheduler.register({
      taskId: 'daily-task',
      command: 'daily work',
      trigger: 'cron',
      cronExpression: '0 9 * * *',
      executor: 'shell',
      notifyOn: 'always',
    });

    await scheduler.backfillOnStart();
    await scheduler.stop();

    // 3 missed rows written, but exactly 1 consecutive-miss alert
    const missedAlerts = notifications.filter(
      (n) => n.record.skipReason === 'missed' && n.details?.responseText?.includes('consecutive'),
    );
    expect(missedAlerts).toHaveLength(1);
    expect(missedAlerts[0]?.details?.responseText).toContain('daily-task');
  });

  it('startup backfill of only 1 missed slot fires no notification', async () => {
    // Last run was yesterday — only 1 missed slot
    writeTelemetryRow(telemetryPath, 'daily-task', iso('2026-12-21T09:00:00'));

    const notifications: Notification[] = [];
    const nowMs = Date.parse('2026-12-22T09:30:00');

    const scheduler = new CronScheduler({
      telemetryPath,
      now: () => nowMs,
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });

    scheduler.register({
      taskId: 'daily-task',
      command: 'daily work',
      trigger: 'cron',
      cronExpression: '0 9 * * *',
      executor: 'shell',
      notifyOn: 'always',
    });

    await scheduler.backfillOnStart();
    await scheduler.stop();

    const missedAlerts = notifications.filter(
      (n) => n.details?.responseText?.includes('consecutive'),
    );
    expect(missedAlerts).toHaveLength(0);
  });

  it('startup backfill fires one alert per task (multiple tasks)', async () => {
    writeTelemetryRow(telemetryPath, 'task-a', iso('2026-12-19T09:00:00')); // 3 missed
    writeTelemetryRow(telemetryPath, 'task-b', iso('2026-12-19T14:00:00')); // 3 missed

    const notifications: Notification[] = [];
    const nowMs = Date.parse('2026-12-22T15:00:00');

    const scheduler = new CronScheduler({
      telemetryPath,
      now: () => nowMs,
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });

    for (const taskId of ['task-a', 'task-b']) {
      scheduler.register({
        taskId,
        command: `work-${taskId}`,
        trigger: 'cron',
        cronExpression: taskId === 'task-a' ? '0 9 * * *' : '0 14 * * *',
        executor: 'shell',
        notifyOn: 'always',
      });
    }

    await scheduler.backfillOnStart();
    await scheduler.stop();

    const alertsByTask = new Map<string, number>();
    for (const n of notifications) {
      if (n.details?.responseText?.includes('consecutive')) {
        alertsByTask.set(n.record.taskId, (alertsByTask.get(n.record.taskId) ?? 0) + 1);
      }
    }
    expect(alertsByTask.get('task-a')).toBe(1);
    expect(alertsByTask.get('task-b')).toBe(1);
  });

  it('startup backfill with notifyOn:never fires no notification', async () => {
    writeTelemetryRow(telemetryPath, 'silent-task', iso('2026-12-19T09:00:00')); // 3 missed

    const notifications: Notification[] = [];
    const nowMs = Date.parse('2026-12-22T09:30:00');

    const scheduler = new CronScheduler({
      telemetryPath,
      now: () => nowMs,
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });

    scheduler.register({
      taskId: 'silent-task',
      command: 'work',
      trigger: 'cron',
      cronExpression: '0 9 * * *',
      executor: 'shell',
      notifyOn: 'never',
    });

    await scheduler.backfillOnStart();
    await scheduler.stop();

    const missedAlerts = notifications.filter(
      (n) => n.details?.responseText?.includes('consecutive'),
    );
    expect(missedAlerts).toHaveLength(0);
  });

  // ── reset point and one alert per streak ───────────────────────────────────

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => { resolve = res; });
    return { promise, resolve };
  }

  const TASK = 'streak-task';
  const OTHER = 'other-task';

  /**
   * Scheduler with a switchable budget gate and sessions that stay open until
   * `finish()`. `started()` resolves once the current session received its
   * command, so a test can act while the run is really executing.
   * `notifyOn: 'failure'` (the schedule-store default) sends no ordinary notice
   * for a skipped row, so every skipped row delivered here is an alert.
   */
  function makeHarness(notifyOn: 'failure' | 'never' = 'failure', cwd?: string) {
    const notifications: Notification[] = [];
    const budget = { over: false };
    let running = deferred();
    let release = deferred();
    const scheduler = new CronScheduler({
      telemetryPath,
      now: () => Date.parse('2026-12-22T09:30:00'),
      budgetGate: async () => (budget.over
        ? { skip: true, provider: 'anthropic', binding: { key: 'fiveHour', label: '5h', utilization: 0.95, pct: 95 } }
        : { skip: false }),
      sessionFactory: (() => ({
        sendMessage: async () => {
          running.resolve();
          await release.promise;
          return { role: 'assistant' as const, content: 'done', timestamp: new Date() };
        },
        close: () => Promise.resolve(),
      })) as unknown as NonNullable<ConstructorParameters<typeof CronScheduler>[0]>['sessionFactory'],
      onTaskComplete: (record, details) => {
        notifications.push({ record, details: details as Notification['details'] });
      },
    });
    for (const taskId of [TASK, OTHER]) {
      scheduler.register({
        taskId, command: 'work', trigger: 'cron', cronExpression: '0 9 * * *', executor: 'agent', notifyOn,
        ...(cwd !== undefined && taskId === TASK ? { cwd } : {}),
      });
    }
    const latch = (scheduler as unknown as { missedSlotAlerts: MissedSlotNotifyLatch }).missedSlotAlerts;
    return {
      scheduler, notifications, budget, latch,
      started: () => running.promise,
      finish: () => { release.resolve(); },
      /** Run TASK once, start to finish. */
      async runToEnd() {
        running = deferred();
        release = deferred();
        release.resolve();
        expect((await scheduler.tick(TASK)).status).toBe('success');
        release = deferred();
      },
      /** Spend the shared budget alert on OTHER, so TASK's budget skips are suppressed. */
      async openBudgetEpisode() {
        budget.over = true;
        await scheduler.tick(OTHER);
      },
      alerts: () => notifications.filter((n) => n.record.taskId === TASK && n.record.status === 'skipped'),
    };
  }

  it('a run resets the streak so the next streak alerts again', async () => {
    writeTelemetryRow(telemetryPath, TASK, iso('2026-12-19T09:00:00')); // 3 missed
    const h = makeHarness();
    await h.scheduler.backfillOnStart();
    expect(h.alerts()).toHaveLength(1);

    await h.runToEnd();
    await h.openBudgetEpisode();
    await h.scheduler.tick(TASK);
    expect(h.alerts()).toHaveLength(1); // first skip of the new streak
    await h.scheduler.tick(TASK);
    expect(h.alerts()).toHaveLength(2);
    await h.scheduler.tick(TASK);
    expect(h.alerts()).toHaveLength(2);
    await h.scheduler.stop();
  });

  it('resets when execution starts, so a miss before the run and an overlap during it do not add up', async () => {
    writeTelemetryRow(telemetryPath, TASK, iso('2026-12-21T09:00:00')); // 1 missed
    const h = makeHarness();
    await h.scheduler.backfillOnStart();
    expect(h.latch.count(TASK)).toBe(1);

    const run = h.scheduler.tick(TASK);
    await h.started();
    expect(h.latch.count(TASK)).toBe(0); // reset while the run is still going
    expect((await h.scheduler.tick(TASK)).skipReason).toBe('overlap');
    expect(h.latch.count(TASK)).toBe(1);
    h.finish();
    await run;

    expect(h.alerts()).toHaveLength(1);
    expect(h.alerts()[0]?.details?.responseText).toContain('Overlap detected');
    await h.scheduler.stop();
  });

  it('the completion row keeps the streak that began during the run', async () => {
    const h = makeHarness();
    const run = h.scheduler.tick(TASK);
    await h.started();
    await h.scheduler.tick(TASK); // overlap: the streak's one alert
    h.finish();
    await run;
    expect(h.latch.count(TASK)).toBe(1);

    await h.openBudgetEpisode();
    await h.scheduler.tick(TASK);
    await h.scheduler.tick(TASK);
    expect(h.alerts()).toHaveLength(1);
    expect(h.alerts()[0]?.record.skipReason).toBe('overlap');
    await h.scheduler.stop();
  });

  it('2 consecutive budget skips give exactly one alert, whichever task the budget alert named', async () => {
    const named = makeHarness();
    named.budget.over = true;
    for (let i = 0; i < 3; i += 1) await named.scheduler.tick(TASK);
    expect(named.alerts()).toHaveLength(1);
    expect(named.alerts()[0]?.details?.responseText).toContain('Usage over budget');
    await named.scheduler.stop();

    const unnamed = makeHarness();
    await unnamed.openBudgetEpisode();
    for (let i = 0; i < 3; i += 1) await unnamed.scheduler.tick(TASK);
    expect(unnamed.alerts()).toHaveLength(1);
    expect(unnamed.alerts()[0]?.details?.responseText).toContain('2 consecutive scheduled slots');
    await unnamed.scheduler.stop();
  });

  it('a run stopped by a missing cwd does not reset the streak', async () => {
    writeTelemetryRow(telemetryPath, TASK, iso('2026-12-21T09:00:00')); // 1 missed
    const h = makeHarness('failure', join(dir, 'gone'));
    await h.scheduler.backfillOnStart();
    expect((await h.scheduler.tick(TASK)).status).toBe('error');
    expect(h.latch.count(TASK)).toBe(1);
    await h.scheduler.stop();
  });

  it('notifyOn:never still tracks and resets the streak without a missed-slot alert', async () => {
    writeTelemetryRow(telemetryPath, TASK, iso('2026-12-19T09:00:00')); // 3 missed
    const h = makeHarness('never');
    await h.scheduler.backfillOnStart();
    expect(h.latch.count(TASK)).toBe(3);
    await h.runToEnd();
    expect(h.latch.count(TASK)).toBe(0);
    await h.openBudgetEpisode();
    await h.scheduler.tick(TASK);
    await h.scheduler.tick(TASK);
    expect(h.latch.count(TASK)).toBe(2);
    expect(h.alerts()).toHaveLength(0);
    await h.scheduler.stop();
  });

  it.each(['shell', 'builtin'] as const)('a %s run resets the streak when it starts', async (executor) => {
    const h = makeHarness();
    h.scheduler.register({
      taskId: 'non-agent', command: executor === 'builtin' ? 'tool-health' : 'true',
      trigger: 'cron', cronExpression: '0 9 * * *', executor,
    });
    h.latch.recordSlot('non-agent', 'skipped', 'missed');
    await h.scheduler.tick('non-agent');
    expect(h.latch.count('non-agent')).toBe(0);
    await h.scheduler.stop();
  });
});
