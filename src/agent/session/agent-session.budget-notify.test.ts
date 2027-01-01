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
import { checkBudget } from './budget-gate.js';
import { createMockProvider } from '../__fixtures__/mock-provider.js';
import { InMemoryTraceWriter } from '../trace/index.js';
import { BudgetExceededError } from '../../utils/errors.js';
import type { AgentConfig } from '../types.js';

/** Cost each mock-provider turn reports unless a test passes its own. */
const TURN_COST = 0.001;

const open: AgentSession[] = [];
async function makeSession(
  config: Partial<AgentConfig>,
  onTurn?: () => void,
  turnCostUsd: number = TURN_COST,
): Promise<AgentSession> {
  const provider = createMockProvider({ turnCostUsd, ...(onTurn !== undefined ? { onTurn } : {}) });
  const session = new AgentSession({ model: 'claude-haiku-4-5', provider, ...config });
  open.push(session);
  await session.waitForInitialization();
  return session;
}

/** `subKind` of every budget trace event, in order. */
function budgetSubKinds(writer: InMemoryTraceWriter): Array<string | undefined> {
  return writer.events.flatMap((e) => (e.kind === 'budget' ? [e.payload.subKind] : []));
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

describe('a callback that re-enters the gate', () => {
  it('is called once, and the session still aborts', async () => {
    const traceWriter = new InMemoryTraceWriter();
    const notifyBudgetAbort = vi.fn(() => {
      // Bounded so the unguarded gate fails the assertion instead of overflowing.
      if (notifyBudgetAbort.mock.calls.length < 3) session.recordSubagentCompletion(undefined, 0.1);
    });
    const session = await makeSession({ maxBudgetUsd: 1, notifyBudgetAbort, traceWriter });

    session.recordSubagentCompletion(undefined, 1.5);

    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(session.abortSignal.reason).toBeInstanceOf(BudgetExceededError);
    expect(budgetSubKinds(traceWriter)).toEqual(['stop']);
  });

  it('a breach aborts even when the notification was already attempted', () => {
    const notifyBudgetAbort = vi.fn();
    const abort = vi.fn();
    const breach = checkBudget({
      maxBudgetUsd: 1, notices: { warned: true, stopped: true },
      warnBudget: undefined, notifyBudgetAbort, abort, traceWriter: undefined,
    }, 1.2, 0.2);

    expect(breach).toBeInstanceOf(BudgetExceededError);
    expect(abort).toHaveBeenCalledWith(breach);
    expect(notifyBudgetAbort).not.toHaveBeenCalled();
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

    const turnError: unknown = await session.sendMessage('hi').catch((e: unknown) => e);

    // Non-vacuous: both paths really did reach their breach branch. The
    // subagent's abort reason holds its own total; the turn's error, the total
    // with the turn added.
    expect((session.abortSignal.reason as BudgetExceededError).runningCostUsd).toBeCloseTo(1, 6);
    expect(turnError).toBeInstanceOf(BudgetExceededError);
    expect((turnError as BudgetExceededError).runningCostUsd).toBeCloseTo(1 + TURN_COST, 6);
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(budgetSubKinds(traceWriter)).toEqual(['stop']);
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

describe('the turn gate reads the live lifetime total', () => {
  it('counts a subagent that completed during the turn: stops and notifies once', async () => {
    const notifyBudgetAbort = vi.fn();
    const warnBudget = vi.fn();
    const traceWriter = new InMemoryTraceWriter();
    const session = await makeSession(
      { maxBudgetUsd: 1, warnBudget, notifyBudgetAbort, traceWriter },
      () => session.recordSubagentCompletion(undefined, 0.7),
      0.35,
    );

    await session.sendMessage('hi').catch(() => undefined);

    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(notifyBudgetAbort.mock.calls[0]?.[0]).toBeCloseTo(1.05);
    expect(session.abortSignal.reason).toBeInstanceOf(BudgetExceededError);
    // 0.70 -> 1.05 goes straight past 100%.
    expect(warnBudget).not.toHaveBeenCalled();
    expect(budgetSubKinds(traceWriter)).toEqual(['stop']);
  });

  it('does not count a root turn twice when no subagent ran', async () => {
    const notifyBudgetAbort = vi.fn();
    const warnBudget = vi.fn();
    const session = await makeSession({ maxBudgetUsd: 1, warnBudget, notifyBudgetAbort }, undefined, 0.35);

    // Counting a turn twice would reach 1.05 on the second turn at the latest.
    await session.sendMessage('one');
    await session.sendMessage('two');
    expect(warnBudget).not.toHaveBeenCalled();
    expect(notifyBudgetAbort).not.toHaveBeenCalled();
    expect(session.abortSignal.aborted).toBe(false);

    await session.sendMessage('three').catch(() => undefined);
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(notifyBudgetAbort.mock.calls[0]?.[0]).toBeCloseTo(1.05);
  });
});

describe('80% warning shared by both gates', () => {
  it('a subagent crossing 80% warns once and traces it; a later turn does not warn again', async () => {
    const warnBudget = vi.fn();
    const notifyBudgetAbort = vi.fn();
    const traceWriter = new InMemoryTraceWriter();
    const session = await makeSession({ maxBudgetUsd: 1, warnBudget, notifyBudgetAbort, traceWriter });

    session.recordSubagentCompletion(undefined, 0.85);
    expect(warnBudget).toHaveBeenCalledOnce();
    expect(warnBudget.mock.calls[0]?.[0]).toBeCloseTo(0.85);
    expect(warnBudget.mock.calls[0]?.[1]).toBe(1);

    session.recordSubagentCompletion(undefined, 0.01);
    await session.sendMessage('hi');

    expect(warnBudget).toHaveBeenCalledOnce();
    expect(notifyBudgetAbort).not.toHaveBeenCalled();
    expect(session.abortSignal.aborted).toBe(false);
    expect(budgetSubKinds(traceWriter)).toEqual(['warning']);
  });

  it('a subagent crossing 80% mid-turn is not warned about again when that turn ends', async () => {
    const warnBudget = vi.fn();
    const session = await makeSession(
      { maxBudgetUsd: 1, warnBudget },
      () => session.recordSubagentCompletion(undefined, 0.85),
    );

    await session.sendMessage('hi');

    expect(warnBudget).toHaveBeenCalledOnce();
  });

  it('a turn crossing 80% warns once; a later subagent does not warn again', async () => {
    const warnBudget = vi.fn();
    const traceWriter = new InMemoryTraceWriter();
    const session = await makeSession({ maxBudgetUsd: 1, warnBudget, traceWriter }, undefined, 0.85);

    await session.sendMessage('hi');
    expect(warnBudget).toHaveBeenCalledOnce();
    session.recordSubagentCompletion(undefined, 0.05);

    expect(warnBudget).toHaveBeenCalledOnce();
    expect(budgetSubKinds(traceWriter)).toEqual(['warning']);
  });

  it('does not warn again after /clear, which keeps the lifetime spend', async () => {
    const warnBudget = vi.fn();
    const session = await makeSession({ maxBudgetUsd: 1, warnBudget });

    session.recordSubagentCompletion(undefined, 0.85);
    await session.reset();
    await session.sendMessage('hi');

    expect(warnBudget).toHaveBeenCalledOnce();
  });

  it('a subagent going straight past 100% sends only the 100% notification', async () => {
    const warnBudget = vi.fn();
    const notifyBudgetAbort = vi.fn();
    const traceWriter = new InMemoryTraceWriter();
    const session = await makeSession({ maxBudgetUsd: 1, warnBudget, notifyBudgetAbort, traceWriter });

    session.recordSubagentCompletion(undefined, 1.5);

    expect(warnBudget).not.toHaveBeenCalled();
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(budgetSubKinds(traceWriter)).toEqual(['stop']);
  });

  it('falls back to the console warning when no callback is configured', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const session = await makeSession({ maxBudgetUsd: 1 });

    session.recordSubagentCompletion(undefined, 0.85);

    expect(consoleWarn.mock.calls.filter((c) => String(c[0]).includes('[budget]'))).toHaveLength(1);
  });

  it.each(['subagent', 'turn'] as const)('%s path: a throwing or rejecting warning is harmless', async (path) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      for (const mode of ['throw', 'reject'] as const) {
        // Plain function, for the reason given in `a rejecting callback` above.
        let calls = 0;
        const warnBudget = (): Promise<void> => {
          calls++;
          if (mode === 'throw') throw new Error('warn threw');
          return Promise.reject(new Error('warn rejected'));
        };
        const session = await makeSession({ maxBudgetUsd: 1, warnBudget }, undefined, 0.85);

        if (path === 'subagent') session.recordSubagentCompletion(undefined, 0.85);
        else await expect(session.sendMessage('hi')).resolves.toBeDefined();

        expect(calls).toBe(1);
        expect(session.abortSignal.aborted).toBe(false);
        // The spend was still recorded: a little more reaches the ceiling.
        session.recordSubagentCompletion(undefined, 0.2);
        expect(session.abortSignal.reason).toBeInstanceOf(BudgetExceededError);
        await new Promise((r) => setImmediate(r));
      }
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
