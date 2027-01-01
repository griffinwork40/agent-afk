import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { BackgroundStatusBar } from './background-status-bar.js';
import type {
  BackgroundAgentRegistry,
  BackgroundJob,
  BackgroundRegistryEvents,
} from '../agent/background-registry.js';
import type {
  ProcessJobRegistry,
  ProcessJobSnapshot,
  ProcessJobRegistryEvents,
} from '../agent/shell-jobs/process-jobs.js';
import { __flushResizeBusForTests } from './terminal-size.js';
import { CURSOR_SAVE, CURSOR_RESTORE } from './cup-frame-renderer.escapes.js';

// ---------------------------------------------------------------------------
// Minimal fake BackgroundAgentRegistry for testing — extends the same
// EventEmitter base the real class uses so event wiring works identically.
// list() returns the internal jobs array so repaint() can read running jobs.
// ---------------------------------------------------------------------------
class FakeRegistry
  extends EventEmitter<BackgroundRegistryEvents>
  implements Pick<BackgroundAgentRegistry, 'list'>
{
  private jobs: BackgroundJob[] = [];

  list(): readonly BackgroundJob[] {
    return this.jobs;
  }

  fireStarted(job: BackgroundJob): void {
    this.jobs.push(job);
    this.emit('started', job);
  }

  fireSettled(job: BackgroundJob): void {
    // Update the stored job to terminal status so list() reflects it.
    const idx = this.jobs.findIndex((j) => j.jobId === job.jobId);
    if (idx >= 0) this.jobs[idx] = job;
    this.emit('settled', job);
  }
}

function makeJob(id: string, status: BackgroundJob['status'] = 'running'): BackgroundJob {
  return {
    jobId: id,
    subagentId: `subagent-${id}`,
    label: `agent-${id}`,
    model: 'claude-3-5-haiku-20241022',
    provenance: 'model',
    status,
    startedAt: Date.now(),
    result: undefined,
    endedAt: undefined,
  };
}

function makeMockStream(): NodeJS.WriteStream {
  return {
    columns: 80,
    rows: 24,
    isTTY: true,
    write: vi.fn(),
  } as unknown as NodeJS.WriteStream;
}

