/**
 * Tests for missed-slot backfill (#4831 part 2).
 *
 * Covers:
 *   - `enumerateMissedSlots`: slot enumeration logic, cap enforcement, edge cases.
 *   - `makeMissedSlotRecord`: telemetry record shape.
 *   - `backfillMissedSlots`: end-to-end with a real tmp dir (not `~/.afk`).
 *   - `CronScheduler.backfillOnStart()`: integration with the scheduler registry.
 *
 * @module agent/daemon/scheduler.missed-slots.test
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enumerateMissedSlots,
  makeMissedSlotRecord,
  backfillMissedSlots,
  MISSED_BACKFILL_CAP,
} from './scheduler.missed-slots.js';
import type { ScheduledTask } from './triggers.js';
import type { TelemetryRecord } from './scheduler.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('node-cron', async (importOriginal) => {
  // Use the real node-cron for parse/validate; only stub schedule.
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
  resolveProvider: () => { throw new Error('not used in missed-slots tests'); },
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
  return mkdtempSync(join(tmpdir(), 'afk-missed-slots-'));
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    taskId: 'daily-digest',
    command: 'run digest',
    trigger: 'cron',
    cronExpression: '0 9 * * *',
    ...overrides,
  };
}

/**
 * ISO string for a LOCAL wall-clock time. Cron slots are matched in the
 * host's local zone (node-cron's default), so fixtures are written as local
 * times (no `Z`) to keep these tests independent of the runner's TZ.
 */
function iso(localDateTime: string): string {
  return new Date(Date.parse(localDateTime)).toISOString();
}

/** Write a minimal telemetry row for a task at a given ISO timestamp. */
function writeTelemetryRow(path: string, taskId: string, triggeredAt: string, status = 'success'): void {
  const row: Partial<TelemetryRecord> = { taskId, triggeredAt, status: status as TelemetryRecord['status'], command: 'run digest', trigger: 'cron', durationMs: 100 };
  writeFileSync(path, `${JSON.stringify(row)}\n`, { flag: 'a' });
}

// ---------------------------------------------------------------------------
// enumerateMissedSlots — unit tests
// ---------------------------------------------------------------------------

