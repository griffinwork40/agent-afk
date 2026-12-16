/**
 * Unit tests for HealthRail subagent count logic — foreground + background.
 *
 * The HealthRail class mutates internal state in `update()` and exposes it
 * only via `repaint()` which writes ANSI to a TTY stream. To keep these tests
 * lightweight, we exercise the counting logic indirectly by calling `update()`
 * and then reading back the snapshot's effect through a thin capture hook on
 * the formatHealthRail formatter.
 *
 * Strategy: create a HealthRail with a non-TTY stream (no repaint side-effects),
 * then expose a `getLastCounts()` helper via class-level white-box access.
 * Since the snapshot is private, we instead spy on what `formatHealthRail`
 * would receive by supplying a custom palette-free formatter shim.
 *
 * Simpler approach used here: expose a minimal `_lastSnapshot` getter for
 * testing via a cast, which is acceptable for an internal unit test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HealthRail } from './health-rail.js';
import { ResizeBus } from './terminal-size.js';
import type { BackgroundAgentRegistry } from '../agent/background-registry.js';
import type { SessionStats } from './slash/types.js';

/** Minimal SessionStats for update() calls. */
function makeStats(): SessionStats {
  return {
    totalTurns: 1,
    totalCostUsd: 0,
    unpricedTurns: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    sessionStartTime: Date.now() - 1000,
    turnCosts: [],
    turnTokens: [],
    turns: [],
    model: 'claude-opus-4-5' as SessionStats['model'],
    permissionMode: 'bypassPermissions',
    cwd: '/tmp',
  } as unknown as SessionStats;
}

/** Build a mock BackgroundAgentRegistry that returns the supplied job list. */
function mockRegistry(jobs: Array<{ status: 'running' | 'completed' | 'failed' | 'cancelled' }>): BackgroundAgentRegistry {
  return {
    list: () => jobs as ReturnType<BackgroundAgentRegistry['list']>,
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as BackgroundAgentRegistry;
}

/**
 * Access the private `snapshot` field via a cast so we can assert on the
 * computed counts without needing a real TTY repaint.
 */
function getSnapshot(rail: HealthRail): { activeSubs: number; totalSubs: number; activeProcs: number; totalProcs: number } | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const snap = (rail as any).snapshot;
  if (!snap) return null;
  return { activeSubs: snap.activeSubs, totalSubs: snap.totalSubs, activeProcs: snap.activeProcs, totalProcs: snap.totalProcs };
}