describe('BackgroundStatusBar', () => {
  beforeEach(() => {
    // Nothing to set up globally — manager removed.
  });

  // -------------------------------------------------------------------------
  // 1. Count reflects subagent jobs only (registry-only)
  // -------------------------------------------------------------------------
  it('count reflects subagent jobs when registry is wired', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    const job = makeJob('j1');
    registry.fireStarted(job);

    expect(rowHandler).toHaveBeenCalledWith(1);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 2. Count reflects multiple subagent jobs running
  // -------------------------------------------------------------------------
  it('count reflects 3 subagent jobs running', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    const j1 = makeJob('j1');
    const j2 = makeJob('j2');
    const j3 = makeJob('j3');
    registry.fireStarted(j1);
    registry.fireStarted(j2);
    registry.fireStarted(j3);

    expect(rowHandler).toHaveBeenLastCalledWith(3);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 3. Decrement on subagent `settled` event
  // -------------------------------------------------------------------------
  it('decrements count on subagent settled event', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    const j1 = makeJob('j1');
    const j2 = makeJob('j2');
    const j3 = makeJob('j3');
    registry.fireStarted(j1);
    registry.fireStarted(j2);
    registry.fireStarted(j3);

    // 3 subagents
    expect(rowHandler).toHaveBeenLastCalledWith(3);

    // One subagent settles
    const settledJob = { ...j1, status: 'completed' as const };
    registry.fireSettled(settledJob);

    // 2 subagents remaining
    expect(rowHandler).toHaveBeenLastCalledWith(2);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 4. stop() unsubscribes — emitting started after stop() does NOT change count
  // -------------------------------------------------------------------------
  it('stop() unsubscribes registry — started after stop does not change count', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    const j1 = makeJob('j1');
    registry.fireStarted(j1);
    expect(rowHandler).toHaveBeenCalledWith(1);

    bar.stop();
    rowHandler.mockClear();

    // Fire after stop — should be ignored
    const j2 = makeJob('j2');
    registry.fireStarted(j2);
    expect(rowHandler).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 5. stops cleanly (no registry)
  // -------------------------------------------------------------------------
  it('stops cleanly (no registry)', () => {
    const bar = new BackgroundStatusBar();
    bar.start();
    bar.stop();
    // Should not throw on double stop
    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 6. 200ms throttle fires at most once per 200ms window
  // -------------------------------------------------------------------------
  it('throttle: scheduleRepaint skips if within throttle window', () => {
    vi.useFakeTimers();
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 200,
    });
    bar.start();

    // Fire two started events back-to-back within the same ms
    const j1 = makeJob('j1');
    const j2 = makeJob('j2');
    registry.fireStarted(j1);
    // stream.write is called for the first repaint (rowCount changed from 0→1)
    const writeCalls = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls.length;

    registry.fireStarted(j2);
    // Second repaint throttled — no additional writes within the same ms window
    const writeCallsAfter = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(writeCallsAfter).toBe(writeCalls);

    bar.stop();
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // 7. A registered subagent job shows up as its own row (per-row rendering)
  // -------------------------------------------------------------------------
  it('a registered subagent job renders as its own row', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    bar.start();

    const job = makeJob('j1');
    registry.fireStarted(job);

    // The job label should appear in the written output
    const writes = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');
    expect(writes).toContain('agent-j1');

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 8. A settled subagent job no longer renders (row count drops)
  // -------------------------------------------------------------------------
  it('a settled subagent job no longer renders', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    const job = makeJob('j1');
    registry.fireStarted(job);
    expect(rowHandler).toHaveBeenLastCalledWith(1);

    const settled = { ...job, status: 'completed' as const };
    registry.fireSettled(settled);
    expect(rowHandler).toHaveBeenLastCalledWith(0);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 9. formatJobLine shows elapsed time — metadata only, never result text
  // -------------------------------------------------------------------------
  it('formatJobLine shows label and elapsed time, no result text', () => {
    const bar = new BackgroundStatusBar(undefined, {
      stream: { columns: 80, rows: 24, isTTY: true } as NodeJS.WriteStream,
    });
    const job: BackgroundJob = {
      jobId: 'bg-test-1',
      subagentId: 'sub-x',
      label: 'analyze logs',
      model: 'claude-sonnet',
      provenance: 'model',
      status: 'running',
      startedAt: Date.now() - 3000,
      result: undefined,
      endedAt: undefined,
    };

    const line = bar.formatJobLine(job);
    // Label present
    expect(line).toContain('analyze logs');
    // Duration present (3 seconds elapsed)
    expect(line).toMatch(/\ds/);
    // Result text must never appear — job has no result, but guard the invariant
    expect(line).not.toContain('SECRET');
  });

  // -------------------------------------------------------------------------
  // 10. Negative-row guard: job count ≥ terminal rows must not produce row ≤ 0
  //     Regression for: startRow = totalRows - newRowCount going ≤ 0.
  // -------------------------------------------------------------------------
  it('negative-row guard: row addresses stay ≥ 1 when job count ≥ terminal rows', () => {
    // Small terminal: only 3 rows total.
    const mockStream: NodeJS.WriteStream = {
      columns: 80,
      rows: 3,
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    bar.start();

    // Register 5 subagent jobs — far more than the 3-row terminal can fit.
    for (let i = 1; i <= 5; i++) {
      registry.fireStarted(makeJob(`overflow-${i}`));
    }

    // Collect all ANSI cursor-positioning sequences written.
    const writes = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');

    // Extract all \x1b[ROW;1H sequences and assert every row number ≥ 1.
    const rowMatches = [...writes.matchAll(/\x1b\[(\d+);1H/g)];
    expect(rowMatches.length).toBeGreaterThan(0); // at least something was written

    for (const m of rowMatches) {
      const row = parseInt(m[1]!, 10);
      expect(row).toBeGreaterThanOrEqual(1);
    }

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 11. H-C1 regression: rowHandler reflects the CLAMPED visible row count,
  //     not the raw item count. Without clamping at the source, setExtraRows
  //     over-reserves rows that can't be painted, and the equality guard in
  //     repaint() fails to trip on SIGWINCH-driven geometry changes (item
  //     count unchanged but clamp changes) — leaving stale rows behind.
  // -------------------------------------------------------------------------
  it('row count change handler receives clamped visible count, not raw item count', () => {
    // Small terminal: only 3 rows total. With 1 status row reserved, only 2
    // rows are paintable.
    const mockStream: NodeJS.WriteStream = {
      columns: 80,
      rows: 3,
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    // Fire 5 jobs into a 3-row terminal — only 2 can be painted.
    for (let i = 1; i <= 5; i++) {
      registry.fireStarted(makeJob(`overflow-${i}`));
    }

    // rowHandler must reflect what's actually painted (2), not raw items.length (5).
    expect(rowHandler).toHaveBeenLastCalledWith(2);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 12. H-C1 regression: equality guard correctly trips when terminal resize
  //     changes the clamp without changing items.length. Pre-fix, rowCount
  //     stored the raw item count, so resize-induced clamp changes were
  //     skipped, leaving rowHandler stale and the previous paint orphaned.
  // -------------------------------------------------------------------------
  it('equality guard trips when SIGWINCH changes the clamp (item count unchanged)', () => {
    // Start with a generous terminal — all 5 items paintable.
    const mockStream: NodeJS.WriteStream = {
      columns: 80,
      rows: 30,
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    for (let i = 1; i <= 5; i++) {
      registry.fireStarted(makeJob(`job-${i}`));
    }
    // All 5 items fit in 30 rows.
    expect(rowHandler).toHaveBeenLastCalledWith(5);

    // Simulate SIGWINCH: shrink terminal to 3 rows. The bar's resize subscriber
    // calls repaint() directly; trigger an equivalent repaint by mutating
    // stream.rows + firing a registry event (item count unchanged at 5).
    Object.defineProperty(mockStream, 'rows', { value: 3, configurable: true });
    rowHandler.mockClear();
    // Fire a settled event for a job NOT in the list — registry list() returns
    // the same 5 running jobs, so this triggers a repaint without changing
    // item count. With the bug, rowCount stays 5 and rowHandler is never called.
    // With the fix, newRowCount clamps to 2, the equality guard trips, and
    // rowHandler fires with 2.
    registry.fireSettled(makeJob('phantom', 'completed'));

    expect(rowHandler).toHaveBeenCalledWith(2);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // getAdjacentRows: bg bar paints above the verdict-rail row
  // -------------------------------------------------------------------------

  it('getAdjacentRows=1: bg bar rows are offset above the adjacent row', () => {
    // totalRows=10, adjacentRows=1 → status line at row 10, adjacent at row 9,
    // bg bar item (1 item) at row 8.
    const mockStream: NodeJS.WriteStream = {
      columns: 80,
      rows: 10,
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    const adjacentRows = vi.fn(() => 1);
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
      getAdjacentRows: adjacentRows,
    });
    bar.start();

    registry.fireStarted(makeJob('task-a'));

    const writes = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');

    // Row 8 = totalRows(10) - newRowCount(1) - adjacentRows(1) = 8
    expect(writes).toContain('\x1b[8;1H');
    // Must NOT paint into adjacent row 9 (the verdict rail slot)
    expect(writes).not.toContain('\x1b[9;1H');

    bar.stop();
  });

  it('getAdjacentRows=1: row count change handler receives count clamped against totalRows-1-adjacentRows', () => {
    // totalRows=3, adjacentRows=1 → only 1 paintable bg-bar row (3-1-1=1)
    const mockStream: NodeJS.WriteStream = {
      columns: 80,
      rows: 3,
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
      getAdjacentRows: () => 1,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    // Register 5 items: clamped to 1 (totalRows-1-adjacentRows = 3-1-1 = 1)
    for (let i = 1; i <= 5; i++) {
      registry.fireStarted(makeJob(`j${i}`));
    }

    expect(rowHandler).toHaveBeenLastCalledWith(1);
    bar.stop();
  });

  it('getAdjacentRows=0 (default): behaviour unchanged from pre-adjacent baseline', () => {
    const mockStream = makeMockStream(); // rows=24
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
      getAdjacentRows: () => 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    registry.fireStarted(makeJob('task-a'));
    registry.fireStarted(makeJob('task-b'));
    expect(rowHandler).toHaveBeenLastCalledWith(2);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // 13. H-C1 bonus: totalRows ≤ 1 yields newRowCount = 0 → early-return
  //     prevents the CURSOR_SAVE / CURSOR_RESTORE escape pair from leaking when no rows
  //     are paintable.
  // -------------------------------------------------------------------------
  it('skips ANSI save/restore escapes when terminal too small to paint any row', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80,
      rows: 1, // totalRows - 1 = 0 → no paintable rows
      isTTY: true,
      write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    bar.start();

    registry.fireStarted(makeJob('j1'));

    const writes = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');

    // No save-cursor escape, no restore-cursor escape, no row-positioning escapes.
    expect(writes).not.toContain(CURSOR_SAVE);
    expect(writes).not.toContain(CURSOR_RESTORE);
    expect(writes).not.toMatch(/\x1b\[\d+;1H/);

    bar.stop();
  });
});

// ---------------------------------------------------------------------------
// Resize-immediate channel tests
// ---------------------------------------------------------------------------

describe('BackgroundStatusBar resize-immediate channel', () => {

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // R1. resetGeometry() is called synchronously on resize — rowCount is 0
  //     BEFORE the debounced channel fires.
  // -------------------------------------------------------------------------
  it('rowCount is 0 immediately after resize, before debounced channel fires', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    // Seed two running jobs so rowCount is set to 2.
    registry.fireStarted(makeJob('j1'));
    registry.fireStarted(makeJob('j2'));
    rowHandler.mockClear();

    // Emit resize — the immediate channel fires resetGeometry() synchronously.
    // The debounced channel (and thus repaint()) has NOT yet fired.
    process.stdout.emit('resize');

    // rowCount must now be 0 (invalidated by resetGeometry on immediate channel).
    // We assert this indirectly: if the spinner were to tick NOW (before the
    // debounce fires), it must see rowCount === 0 and skip repaint().
    // Directly inspect by triggering scheduleRepaint via a registry event.
    // At this point rowCount=0, so repaint() should recompute from scratch.
    // First flush the debounced resize: row count re-seeds.
    (mockStream.write as ReturnType<typeof vi.fn>).mockClear();
    __flushResizeBusForTests();

    // After the debounced channel fires repaint(), rowHandler should be called
    // (newRowCount 2 !== 0 → equality guard trips, rowCountChange fires).
    expect(rowHandler).toHaveBeenCalledWith(2);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // R2. Spinner tick BETWEEN SIGWINCH and debounced repaint sees rowCount === 0
  //     and emits NO write() calls.
  // -------------------------------------------------------------------------
  it('spinner tick after SIGWINCH but before debounced repaint emits no writes', () => {
    // Use a throttleMs that makes the spinner interval deterministic: 100ms.
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 100,
    });
    bar.start();

    // Seed a running job so rowCount > 0.
    registry.fireStarted(makeJob('j1'));

    // Clear writes from initial paint.
    (mockStream.write as ReturnType<typeof vi.fn>).mockClear();

    // Emit resize — immediate channel resets rowCount to 0 synchronously.
    process.stdout.emit('resize');

    // Advance time by 100ms — spinner tick fires (interval = max(100, 50) = 100ms).
    // The debounce timer (150ms) has NOT yet elapsed.
    vi.advanceTimersByTime(100);

    // The spinner tick must NOT have produced any writes: rowCount === 0.
    const writesAfterSpinner = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(writesAfterSpinner).toBe(0);

    // Now advance past the debounce (50ms more → 150ms total).
    vi.advanceTimersByTime(50);

    // After debounced repaint, writes should resume (rowCount re-seeded to 1).
    const writesAfterDebounce = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(writesAfterDebounce).toBeGreaterThan(0);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // R3. stop() unsubscribes the immediate channel — no resetGeometry() after stop.
  // -------------------------------------------------------------------------
  it('stop() unsubscribes immediate channel — resize after stop does not affect rowCount', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    registry.fireStarted(makeJob('j1'));
    bar.stop();
    rowHandler.mockClear();

    // Emit resize after stop — should be a complete no-op.
    process.stdout.emit('resize');
    vi.advanceTimersByTime(150);

    // rowHandler must not be called after stop.
    expect(rowHandler).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // R4. On terminal EXPAND, the rows painted at the OLD start-row address are
  //     erased on the recovery repaint, so they do not strand as a ghost stripe
  //     (PR #174 review finding 2). The old address is snapshotted from the
  //     STORED lastPaintStartRow — not recomputed from the new stream.rows.
  // -------------------------------------------------------------------------
  it('erases pre-resize rows at their old address on terminal expand', () => {
    const mockStream = makeMockStream();
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    bar.start();

    // Paint 1 running job at rows=24 → startRow = max(1, 24 - 1 - 0) = 23.
    registry.fireStarted(makeJob('j1'));
    (mockStream.write as ReturnType<typeof vi.fn>).mockClear();

    // Expand the terminal to 30 rows, then fire SIGWINCH. The immediate channel
    // snapshots the OLD painted address (startRow 23, rowCount 1).
    Object.defineProperty(mockStream, 'rows', { value: 30, configurable: true });
    process.stdout.emit('resize');

    // Debounced repaint: new startRow = max(1, 30 - 1 - 0) = 29. The recovery
    // repaint must erase the stranded old row 23 BEFORE painting the new row 29.
    __flushResizeBusForTests();

    const writes = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');

    // Old row 23 was addressed for erase.
    expect(writes).toContain('\x1b[23;1H');
    // New content painted at row 29.
    expect(writes).toContain('\x1b[29;1H');
    // The old-row erase precedes the new-row paint.
    expect(writes.indexOf('\x1b[23;1H')).toBeLessThan(writes.indexOf('\x1b[29;1H'));

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // R5. On terminal SHRINK, the old rows are now below the viewport; addressing
  //     them would clamp onto the status-line row, so they are skipped. The bar
  //     must NOT emit a cursor-move to the (now off-screen) old start-row.
  // -------------------------------------------------------------------------
  it('does not erase off-screen old rows on terminal shrink', () => {
    const mockStream = makeMockStream();
    Object.defineProperty(mockStream, 'rows', { value: 30, configurable: true });
    const registry = new FakeRegistry();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    bar.start();

    // Paint 1 running job at rows=30 → startRow = max(1, 30 - 1 - 0) = 29.
    registry.fireStarted(makeJob('j1'));
    (mockStream.write as ReturnType<typeof vi.fn>).mockClear();

    // Shrink to 24 rows, then fire SIGWINCH. Old address (29) is now below the
    // 24-row viewport and must be skipped (not clamped onto the status line).
    Object.defineProperty(mockStream, 'rows', { value: 24, configurable: true });
    process.stdout.emit('resize');
    __flushResizeBusForTests();

    const writes = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');

    // The off-screen old row 29 must NOT be addressed.
    expect(writes).not.toContain('\x1b[29;1H');
    // New content paints at the new startRow = max(1, 24 - 1 - 0) = 23.
    expect(writes).toContain('\x1b[23;1H');

    bar.stop();
  });
});

describe('BackgroundStatusBar — AFK_PLAIN_OUTPUT full render opt-out', () => {
  // Regression: --plain must make a TTY session behave like a non-TTY surface,
  // so the reserved-row painter stays fully inert (no ResizeBus subscription,
  // no spinner timer, no CUP writes) even though `stream.isTTY` is still true.
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('start() stays inert on a real-TTY stream when AFK_PLAIN_OUTPUT=1', () => {
    vi.stubEnv('AFK_PLAIN_OUTPUT', '1');
    const registry = new FakeRegistry();
    const mockStream = makeMockStream(); // isTTY: true
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();
    // start() returned before subscribing, so a job event triggers no paint.
    registry.fireStarted(makeJob('j1'));
    const writeFn = mockStream.write as unknown as ReturnType<typeof vi.fn>;
    expect(rowHandler).not.toHaveBeenCalled();
    expect(writeFn).not.toHaveBeenCalled();
    bar.stop();
  });

  it('start() arms normally on a TTY when AFK_PLAIN_OUTPUT is unset (no behavior change)', () => {
    vi.stubEnv('AFK_PLAIN_OUTPUT', undefined as unknown as string);
    const registry = new FakeRegistry();
    const mockStream = makeMockStream();
    const bar = new BackgroundStatusBar(registry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();
    registry.fireStarted(makeJob('j1'));
    const writeFn = mockStream.write as unknown as ReturnType<typeof vi.fn>;
    expect(rowHandler).toHaveBeenCalledWith(1);
    expect(writeFn).toHaveBeenCalled();
    bar.stop();
  });
});

// ---------------------------------------------------------------------------
// Process-job (proc-N) status-bar tests — issue #5818 option 1
// ---------------------------------------------------------------------------

/**
 * Minimal fake ProcessJobRegistry. Extends EventEmitter with the same typed
 * events as the real class so subscription wiring is exercised correctly.
 * list() returns the jobs array so repaint() can read running entries.
 */
class FakeProcessJobRegistry
  extends EventEmitter<ProcessJobRegistryEvents>
  implements Pick<ProcessJobRegistry, 'list'>
{
  private jobs: ProcessJobSnapshot[] = [];

  list(): readonly ProcessJobSnapshot[] {
    return this.jobs;
  }

  addRunning(job: ProcessJobSnapshot): void {
    this.jobs.push(job);
  }

  fireStarted(job: ProcessJobSnapshot): void {
    this.jobs.push(job);
    this.emit('started', job);
  }

  fireSettled(job: ProcessJobSnapshot): void {
    const idx = this.jobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) this.jobs[idx] = job;
    this.emit('settled', job);
  }
}

function makeProcessJob(
  id: string,
  status: ProcessJobSnapshot['status'] = 'running',
  overrides: Partial<ProcessJobSnapshot> = {},
): ProcessJobSnapshot {
  return {
    id,
    command: `echo ${id}`,
    pid: undefined,
    startedAt: Date.now() - 5000,
    status,
    logPath: `/tmp/${id}.log`,
    maxRuntimeMs: 7200000,
    bytes: 1024,
    ...overrides,
  };
}

describe('BackgroundStatusBar — process jobs (issue #5818 option 1)', () => {
  // -------------------------------------------------------------------------
  // P1. A running proc-N job appears as its own row in the bar.
  // -------------------------------------------------------------------------
  it('shows a running process job as a row', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;
    const processJobs = new FakeProcessJobRegistry();
    const bar = new BackgroundStatusBar(undefined, {
      stream: mockStream,
      throttleMs: 0,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    // Add a running job and trigger a repaint via settled (removes job from list
    // but spinner already fires repaint; we seed first then force via settled
    // of a phantom to trigger the repaint path with the job still running).
    const job = makeProcessJob('proc-1');
    processJobs.addRunning(job);

    // Directly call redraw() to trigger a repaint with the job in the list.
    bar.redraw();

    expect(rowHandler).toHaveBeenCalledWith(1);

    const writes = (mockStream.write as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join('');
    // Job id must appear; output text must not.
    expect(writes).toContain('proc-1');

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // P2. Row is removed when the process job settles.
  // -------------------------------------------------------------------------
  it('removes process job row on settled event', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;
    const processJobs = new FakeProcessJobRegistry();
    const bar = new BackgroundStatusBar(undefined, {
      stream: mockStream,
      throttleMs: 0,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    const job = makeProcessJob('proc-1');
    processJobs.addRunning(job);
    bar.redraw();
    expect(rowHandler).toHaveBeenCalledWith(1);

    // Settle the job: update the list entry and emit settled.
    const settled: ProcessJobSnapshot = { ...job, status: 'completed', endedAt: Date.now() };
    processJobs.fireSettled(settled);
    expect(rowHandler).toHaveBeenLastCalledWith(0);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // P3. Multiple process jobs each get their own row.
  // -------------------------------------------------------------------------
  it('shows multiple running process jobs as separate rows', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;
    const processJobs = new FakeProcessJobRegistry();
    const bar = new BackgroundStatusBar(undefined, {
      stream: mockStream,
      throttleMs: 0,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    processJobs.addRunning(makeProcessJob('proc-1'));
    processJobs.addRunning(makeProcessJob('proc-2'));
    bar.redraw();

    expect(rowHandler).toHaveBeenLastCalledWith(2);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // P4. Process jobs and subagent jobs are shown together.
  // -------------------------------------------------------------------------
  it('shows process jobs and subagent jobs together', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;

    // Build a minimal fake subagent registry inline.
    class LocalFakeAgentRegistry
      extends EventEmitter<BackgroundRegistryEvents>
      implements Pick<BackgroundAgentRegistry, 'list'>
    {
      private jobs: BackgroundJob[] = [];
      list(): readonly BackgroundJob[] { return this.jobs; }
      add(job: BackgroundJob): void { this.jobs.push(job); }
    }
    const agentRegistry = new LocalFakeAgentRegistry();
    const processJobs = new FakeProcessJobRegistry();

    const bar = new BackgroundStatusBar(agentRegistry as unknown as BackgroundAgentRegistry, {
      stream: mockStream,
      throttleMs: 0,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    agentRegistry.add({
      jobId: 'bg-1', subagentId: 'sub-1', label: 'agent-task',
      model: 'claude-3-5-haiku-20241022', provenance: 'model', status: 'running',
      startedAt: Date.now(), result: undefined, endedAt: undefined,
    });
    processJobs.addRunning(makeProcessJob('proc-1'));
    bar.redraw();

    // 1 subagent + 1 process = 2 rows total.
    expect(rowHandler).toHaveBeenLastCalledWith(2);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // P5. formatProcessLine shows id, elapsed, bytes — never command or output.
  // -------------------------------------------------------------------------
  it('formatProcessLine shows id and elapsed, never command text', () => {
    const bar = new BackgroundStatusBar(undefined, {
      stream: { columns: 80, rows: 24, isTTY: true } as NodeJS.WriteStream,
    });
    const job = makeProcessJob('proc-42', 'running', {
      startedAt: Date.now() - 10000,
      bytes: 2048,
      command: 'SECRET_COMMAND --do-something',
    });

    const line = bar.formatProcessLine(job);
    // Job id must appear.
    expect(line).toContain('proc-42');
    // Elapsed time (10 seconds).
    expect(line).toMatch(/10s/);
    // Command text must NOT appear — it is attacker-influenceable.
    expect(line).not.toContain('SECRET_COMMAND');
  });

  // -------------------------------------------------------------------------
  // P6. Narrow terminal (< 30 cols): bytes field shed, id still shown.
  // -------------------------------------------------------------------------
  it('formatProcessLine sheds bytes field on narrow terminal', () => {
    const bar = new BackgroundStatusBar(undefined, {
      stream: { columns: 20, rows: 24, isTTY: true } as NodeJS.WriteStream,
    });
    const job = makeProcessJob('proc-1', 'running', {
      startedAt: Date.now() - 5000,
      bytes: 1024 * 100,
    });

    const line = bar.formatProcessLine(job);
    // Id must always appear.
    expect(line).toContain('proc-1');
    // On a 20-col terminal maxW = 18 (< 30) → no bytes field.
    // The bytes format '100KB' or similar must not appear.
    expect(line).not.toMatch(/\d+KB|\d+MB/);
  });

  // -------------------------------------------------------------------------
  // P7. stop() unsubscribes process registry — settled after stop does nothing.
  // -------------------------------------------------------------------------
  it('stop() unsubscribes processJobs settled — events after stop are ignored', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;
    const processJobs = new FakeProcessJobRegistry();
    const bar = new BackgroundStatusBar(undefined, {
      stream: mockStream,
      throttleMs: 0,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    const job = makeProcessJob('proc-1');
    processJobs.addRunning(job);
    bar.redraw();
    expect(rowHandler).toHaveBeenCalledWith(1);

    bar.stop();
    rowHandler.mockClear();

    // Fire settled after stop — must be ignored.
    processJobs.fireSettled({ ...job, status: 'completed', endedAt: Date.now() });
    expect(rowHandler).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // P9. Regression: first proc-N job appears without an explicit redraw().
  //     Before the fix: ProcessJobRegistry had no 'started' event, so the bar
  //     subscribed only to 'settled'.  With rowCount === 0 the spinner guard
  //     (`if (this.rowCount > 0)`) suppressed every tick repaint, leaving a
  //     lone first proc-N job invisible until an unrelated redraw or resize.
  //     After the fix: 'started' fires scheduleRepaint() unconditionally, so
  //     the row appears as soon as the job starts.
  // -------------------------------------------------------------------------
  it('first proc-N job appears without calling redraw() (regression #5818)', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;
    const processJobs = new FakeProcessJobRegistry();
    const bar = new BackgroundStatusBar(undefined, {
      stream: mockStream,
      throttleMs: 0,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();

    // rowCount is 0 here — no prior jobs, no redraw() call.
    // fireStarted() adds the job to list() then emits 'started', triggering
    // scheduleRepaint() → repaint(), which must discover the new row.
    processJobs.fireStarted(makeProcessJob('proc-1'));

    // The row handler must have fired with 1 — without the fix it stays at 0.
    expect(rowHandler).toHaveBeenCalledWith(1);
    // The terminal must have received output.
    expect((mockStream.write as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);

    bar.stop();
  });

  // -------------------------------------------------------------------------
  // P10. Regression: redraw() runs after ordinary transcript scrolls and
  //      stamps lastRepaint even with zero rows, so a job starting inside the
  //      throttle window had its 'started' event dropped with no later retry.
  // -------------------------------------------------------------------------
  it('first proc-N job appears when it starts inside the throttle window of an empty redraw', () => {
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;
    const processJobs = new FakeProcessJobRegistry();
    const bar = new BackgroundStatusBar(undefined, {
      stream: mockStream,
      throttleMs: 200,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    const rowHandler = vi.fn();
    bar.setRowCountChangeHandler(rowHandler);
    bar.start();
    bar.redraw(); // empty footer: paints nothing, but opens the throttle window

    processJobs.fireStarted(makeProcessJob('proc-1'));

    expect(rowHandler).toHaveBeenCalledWith(1);
    bar.stop();
  });

  // -------------------------------------------------------------------------
  // P8. No timer leak: stop() clears spinner interval — no writes after stop.
  // -------------------------------------------------------------------------
  it('stop() clears spinner — no writes after stop even with running jobs', () => {
    vi.useFakeTimers();
    const mockStream: NodeJS.WriteStream = {
      columns: 80, rows: 24, isTTY: true, write: vi.fn(),
    } as unknown as NodeJS.WriteStream;
    const processJobs = new FakeProcessJobRegistry();
    const bar = new BackgroundStatusBar(undefined, {
      stream: mockStream,
      throttleMs: 100,
      processJobs: processJobs as unknown as ProcessJobRegistry,
    });
    bar.start();

    processJobs.addRunning(makeProcessJob('proc-1'));
    bar.redraw();

    bar.stop();
    // Clear writes produced by stop()'s clearRows() call.
    (mockStream.write as ReturnType<typeof vi.fn>).mockClear();

    // Advance past the spinner interval — must produce no writes after stop.
    vi.advanceTimersByTime(500);
    expect((mockStream.write as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

    vi.useRealTimers();
  });
});
