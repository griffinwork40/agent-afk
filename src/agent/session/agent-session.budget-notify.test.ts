/**
 * #2194: budget callbacks on a live `AgentSession`.
 *
 * Two code paths abort on `maxBudgetUsd`: a subagent completion
 * (`recordSubagentCompletionInTree`) and the session's own `turn.completed`
 * (`handleTurnCompleted`). Both must notify before aborting, neither may be
 * stopped by a bad callback, and one breach must produce one notification.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AgentSession } from './agent-session.js';
import { createMockProvider } from '../__fixtures__/mock-provider.js';
import { InMemoryTraceWriter } from '../trace/index.js';
import { BudgetExceededError } from '../../utils/errors.js';
import type { AgentConfig } from '../types.js';

/** Every mock-provider turn reports this cost. */
const TURN_COST = 0.001;

const open: AgentSession[] = [];
async function makeSession(
  config: Partial<AgentConfig>,
  onTurn?: () => void,
): Promise<AgentSession> {
  const provider = createMockProvider(onTurn !== undefined ? { onTurn } : {});
  const session = new AgentSession({ model: 'claude-haiku-4-5', provider, ...config });
  open.push(session);
  await session.waitForInitialization();
  return session;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
  vi.restoreAllMocks();
});

describe('subagent completion crossing maxBudgetUsd', () => {
  it('notifies once, before the abort', async () => {
    const abortedAtNotify: boolean[] = [];
    const notifyBudgetAbort = vi.fn((_running: number, _max: number) => {
      abortedAtNotify.push(session.abortSignal.aborted);
    });
    const session = await makeSession({ maxBudgetUsd: 1, notifyBudgetAbort });

    session.recordSubagentCompletion(undefined, 0.4);
    expect(notifyBudgetAbort).not.toHaveBeenCalled();

    session.recordSubagentCompletion(undefined, 0.7);
    session.recordSubagentCompletion(undefined, 0.7); // late sibling after the abort

    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(notifyBudgetAbort.mock.calls[0]?.[0]).toBeCloseTo(1.1);
    expect(notifyBudgetAbort.mock.calls[0]?.[1]).toBe(1);
    expect(abortedAtNotify).toEqual([false]);
    expect(session.abortSignal.reason).toBeInstanceOf(BudgetExceededError);
  });

  it('still aborts when the callback throws', async () => {
    const notifyBudgetAbort = vi.fn(() => { throw new Error('push failed'); });
    const session = await makeSession({ maxBudgetUsd: 1, notifyBudgetAbort });

    expect(() => session.recordSubagentCompletion(undefined, 1.5)).not.toThrow();

    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(session.abortSignal.reason).toBeInstanceOf(BudgetExceededError);
  });
});

describe('a rejecting callback', () => {
  it.each(['subagent', 'turn'] as const)('%s path: aborts with no unhandled rejection', async (path) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      // A plain function: `vi.fn` observes the promise it returns, which would
      // mark the rejection handled and make this test pass vacuously.
      let calls = 0;
      const notifyBudgetAbort = async (): Promise<void> => {
        calls++;
        throw new Error('push rejected');
      };
      const session = await makeSession({ maxBudgetUsd: TURN_COST, notifyBudgetAbort });

      if (path === 'subagent') session.recordSubagentCompletion(undefined, 1);
      else await session.sendMessage('hi').catch(() => undefined);

      expect(calls).toBe(1);
      expect(session.abortSignal.reason).toBeInstanceOf(BudgetExceededError);
      // Node reports unhandled rejections after microtasks drain.
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('one breach seen by both paths', () => {
  it('subagent first, then the in-flight turn.completed: one notification', async () => {
    const notifyBudgetAbort = vi.fn();
    const traceWriter = new InMemoryTraceWriter();
    // The child completes mid-turn and aborts; the provider still delivers
    // that turn's `turn.completed`, whose own cost also reaches the ceiling.
    const session = await makeSession(
      { maxBudgetUsd: TURN_COST, notifyBudgetAbort, traceWriter },
      () => session.recordSubagentCompletion(undefined, 1),
    );

    await session.sendMessage('hi').catch(() => undefined);

    // Non-vacuous: both paths really did reach their breach branch.
    const stops = traceWriter.events.filter((e) => e.kind === 'budget');
    expect(stops).toHaveLength(2);
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
  });

  it('turn.completed first, then a late subagent: one notification', async () => {
    const notifyBudgetAbort = vi.fn();
    const session = await makeSession({ maxBudgetUsd: TURN_COST, notifyBudgetAbort });

    await session.sendMessage('hi').catch(() => undefined);
    session.recordSubagentCompletion(undefined, 1);

    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(session.abortSignal.reason).toBeInstanceOf(BudgetExceededError);
  });
});

describe('configured callbacks reach the live turn path', () => {
  it('uses config.warnBudget and config.notifyBudgetAbort, and traces both thresholds', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const warnBudget = vi.fn();
    const notifyBudgetAbort = vi.fn();
    const traceWriter = new InMemoryTraceWriter();
    // Turn 1 reaches ~83% of the ceiling, turn 2 passes 100%.
    const session = await makeSession({
      maxBudgetUsd: TURN_COST * 1.2, warnBudget, notifyBudgetAbort, traceWriter,
    });

    await session.sendMessage('one');
    expect(warnBudget).toHaveBeenCalledOnce();
    expect(notifyBudgetAbort).not.toHaveBeenCalled();

    await session.sendMessage('two').catch(() => undefined);
    expect(warnBudget).toHaveBeenCalledOnce();
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();

    const budgetNotices = consoleWarn.mock.calls.filter((c) => String(c[0]).includes('[budget]'));
    expect(budgetNotices).toHaveLength(0);
    const subKinds = traceWriter.events
      .filter((e) => e.kind === 'budget')
      .map((e) => (e.payload as { subKind?: string }).subKind);
    expect(subKinds).toEqual(['warning', 'stop']);
  });
});