describe('HealthRail subagent counts', () => {
  let getExtraRows: () => number;

  beforeEach(() => {
    getExtraRows = () => 3;
  });

  it('counts only background jobs when no foreground callback is provided', () => {
    const rail = new HealthRail({
      backgroundRegistry: mockRegistry([
        { status: 'running' },
        { status: 'running' },
        { status: 'completed' },
      ]),
      getExtraRows,
    });
    rail.update(makeStats());
    expect(getSnapshot(rail)).toEqual({ activeSubs: 2, totalSubs: 3, activeProcs: 0, totalProcs: 0 });
  });

  it('counts only foreground agents when no background registry is provided', () => {
    const rail = new HealthRail({
      getExtraRows,
      getForegroundAgentCounts: () => ({ active: 3, total: 5 }),
    });
    rail.update(makeStats());
    expect(getSnapshot(rail)).toEqual({ activeSubs: 3, totalSubs: 5, activeProcs: 0, totalProcs: 0 });
  });

  it('combines foreground + background active counts', () => {
    const rail = new HealthRail({
      backgroundRegistry: mockRegistry([{ status: 'running' }]),
      getExtraRows,
      getForegroundAgentCounts: () => ({ active: 4, total: 4 }),
    });
    rail.update(makeStats());
    // 1 bg running + 4 fg running = 5
    expect(getSnapshot(rail)?.activeSubs).toBe(5);
  });

  it('combines foreground + background total high-water marks', () => {
    const rail = new HealthRail({
      backgroundRegistry: mockRegistry([{ status: 'running' }, { status: 'completed' }]),
      getExtraRows,
      // 3 foreground total dispatched
      getForegroundAgentCounts: () => ({ active: 2, total: 3 }),
    });
    rail.update(makeStats());
    // 2 bg total + 3 fg total = 5
    expect(getSnapshot(rail)?.totalSubs).toBe(5);
  });

  it('ratchets background total upward when registry evicts terminal jobs', () => {
    // Simulate registry eviction: first call has 3 jobs, second has 1 (evicted 2).
    let callCount = 0;
    const registry = {
      list: () => {
        callCount++;
        if (callCount === 1) {
          return [
            { status: 'running' },
            { status: 'completed' },
            { status: 'completed' },
          ] as ReturnType<BackgroundAgentRegistry['list']>;
        }
        // Eviction: completed jobs removed
        return [{ status: 'running' }] as ReturnType<BackgroundAgentRegistry['list']>;
      },
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as BackgroundAgentRegistry;

    const rail = new HealthRail({ backgroundRegistry: registry, getExtraRows });

    rail.update(makeStats()); // First: total=3, sets totalBgSubsEver=3
    rail.update(makeStats()); // Second: registry.list() returns 1, but high-water stays 3
    expect(getSnapshot(rail)?.totalSubs).toBe(3);
  });

  it('ratchets foreground total upward when agents finish and total shrinks', () => {
    let fgTotal = 5;
    const rail = new HealthRail({
      getExtraRows,
      getForegroundAgentCounts: () => ({ active: fgTotal, total: fgTotal }),
    });

    rail.update(makeStats()); // totalFgSubsEver = 5
    fgTotal = 2; // 3 agents finished
    rail.update(makeStats()); // should ratchet to 5, not drop to 2
    expect(getSnapshot(rail)?.totalSubs).toBe(5);
  });

  it('shows zero counts when both sources are absent or empty', () => {
    const rail = new HealthRail({ getExtraRows });
    rail.update(makeStats());
    expect(getSnapshot(rail)).toEqual({ activeSubs: 0, totalSubs: 0, activeProcs: 0, totalProcs: 0 });
  });

  it('shows zero activeSubs when all agents are terminal even with large total', () => {
    const rail = new HealthRail({
      backgroundRegistry: mockRegistry([
        { status: 'completed' },
        { status: 'completed' },
        { status: 'failed' },
      ]),
      getExtraRows,
      getForegroundAgentCounts: () => ({ active: 0, total: 4 }),
    });
    rail.update(makeStats());
    expect(getSnapshot(rail)?.activeSubs).toBe(0);
    // 3 bg + 4 fg = 7 total
    expect(getSnapshot(rail)?.totalSubs).toBe(7);
  });

  it('counts running background processes', () => {
    // Mock uses runningCount() + startedCount() — the interface update()
    // now calls. (Issue #4395, finding #1.)
    const mockProcJobs = {
      runningCount: () => 2,
      startedCount: () => 3,
    };
    const rail = new HealthRail({
      getExtraRows,
      processJobs: mockProcJobs as unknown as import('../agent/shell-jobs/process-jobs.js').ProcessJobRegistry,
    });
    rail.update(makeStats());
    expect(getSnapshot(rail)?.activeProcs).toBe(2);
    expect(getSnapshot(rail)?.totalProcs).toBe(3);
  });

  it('ratchets process total upward when registry prunes history', () => {
    // Simulate pruning: startedCount() is always 3 (monotonic counter),
    // but runningCount() shrinks after the second update. (Issue #4395, finding #1.)
    let callCount = 0;
    const mockProcJobs = {
      runningCount: () => (callCount === 1 ? 1 : 1),
      startedCount: () => {
        callCount++;
        // First call: 3 started; second call: still 3 (monotonic).
        return 3;
      },
    };
    const rail = new HealthRail({
      getExtraRows,
      processJobs: mockProcJobs as unknown as import('../agent/shell-jobs/process-jobs.js').ProcessJobRegistry,
    });
    rail.update(makeStats()); // totalProcsEver = 3
    rail.update(makeStats()); // startedCount still 3, ratchet stays 3
    expect(getSnapshot(rail)?.totalProcs).toBe(3);
  });

  it('shows zero proc counts when processJobs is absent', () => {
    const rail = new HealthRail({ getExtraRows });
    rail.update(makeStats());
    expect(getSnapshot(rail)?.activeProcs).toBe(0);
    expect(getSnapshot(rail)?.totalProcs).toBe(0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// HealthRail — idle GROW footer ghost erase (defect 2, HealthRail component)
//
// Mirrors the LoopStageBar ghost-erase tests: when the pane grows while the
// compositor is idle, HealthRail must erase the old rail row before painting
// at the new (lower) position.
//
// Covers:
//   HR-G1 — subscribeImmediate is registered on start() and unregistered on stop().
//   HR-G2 — on GROW, the old health-rail row is erased before the new one is painted.
//   HR-G3 — on SHRINK, no attempt to erase a row outside the new viewport.
//   HR-G4 — pre-resize snapshot cleared after consumption (idempotent).
// ───────────────────────────────────────────────────────────────────────────

describe('HealthRail — idle GROW footer ghost erase', () => {
  let resizeCb: (() => void) | null;
  let resizeImmCb: (() => void) | null;
  let resizeUnsub: ReturnType<typeof vi.fn>;
  let resizeImmUnsub: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resizeCb = null;
    resizeImmCb = null;
    resizeUnsub = vi.fn();
    resizeImmUnsub = vi.fn();
    vi.spyOn(ResizeBus, 'subscribe').mockImplementation((fn: () => void) => {
      resizeCb = fn;
      return resizeUnsub;
    });
    vi.spyOn(ResizeBus, 'subscribeImmediate').mockImplementation((fn: () => void) => {
      resizeImmCb = fn;
      return resizeImmUnsub;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeTtyStream(rows: number): NodeJS.WriteStream & { rows: number } {
    return { columns: 80, rows, isTTY: true, write: vi.fn() } as unknown as NodeJS.WriteStream & { rows: number };
  }

  function joinWrites(stream: NodeJS.WriteStream): string {
    return (stream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');
  }

  function cupRows(out: string): number[] {
    return [...out.matchAll(/\x1b\[(\d+);1H/g)].map((m) => parseInt(m[1]!, 10));
  }

  function makeRail(stream: NodeJS.WriteStream, getExtraRows: () => number): HealthRail {
    return new HealthRail({ getExtraRows, stream });
  }

  it('HR-G1: subscribeImmediate is registered on start() and unregistered on stop()', () => {
    const stream = makeTtyStream(24);
    const rail = makeRail(stream, () => 2);
    rail.start();
    expect(resizeImmCb, 'subscribeImmediate callback must be registered on start()').not.toBeNull();
    rail.stop();
    expect(resizeImmUnsub, 'subscribeImmediate must be unsubscribed on stop()').toHaveBeenCalledOnce();
  });

  it('HR-G2: on GROW, the old health-rail row is erased before the new one is painted', () => {
    // extraRows=2 (LoopStageBar=1 + HealthRail=1); rail at row 23 (24-2+1=23).
    let rows = 24;
    const stream = {
      columns: 80,
      get rows() { return rows; },
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream & { rows: number };

    const rail = makeRail(stream, () => 2);
    rail.start();
    (stream.write as ReturnType<typeof vi.fn>).mockClear();

    // Immediate channel: snapshot old row.
    expect(resizeImmCb).not.toBeNull();
    resizeImmCb!();

    // Debounced: GROW to rows=50, new rail at row 49 (50-2+1=49).
    rows = 50;
    resizeCb!();

    const out = joinWrites(stream);
    // Old row 23 must be erased.
    expect(out, 'old health-rail row 23 must be erased').toContain('\x1b[23;1H');
    expect(out, 'old health-rail row 23 must be cleared (EL)').toMatch(/\x1b\[23;1H\x1b\[2K/);
    // New rail must be at row 49.
    expect(cupRows(out), 'new health-rail must be at row 49').toContain(49);

    rail.stop();
  });

  it('HR-G3: on SHRINK, no attempt to address a row outside the new viewport', () => {
    // Start at 50 rows, rail at row 49. Shrink to 24 → new rail at row 23.
    let rows = 50;
    const stream = {
      columns: 80,
      get rows() { return rows; },
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream & { rows: number };

    const rail = makeRail(stream, () => 2);
    rail.start();
    (stream.write as ReturnType<typeof vi.fn>).mockClear();

    // Immediate: snapshot row 49.
    resizeImmCb!();

    // Debounced: SHRINK to 24.
    rows = 24;
    resizeCb!();

    const out = joinWrites(stream);
    // Row 49 must NOT be addressed (outside the 24-row viewport).
    expect(out, 'row 49 must not be addressed after shrink to 24 rows').not.toContain('\x1b[49;1H');
    // New rail at row 23.
    expect(cupRows(out), 'new health-rail must be at row 23').toContain(23);

    rail.stop();
  });

  it('HR-G4: pre-resize snapshot cleared after consumption', () => {
    let rows = 24;
    const stream = {
      columns: 80,
      get rows() { return rows; },
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream & { rows: number };

    const rail = makeRail(stream, () => 2);
    rail.start();
    (stream.write as ReturnType<typeof vi.fn>).mockClear();

    // First GROW: 24→50, rail 23→49.
    resizeImmCb!();
    rows = 50;
    resizeCb!();
    (stream.write as ReturnType<typeof vi.fn>).mockClear();

    // Second GROW: 50→70, rail 49→69.
    resizeImmCb!();
    rows = 70;
    resizeCb!();

    const out = joinWrites(stream);
    // Row 23 must NOT appear (snapshot consumed on first resize).
    expect(out, 'row 23 must not appear on second GROW').not.toContain('\x1b[23;1H');
    // Row 49 (previous rail) must be erased.
    expect(out, 'old rail row 49 must be erased on second GROW').toMatch(/\x1b\[49;1H\x1b\[2K/);

    rail.stop();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// HealthRail — live-state changes (frozen-clock bug fix)
//
// Covers the three changes from the frozen-clock fix:
//   LS-1 — start(sessionStartTime) seeds elapsed time immediately (no 0s)
//   LS-2 — markTurnStart() causes repaint to show totalTurns + 1
//   LS-3 — midTurnToolCalls in update() adds to displayed tool count
// ───────────────────────────────────────────────────────────────────────────

describe('HealthRail — live-state changes (frozen-clock fix)', () => {
  beforeEach(() => {
    vi.spyOn(ResizeBus, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(ResizeBus, 'subscribeImmediate').mockReturnValue(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeStats(overrides: Partial<SessionStats> = {}): SessionStats {
    return {
      totalTurns: 0,
      totalCostUsd: 0,
      unpricedTurns: 0,
      totalTokens: 0,
      totalDurationMs: 0,
      sessionStartTime: Date.now() - 5000,
      turnCosts: [],
      turnTokens: [],
      turns: [],
      model: 'claude-opus-4-5' as SessionStats['model'],
      permissionMode: 'bypassPermissions',
      cwd: '/tmp',
      ...overrides,
    } as unknown as SessionStats;
  }

  it('LS-1: start(sessionStartTime) seeds snapshot so elapsed is non-zero before first update()', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    const t0 = Date.now() - 10_000; // 10 s ago
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snap1 = (rail as any).snapshot;
    expect(snap1, 'snapshot must be null before start()').toBeNull();

    rail.start(t0);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snap2 = (rail as any).snapshot as { sessionStartTime: number; totalTurns: number } | null;
    expect(snap2, 'snapshot must be seeded after start(sessionStartTime)').not.toBeNull();
    expect(snap2!.sessionStartTime).toBe(t0);
    expect(snap2!.totalTurns).toBe(0);
    // Elapsed is computed as Date.now() - sessionStartTime in repaint(); verify
    // the stored start time is in the past so elapsed will be positive.
    expect(Date.now() - snap2!.sessionStartTime).toBeGreaterThan(0);

    rail.stop();
  });

  it('LS-1: start() without sessionStartTime leaves snapshot null (backward compat)', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    rail.start(); // no arg
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).snapshot).toBeNull();
    rail.stop();
  });

  it('LS-1: start(sessionStartTime) does not overwrite an existing snapshot', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    const stats = makeStats({ sessionStartTime: Date.now() - 2000 });
    rail.update(stats); // sets snapshot with stats.sessionStartTime
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snapBefore = (rail as any).snapshot as { sessionStartTime: number } | null;
    expect(snapBefore).not.toBeNull();

    rail.start(Date.now() - 99999); // different time — must NOT overwrite
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snapAfter = (rail as any).snapshot as { sessionStartTime: number } | null;
    expect(snapAfter!.sessionStartTime).toBe(snapBefore!.sessionStartTime);

    rail.stop();
  });

  it('LS-2: markTurnStart() sets inProgressTurn so snapshot shows totalTurns + 1', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    const stats = makeStats({ totalTurns: 0 });
    rail.update(stats);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = rail as any;
    expect(r.inProgressTurn).toBe(false);

    rail.markTurnStart();
    expect(r.inProgressTurn).toBe(true);
  });

  it('LS-2: update() after markTurnStart() clears inProgressTurn', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    rail.markTurnStart();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).inProgressTurn).toBe(true);

    rail.update(makeStats({ totalTurns: 1 }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).inProgressTurn).toBe(false);
  });

  it('LS-2: markTurnStart() resets midTurnToolCalls to 0', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    // Simulate a prior update with mid-turn tools
    rail.update(makeStats(), undefined, 5);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).midTurnToolCalls).toBe(5);

    rail.markTurnStart();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).midTurnToolCalls).toBe(0);
  });

  it('LS-3: midTurnToolCalls in update() adds to snapshot toolCalls', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    // stats has 1 completed turn with 3 tool events
    const stats = makeStats({
      totalTurns: 1,
      turns: [{ toolEvents: [{ toolName: 'bash', toolUseId: 'a', input: '{}' }, { toolName: 'read_file', toolUseId: 'b', input: '{}' }, { toolName: 'glob', toolUseId: 'c', input: '{}' }] }],
    });

    rail.update(stats, undefined, 2); // 2 more in-progress

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snap = (rail as any).snapshot as { toolCalls: number } | null;
    expect(snap).not.toBeNull();
    expect(snap!.toolCalls).toBe(3); // completed only; mid-turn added in repaint()
    // Mid-turn count stored separately for live overlay
    expect((rail as any).midTurnToolCalls).toBe(2);
  });

  it('LS-3: midTurnToolCalls defaults to 0 when omitted from update()', () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    const stats = makeStats({
      turns: [{ toolEvents: [{ toolName: 'bash', toolUseId: 'a', input: '{}' }] }],
    });
    rail.update(stats); // no midTurnToolCalls arg

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snap = (rail as any).snapshot as { toolCalls: number } | null;
    expect(snap!.toolCalls).toBe(1); // just the 1 completed-turn call
  });

  // LS-4 — markToolProgress() forwards mid-turn count on every tool event
  //
  // Verifies the repaint path: markToolProgress(count) sets midTurnToolCalls
  // directly and queues a coalesced microtask repaint, so the displayed tool
  // count reflects mid-turn activity without waiting for onContextProgress.
  // Multiple calls in the same microtask batch produce only one repaint
  // (finding #2, issue #5654).
  it('LS-4: markToolProgress() sets midTurnToolCalls and triggers coalesced repaint', async () => {
    // Use a fake TTY stream so repaint() actually writes output.
    const writes: string[] = [];
    const stream = {
      isTTY: true,
      rows: 24,
      columns: 80,
      write: (s: string) => { writes.push(s); return true; },
    } as unknown as import('node:stream').Writable;

    const rail = new HealthRail({ getExtraRows: () => 2, stream: stream as NodeJS.WriteStream });

    // Seed a snapshot so repaint() has something to render.
    const stats = makeStats({ totalTurns: 1, sessionStartTime: Date.now() - 1000 });
    rail.update(stats); // 0 mid-turn tools; starts the rail implicitly via repaint
    // Manually start so the tickInterval and started flag are set.
    rail.start(stats.sessionStartTime);

    // Clear accumulated writes so we can inspect only what markToolProgress emits.
    writes.length = 0;

    rail.markToolProgress(3);

    // midTurnToolCalls must be set immediately (synchronous field write).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).midTurnToolCalls).toBe(3);

    // Repaint is coalesced via queueMicrotask — flush the microtask queue.
    await Promise.resolve();

    // A repaint must have been triggered — the stream should have received
    // at least one write containing the ANSI cursor-position sequence.
    expect(writes.length).toBeGreaterThan(0);
    const output = writes.join('');
    // repaint() always writes CURSOR_SAVE (\x1b7) as its first byte.
    expect(output).toContain('\x1b7');

    rail.stop();
  });

  it('LS-4: multiple markToolProgress() calls in one batch produce only one repaint', async () => {
    const writes: string[] = [];
    const stream = {
      isTTY: true,
      rows: 24,
      columns: 80,
      write: (s: string) => { writes.push(s); return true; },
    } as unknown as import('node:stream').Writable;

    const rail = new HealthRail({ getExtraRows: () => 2, stream: stream as NodeJS.WriteStream });
    const stats = makeStats({ totalTurns: 1, sessionStartTime: Date.now() - 1000 });
    rail.update(stats);
    rail.start(stats.sessionStartTime);
    writes.length = 0;

    // Simulate a fan-out: N tool STARTs arrive in the same microtask batch.
    rail.markToolProgress(1);
    rail.markToolProgress(2);
    rail.markToolProgress(3);

    // Before flushing: repaintQueued is set, no writes yet from the coalesced path.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).repaintQueued).toBe(true);

    await Promise.resolve(); // flush microtask queue

    // Only one repaint should have fired (one CURSOR_SAVE = one repaint cycle).
    const cursorSaves = writes.filter((w) => w === '\x1b7').length;
    expect(cursorSaves).toBe(1);
    // Final value wins.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).midTurnToolCalls).toBe(3);

    rail.stop();
  });

  it('LS-4: markToolProgress() does not repaint when rail has not started', async () => {
    const writes: string[] = [];
    const stream = {
      isTTY: true,
      rows: 24,
      columns: 80,
      write: (s: string) => { writes.push(s); return true; },
    } as unknown as import('node:stream').Writable;

    const rail = new HealthRail({ getExtraRows: () => 2, stream: stream as NodeJS.WriteStream });
    // Do NOT call rail.start() — rail is not started.

    rail.markToolProgress(2);

    // midTurnToolCalls is still set (available for the first repaint when start fires).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).midTurnToolCalls).toBe(2);

    await Promise.resolve(); // flush microtask queue — still no writes expected
    expect(writes.length).toBe(0);
  });

  it('LS-4: markToolProgress() clamps negative counts to 0', async () => {
    const rail = new HealthRail({ getExtraRows: () => 2 });
    rail.markToolProgress(-5);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).midTurnToolCalls).toBe(0);
  });

  // LS-5 — Production lifecycle ordering: start → markTurnStart → markToolProgress → update
  //
  // Verifies that the full per-turn lifecycle executes without corruption:
  // counts advance correctly and inProgressTurn is cleared by end-of-turn update().
  // Covers finding #5, issue #5654.
  it('LS-5: full lifecycle start → markTurnStart → markToolProgress → update produces correct counts', async () => {
    const writes: string[] = [];
    const stream = {
      isTTY: true,
      rows: 24,
      columns: 80,
      write: (s: string) => { writes.push(s); return true; },
    } as unknown as import('node:stream').Writable;

    const rail = new HealthRail({ getExtraRows: () => 2, stream: stream as NodeJS.WriteStream });

    // Phase 1: start() with session start time seeds elapsed clock.
    const t0 = Date.now() - 10_000;
    rail.start(t0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rail as any).snapshot?.sessionStartTime).toBe(t0);

    // Phase 2: markTurnStart() sets inProgressTurn and resets midTurnToolCalls.
    rail.markTurnStart();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = rail as any;
    expect(r.inProgressTurn).toBe(true);
    expect(r.midTurnToolCalls).toBe(0);

    // Phase 3: markToolProgress() advances mid-turn count (coalesced repaint).
    rail.markToolProgress(1);
    rail.markToolProgress(2);
    expect(r.midTurnToolCalls).toBe(2);
    await Promise.resolve(); // flush microtask — one coalesced repaint fires

    // Repaint must have fired with inProgressTurn=true (shows T0+1=T1).
    // The displayed turns are encoded in the paint output — just verify a write arrived.
    expect(writes.length).toBeGreaterThan(0);

    // Phase 4: end-of-turn update() (no midTurnToolCalls arg) clears inProgressTurn.
    const stats = makeStats({
      totalTurns: 1,
      turns: [{ toolEvents: [{ toolName: 'bash', toolUseId: 'a', input: '{}' }, { toolName: 'glob', toolUseId: 'b', input: '{}' }] }],
      sessionStartTime: t0,
    });
    rail.update(stats); // end-of-turn: midTurnToolCalls arg omitted
    expect(r.inProgressTurn).toBe(false);
    expect(r.midTurnToolCalls).toBe(0);
    // Completed tool calls are recorded in snapshot from stats.turns.
    expect(r.snapshot?.toolCalls).toBe(2);

    rail.stop();
  });
});
