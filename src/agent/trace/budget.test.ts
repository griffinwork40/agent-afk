/**
 * Tests for the `budget` trace event emitted from
 * {@link transformProviderEvent} when the running session cost crosses
 * `maxBudgetUsd`.
 *
 * Scope: PR #2 commit 5. Budget enforcement itself is covered by
 * `stream-consumer-budget.test.ts`; this file is dedicated to the
 * trace-emission contract.
 *
 * The budget event is the threshold-breach record. It carries the
 * monetary tuple at the moment of breach. The subsequent abort + the
 * later `closure: budget_exceeded` are the termination records — they
 * are validated in their own commits.
 */

import { describe, it, expect, vi } from 'vitest';
import type { ProviderEvent, ProviderUsage } from '../provider.js';
import type { Message, SessionMetadata } from '../types.js';
import type { BudgetExceededError } from '../../utils/errors.js';
import { transformProviderEvent, type TransformDeps } from '../session/stream-consumer.js';
import { InMemoryTraceWriter } from './writer.js';

function makeSessionMetadata(): SessionMetadata {
  return {
    sessionId: 'test-session',
    model: 'claude-sonnet-5',
    permissionMode: 'bypassPermissions',
  };
}

function makeDeps(opts: {
  maxBudgetUsd?: number;
  abortBudget?: (reason: BudgetExceededError) => void;
  traceWriter?: InMemoryTraceWriter;
}): TransformDeps {
  let sessionMeta = makeSessionMetadata();
  const history: Message[] = [];
  return {
    conversationHistory: history,
    getSessionMetadata: () => sessionMeta,
    setSessionMetadata: (updater) => {
      sessionMeta = updater(sessionMeta);
    },
    updateSessionIdentity: vi.fn(),
    resolveInitialization: vi.fn(),
    setLastResponseMetadata: vi.fn(),
    maxBudgetUsd: opts.maxBudgetUsd,
    abortBudget: opts.abortBudget,
    _runningCostUsd: 0,
    ...(opts.traceWriter ? { traceWriter: opts.traceWriter } : {}),
  };
}