describe('enumerateMissedSlots', () => {
  it('returns empty array when beforeMs <= afterMs', () => {
    expect(enumerateMissedSlots('0 9 * * *', 1000, 1000, 24)).toEqual([]);
    expect(enumerateMissedSlots('0 9 * * *', 2000, 1000, 24)).toEqual([]);
  });

  it('returns empty array for a window narrower than one minute', () => {
    const base = Date.parse('2026-12-22T09:00:00');
    expect(enumerateMissedSlots('0 9 * * *', base, base + 59_000, 24)).toEqual([]);
  });

  it('detects a single missed daily slot', () => {
    // Last fired: Dec 20 09:00 local; now: Dec 21 09:30 local → one missed slot on Dec 21
    const after = Date.parse('2026-12-20T09:00:00');
    const before = Date.parse('2026-12-21T09:30:00');
    const slots = enumerateMissedSlots('0 9 * * *', after, before, 24);
    expect(slots).toHaveLength(1);
    expect(new Date(slots[0]!).toISOString()).toBe(iso('2026-12-21T09:00:00'));
  });

  it('detects multiple missed daily slots', () => {
    // Last fired: Dec 20 09:00; now: Dec 23 10:00 → Dec 21, Dec 22, Dec 23 09:00
    const after = Date.parse('2026-12-20T09:00:00');
    const before = Date.parse('2026-12-23T10:00:00');
    const slots = enumerateMissedSlots('0 9 * * *', after, before, 24);
    expect(slots).toHaveLength(3);
    expect(new Date(slots[0]!).toISOString()).toBe(iso('2026-12-21T09:00:00'));
    expect(new Date(slots[2]!).toISOString()).toBe(iso('2026-12-23T09:00:00'));
  });

  it('detects multiple missed every-5-min slots', () => {
    // Last fired: 09:00; now: 09:20 → 09:05, 09:10, 09:15
    const after = Date.parse('2026-12-22T09:00:00');
    const before = Date.parse('2026-12-22T09:20:00');
    const slots = enumerateMissedSlots('*/5 * * * *', after, before, 24);
    expect(slots).toHaveLength(3);
    expect(new Date(slots[0]!).toISOString()).toBe(iso('2026-12-22T09:05:00'));
    expect(new Date(slots[2]!).toISOString()).toBe(iso('2026-12-22T09:15:00'));
  });

  it('caps results at the specified cap', () => {
    // 7-day gap on a minutely task would produce 10 080 slots — cap at 24
    const after = Date.parse('2026-12-15T00:00:00');
    const before = Date.parse('2026-12-22T00:00:00');
    const slots = enumerateMissedSlots('* * * * *', after, before, 24);
    expect(slots).toHaveLength(24);
  });

  it('uses MISSED_BACKFILL_CAP as the default cap sentinel (matches constant)', () => {
    expect(MISSED_BACKFILL_CAP).toBe(24);
  });

  it('excludes the beforeMs boundary (the current minute is not yet missed)', () => {
    // nowMs is exactly on the slot — that slot has not *missed*, it is *now*
    const after = Date.parse('2026-12-20T09:00:00');
    const before = Date.parse('2026-12-22T09:00:00'); // exactly the slot
    const slots = enumerateMissedSlots('0 9 * * *', after, before, 24);
    // Dec 21 09:00 is missed; Dec 22 09:00 is excluded (== beforeMs / now)
    expect(slots).toHaveLength(1);
    expect(new Date(slots[0]!).toISOString()).toBe(iso('2026-12-21T09:00:00'));
  });

  it('excludes the afterMs boundary (already fired)', () => {
    // The slot at exactly afterMs already fired — do not re-report it
    const after = Date.parse('2026-12-21T09:00:00');
    const before = Date.parse('2026-12-22T09:30:00');
    const slots = enumerateMissedSlots('0 9 * * *', after, before, 24);
    // Only Dec 22 09:00 is missed
    expect(slots).toHaveLength(1);
    expect(new Date(slots[0]!).toISOString()).toBe(iso('2026-12-22T09:00:00'));
  });

  // Review finding (PR #6009): node-cron fires in local time (no `timezone`
  // option), so slots must be matched in local time, not UTC.
  it('matches slots in local time, not UTC (non-UTC host)', () => {
    vi.stubEnv('TZ', 'America/New_York');
    try {
      // 09:00 New York in December (EST, UTC-5) is 14:00 UTC.
      const after = Date.parse('2026-12-20T15:00:00Z');
      const before = Date.parse('2026-12-21T15:00:00Z');
      const slots = enumerateMissedSlots('0 9 * * *', after, before, 24);
      expect(slots.map((ms) => new Date(ms).toISOString())).toEqual(['2026-12-21T14:00:00.000Z']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns empty for an unparseable expression without throwing', () => {
    expect(() => enumerateMissedSlots('not-a-cron', 0, Date.now(), 24)).not.toThrow();
    expect(enumerateMissedSlots('not-a-cron', 0, Date.now(), 24)).toEqual([]);
  });

  it('returns slots in ascending order', () => {
    const after = Date.parse('2026-12-20T09:00:00');
    const before = Date.parse('2026-12-22T10:00:00');
    const slots = enumerateMissedSlots('0 9 * * *', after, before, 24);
    for (let i = 1; i < slots.length; i++) {
      expect(slots[i]!).toBeGreaterThan(slots[i - 1]!);
    }
  });
});

// ---------------------------------------------------------------------------
// makeMissedSlotRecord — unit tests
// ---------------------------------------------------------------------------

describe('makeMissedSlotRecord', () => {
  const SLOT_MS = Date.parse('2026-12-21T09:00:00');

  it('returns status:skipped with skipReason:missed', () => {
    const record = makeMissedSlotRecord(makeTask(), SLOT_MS);
    expect(record.status).toBe('skipped');
    expect(record.skipReason).toBe('missed');
  });

  it('sets triggeredAt to the slot time (not now)', () => {
    const record = makeMissedSlotRecord(makeTask(), SLOT_MS);
    expect(record.triggeredAt).toBe(new Date(SLOT_MS).toISOString());
  });

  it('sets durationMs to 0', () => {
    const record = makeMissedSlotRecord(makeTask(), SLOT_MS);
    expect(record.durationMs).toBe(0);
  });

  it('sets trigger to cron', () => {
    const record = makeMissedSlotRecord(makeTask(), SLOT_MS);
    expect(record.trigger).toBe('cron');
  });

  it('includes cronExpression when task has one', () => {
    const record = makeMissedSlotRecord(makeTask({ cronExpression: '0 9 * * *' }), SLOT_MS);
    expect(record.cronExpression).toBe('0 9 * * *');
  });

  it('omits cronExpression when task has none', () => {
    const record = makeMissedSlotRecord(makeTask({ cronExpression: undefined }), SLOT_MS);
    expect(record.cronExpression).toBeUndefined();
  });

  it('includes name when task has one', () => {
    const record = makeMissedSlotRecord(makeTask({ name: 'Morning Digest' }), SLOT_MS);
    expect(record.name).toBe('Morning Digest');
  });

  it('omits name when task has none', () => {
    const record = makeMissedSlotRecord(makeTask(), SLOT_MS);
    expect(record.name).toBeUndefined();
  });

  it('includes taskId and command', () => {
    const record = makeMissedSlotRecord(makeTask({ taskId: 'my-task', command: 'do work' }), SLOT_MS);
    expect(record.taskId).toBe('my-task');
    expect(record.command).toBe('do work');
  });
});

// ---------------------------------------------------------------------------
// backfillMissedSlots — integration with real tmp dir
// ---------------------------------------------------------------------------

describe('backfillMissedSlots', () => {
  let dir: string;
  let telemetryPath: string;

  beforeEach(() => {
    dir = makeTmpDir();
    telemetryPath = join(dir, 'forge-telemetry.jsonl');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes missed rows for each gap slot', async () => {
    // Last run: Dec 20 09:00; now: Dec 22 09:30 → two missed slots
    writeTelemetryRow(telemetryPath, 'daily-digest', iso('2026-12-20T09:00:00'));

    const written: TelemetryRecord[] = [];
    const count = await backfillMissedSlots({
      task: makeTask(),
      nowMs: Date.parse('2026-12-22T09:30:00'),
      telemetryPath,
      writeTelemetry: (r) => { written.push(r); },
    });

    expect(count).toBe(2);
    expect(written).toHaveLength(2);
    expect(written[0]!.skipReason).toBe('missed');
    expect(written[0]!.triggeredAt).toBe(iso('2026-12-21T09:00:00'));
    expect(written[1]!.triggeredAt).toBe(iso('2026-12-22T09:00:00'));
  });

  it('returns 0 when no prior telemetry exists (never-run task)', async () => {
    const count = await backfillMissedSlots({
      task: makeTask(),
      nowMs: Date.parse('2026-12-22T09:30:00'),
      telemetryPath,
      writeTelemetry: () => {},
    });
    expect(count).toBe(0);
  });

  it('returns 0 when no slots fell in the gap', async () => {
    // Last run was 10 minutes ago on a daily task — no missed slots
    writeTelemetryRow(telemetryPath, 'daily-digest', iso('2026-12-22T09:00:00'));
    const count = await backfillMissedSlots({
      task: makeTask(),
      nowMs: Date.parse('2026-12-22T09:10:00'),
      telemetryPath,
      writeTelemetry: () => {},
    });
    expect(count).toBe(0);
  });

  it('caps at MISSED_BACKFILL_CAP rows even for a long outage', async () => {
    // 30-day gap on a daily task → 29 slots, capped at 24
    writeTelemetryRow(telemetryPath, 'daily-digest', iso('2026-11-21T09:00:00'));
    const written: TelemetryRecord[] = [];
    const count = await backfillMissedSlots({
      task: makeTask(),
      nowMs: Date.parse('2026-12-22T09:30:00'),
      telemetryPath,
      writeTelemetry: (r) => { written.push(r); },
    });
    expect(count).toBe(MISSED_BACKFILL_CAP);
    expect(written).toHaveLength(MISSED_BACKFILL_CAP);
  });

  it('is idempotent: a second call does not duplicate rows', async () => {
    // First backfill writes rows into the telemetry file.
    writeTelemetryRow(telemetryPath, 'daily-digest', iso('2026-12-20T09:00:00'));

    const nowMs = Date.parse('2026-12-22T09:30:00');

    // First pass: writes 2 missed rows to the telemetry file directly.
    const firstWritten: TelemetryRecord[] = [];
    await backfillMissedSlots({
      task: makeTask(),
      nowMs,
      telemetryPath,
      writeTelemetry: (r) => {
        firstWritten.push(r);
        // Also append to the file so the second pass can read them.
        writeFileSync(telemetryPath, `${JSON.stringify(r)}\n`, { flag: 'a' });
      },
    });
    expect(firstWritten).toHaveLength(2);

    // Second pass: telemetry file now has the Dec 22 missed row as latest.
    const secondWritten: TelemetryRecord[] = [];
    const count2 = await backfillMissedSlots({
      task: makeTask(),
      nowMs,
      telemetryPath,
      writeTelemetry: (r) => { secondWritten.push(r); },
    });
    expect(count2).toBe(0);
    expect(secondWritten).toHaveLength(0);
  });

  it('skips tasks with no cronExpression', async () => {
    writeTelemetryRow(telemetryPath, 'runat-task', iso('2026-12-20T09:00:00'));
    const count = await backfillMissedSlots({
      task: makeTask({ cronExpression: undefined, trigger: 'cron' }),
      nowMs: Date.parse('2026-12-22T09:30:00'),
      telemetryPath,
      writeTelemetry: () => { throw new Error('should not be called'); },
    });
    expect(count).toBe(0);
  });

  it('skips sessionstart-only tasks', async () => {
    writeTelemetryRow(telemetryPath, 'ss-task', iso('2026-12-20T09:00:00'));
    const count = await backfillMissedSlots({
      task: makeTask({ trigger: 'sessionstart', cronExpression: undefined }),
      nowMs: Date.parse('2026-12-22T09:30:00'),
      telemetryPath,
      writeTelemetry: () => { throw new Error('should not be called'); },
    });
    expect(count).toBe(0);
  });

  it('uses a custom cap when provided', async () => {
    writeTelemetryRow(telemetryPath, 'daily-digest', iso('2026-11-21T09:00:00'));
    const written: TelemetryRecord[] = [];
    const count = await backfillMissedSlots({
      task: makeTask(),
      nowMs: Date.parse('2026-12-22T09:30:00'),
      telemetryPath,
      writeTelemetry: (r) => { written.push(r); },
      cap: 3,
    });
    expect(count).toBe(3);
    expect(written).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// CronScheduler.backfillOnStart() — scheduler integration
// ---------------------------------------------------------------------------

describe('CronScheduler.backfillOnStart()', () => {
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

  it('writes missed rows for all registered cron tasks with gaps', async () => {
    // Seed telemetry: last run was two days ago at 09:00
    writeTelemetryRow(telemetryPath, 'morning-task', iso('2026-12-20T09:00:00'));

    const nowMs = Date.parse('2026-12-22T09:30:00');
    const scheduler = new CronScheduler({ telemetryPath, now: () => nowMs });

    scheduler.register({
      taskId: 'morning-task',
      command: 'run morning',
      trigger: 'cron',
      cronExpression: '0 9 * * *',
      executor: 'shell',
    });

    const result = await scheduler.backfillOnStart();

    expect(result.get('morning-task')).toBe(2);

    // Verify rows were actually written to the file.
    const lines = readFileSync(telemetryPath, 'utf-8').trim().split('\n').filter(Boolean);
    const missedRows = lines
      .map((l) => JSON.parse(l) as TelemetryRecord)
      .filter((r) => r.taskId === 'morning-task' && r.skipReason === 'missed');
    expect(missedRows).toHaveLength(2);
    expect(missedRows[0]!.triggeredAt).toBe(iso('2026-12-21T09:00:00'));
    expect(missedRows[1]!.triggeredAt).toBe(iso('2026-12-22T09:00:00'));

    await scheduler.stop();
  });

  it('returns empty map when no tasks have gaps', async () => {
    // Last run was 10 minutes ago — no missed slots on a daily task
    writeTelemetryRow(telemetryPath, 'morning-task', iso('2026-12-22T09:00:00'));

    const nowMs = Date.parse('2026-12-22T09:10:00');
    const scheduler = new CronScheduler({ telemetryPath, now: () => nowMs });

    scheduler.register({
      taskId: 'morning-task',
      command: 'run morning',
      trigger: 'cron',
      cronExpression: '0 9 * * *',
      executor: 'shell',
    });

    const result = await scheduler.backfillOnStart();
    expect(result.size).toBe(0);

    await scheduler.stop();
  });

  it('skips sessionstart-only tasks', async () => {
    writeTelemetryRow(telemetryPath, 'ss-task', iso('2026-12-20T09:00:00'));

    const nowMs = Date.parse('2026-12-22T09:30:00');
    const scheduler = new CronScheduler({ telemetryPath, now: () => nowMs });

    scheduler.register({
      taskId: 'ss-task',
      command: 'run ss',
      trigger: 'sessionstart',
      executor: 'shell',
    });

    const result = await scheduler.backfillOnStart();
    expect(result.size).toBe(0);

    await scheduler.stop();
  });

  it('handles multiple tasks independently', async () => {
    writeTelemetryRow(telemetryPath, 'task-a', iso('2026-12-20T09:00:00'));
    writeTelemetryRow(telemetryPath, 'task-b', iso('2026-12-21T14:00:00'));

    const nowMs = Date.parse('2026-12-22T15:00:00');
    const scheduler = new CronScheduler({ telemetryPath, now: () => nowMs });

    scheduler.register({ taskId: 'task-a', command: 'a', trigger: 'cron', cronExpression: '0 9 * * *', executor: 'shell' });
    scheduler.register({ taskId: 'task-b', command: 'b', trigger: 'cron', cronExpression: '0 14 * * *', executor: 'shell' });

    const result = await scheduler.backfillOnStart();

    // task-a: Dec 21 09:00 and Dec 22 09:00 missed
    expect(result.get('task-a')).toBe(2);
    // task-b: Dec 22 14:00 missed
    expect(result.get('task-b')).toBe(1);

    await scheduler.stop();
  });
});