function makeTurnCompleted(totalCostUsd: number | undefined): ProviderEvent {
  const usage: ProviderUsage = {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    stopReason: 'end_turn',
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
  return { type: 'turn.completed', usage, sessionId: 'test-session' };
}

describe('budget trace event', () => {
  it('emits exactly one monetary budget event when the breach turn lands', async () => {
    const writer = new InMemoryTraceWriter();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget, traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(0.06), deps);
    await new Promise((r) => setImmediate(r));

    const budgets = writer.events.filter((e) => e.kind === 'budget');
    expect(budgets).toHaveLength(1);
    const ev = budgets[0];
    if (ev?.kind !== 'budget') throw new Error('unreachable');
    expect(ev.payload.kind).toBe('monetary');
    expect(ev.payload.runningCostUsd).toBeCloseTo(0.06, 4);
    expect(ev.payload.maxBudgetUsd).toBe(0.05);
    expect(ev.payload.lastTurnCostUsd).toBeCloseTo(0.06, 4);
  });

  it('reports the cumulative runningCostUsd, not just the breach turn', async () => {
    const writer = new InMemoryTraceWriter();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget, traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(0.02), deps);
    transformProviderEvent(makeTurnCompleted(0.02), deps);
    // No budget event yet — cumulative 0.04 < 0.05.
    expect(writer.events.filter((e) => e.kind === 'budget')).toHaveLength(0);

    transformProviderEvent(makeTurnCompleted(0.02), deps);
    await new Promise((r) => setImmediate(r));

    const ev = writer.events.find((e) => e.kind === 'budget');
    if (ev?.kind !== 'budget') throw new Error('expected budget event');
    // Cumulative 0.02 + 0.02 + 0.02 = 0.06 at breach.
    expect(ev.payload.runningCostUsd).toBeCloseTo(0.06, 4);
    expect(ev.payload.lastTurnCostUsd).toBeCloseTo(0.02, 4);
  });

  it('emits BEFORE abortBudget fires (so a fast-cancelling provider cannot drop the record)', async () => {
    const writer = new InMemoryTraceWriter();
    let writerLengthAtAbort = -1;
    const abortBudget = vi.fn(() => {
      writerLengthAtAbort = writer.events.length;
    });
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget, traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(0.10), deps);

    // The budget event must already be in the writer at the moment
    // abortBudget runs — the emit happens synchronously from the
    // emission site's perspective before the abort call.
    expect(writerLengthAtAbort).toBeGreaterThanOrEqual(1);
    expect(writer.events[0]?.kind).toBe('budget');
  });

  it('does not emit when maxBudgetUsd is undefined (uncapped session)', async () => {
    const writer = new InMemoryTraceWriter();
    const deps = makeDeps({ traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(1.0), deps);
    transformProviderEvent(makeTurnCompleted(1.0), deps);
    await new Promise((r) => setImmediate(r));

    expect(writer.events).toHaveLength(0);
  });

  it('does not emit when totalCostUsd is undefined (provider does not supply cost)', async () => {
    const writer = new InMemoryTraceWriter();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.01, abortBudget, traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(undefined), deps);
    await new Promise((r) => setImmediate(r));

    expect(writer.events).toHaveLength(0);
    expect(abortBudget).not.toHaveBeenCalled();
  });

  it('does not emit on under-ceiling turns', async () => {
    const writer = new InMemoryTraceWriter();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 1.0, abortBudget, traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(0.10), deps);
    transformProviderEvent(makeTurnCompleted(0.10), deps);
    await new Promise((r) => setImmediate(r));

    expect(writer.events).toHaveLength(0);
    expect(abortBudget).not.toHaveBeenCalled();
  });

  it('boundary: running cost == ceiling emits the budget event', async () => {
    const writer = new InMemoryTraceWriter();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget, traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(0.05), deps);
    await new Promise((r) => setImmediate(r));

    const ev = writer.events.find((e) => e.kind === 'budget');
    if (ev?.kind !== 'budget') throw new Error('expected budget event');
    expect(ev.payload.runningCostUsd).toBeCloseTo(0.05, 4);
    expect(ev.payload.maxBudgetUsd).toBe(0.05);
    expect(ev.payload.lastTurnCostUsd).toBeCloseTo(0.05, 4);
  });

  it('does nothing when traceWriter is absent (graceful no-op)', async () => {
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget });

    // No throw despite no writer.
    expect(() => transformProviderEvent(makeTurnCompleted(0.10), deps)).not.toThrow();
    expect(abortBudget).toHaveBeenCalledTimes(1);
  });

  it('stop event carries subKind: "stop"', async () => {
    const writer = new InMemoryTraceWriter();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget, traceWriter: writer });

    transformProviderEvent(makeTurnCompleted(0.06), deps);
    await new Promise((r) => setImmediate(r));

    const ev = writer.events.find((e) => e.kind === 'budget');
    if (ev?.kind !== 'budget') throw new Error('expected budget event');
    expect(ev.payload.subKind).toBe('stop');
  });
});

// ---------------------------------------------------------------------------
// 80% budget warning trace event
// ---------------------------------------------------------------------------

describe('budget trace event — 80% warning', () => {
  it('emits a warning budget event (subKind: "warning") when running cost crosses 80%', async () => {
    const writer = new InMemoryTraceWriter();
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();

    let sessionMeta = makeSessionMetadata();
    const deps: TransformDeps = {
      conversationHistory: [],
      getSessionMetadata: () => sessionMeta,
      setSessionMetadata: (u) => { sessionMeta = u(sessionMeta); },
      updateSessionIdentity: vi.fn(),
      resolveInitialization: vi.fn(),
      setLastResponseMetadata: vi.fn(),
      maxBudgetUsd: 0.10,
      abortBudget,
      warnBudget,
      _runningCostUsd: 0,
      traceWriter: writer,
    };

    // 0.09 crosses 80% (0.08) but not 100% — warning fires, no abort.
    transformProviderEvent(makeTurnCompleted(0.09), deps);
    await new Promise((r) => setImmediate(r));

    expect(abortBudget).not.toHaveBeenCalled();
    expect(warnBudget).toHaveBeenCalledOnce();

    const budgets = writer.events.filter((e) => e.kind === 'budget');
    expect(budgets).toHaveLength(1);
    const ev = budgets[0];
    if (ev?.kind !== 'budget') throw new Error('expected budget event');
    expect(ev.payload.subKind).toBe('warning');
    expect(ev.payload.kind).toBe('monetary');
    expect(ev.payload.runningCostUsd).toBeCloseTo(0.09, 4);
    expect(ev.payload.maxBudgetUsd).toBeCloseTo(0.10, 4);
  });

  it('warning event does NOT fire when totalCostUsd is undefined (unknown model price)', async () => {
    // Contract: when a turn has no totalCostUsd (unknown model pricing), the
    // outer `typeof metadata.totalCostUsd === "number"` guard short-circuits
    // the entire budget block, so neither warnBudget nor the warning trace
    // event fires — even if the session is configured with a maxBudgetUsd.
    const writer = new InMemoryTraceWriter();
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();

    let sessionMeta = makeSessionMetadata();
    const deps: TransformDeps = {
      conversationHistory: [],
      getSessionMetadata: () => sessionMeta,
      setSessionMetadata: (u) => { sessionMeta = u(sessionMeta); },
      updateSessionIdentity: vi.fn(),
      resolveInitialization: vi.fn(),
      setLastResponseMetadata: vi.fn(),
      maxBudgetUsd: 0.001, // very low ceiling — would trigger at 80% if cost were known
      abortBudget,
      warnBudget,
      _runningCostUsd: 0,
      traceWriter: writer,
    };

    // No totalCostUsd — the outer guard must skip the entire budget block.
    transformProviderEvent(makeTurnCompleted(undefined), deps);
    await new Promise((r) => setImmediate(r));

    expect(warnBudget).not.toHaveBeenCalled();
    expect(abortBudget).not.toHaveBeenCalled();
    expect(writer.events.filter((e) => e.kind === 'budget')).toHaveLength(0);
  });

  it('warning and stop are distinct events on separate turns (not co-emitted)', async () => {
    // Verifies that the two subKinds come from different turns: one turn for
    // the 80% crossing and a later turn for the 100% crossing.
    const writer = new InMemoryTraceWriter();
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();

    let sessionMeta = makeSessionMetadata();
    const makeDepsInner = (): TransformDeps => ({
      conversationHistory: [],
      getSessionMetadata: () => sessionMeta,
      setSessionMetadata: (u) => { sessionMeta = u(sessionMeta); },
      updateSessionIdentity: vi.fn(),
      resolveInitialization: vi.fn(),
      setLastResponseMetadata: vi.fn(),
      maxBudgetUsd: 0.10,
      abortBudget,
      warnBudget,
      _runningCostUsd: 0,
      traceWriter: writer,
    });

    // Turn 1: 0.09 → warning only
    transformProviderEvent(makeTurnCompleted(0.09), makeDepsInner());
    await new Promise((r) => setImmediate(r));
    const afterWarn = writer.events.filter((e) => e.kind === 'budget');
    expect(afterWarn).toHaveLength(1);
    expect(afterWarn[0]?.kind === 'budget' && afterWarn[0].payload.subKind).toBe('warning');

    // Turn 2 with fresh deps (already above 80%, so _warnedBudget would need
    // seeding in production — here we test the stop path directly).
    const deps2 = makeDepsInner();
    deps2._runningCostUsd = 0.09; // carry over from turn 1
    deps2._warnedBudget = true;   // already warned
    transformProviderEvent(makeTurnCompleted(0.02), deps2); // 0.09+0.02 = 0.11 ≥ 0.10
    await new Promise((r) => setImmediate(r));

    const all = writer.events.filter((e) => e.kind === 'budget');
    expect(all).toHaveLength(2);
    expect(all[1]?.kind === 'budget' && all[1].payload.subKind).toBe('stop');
  });
});
