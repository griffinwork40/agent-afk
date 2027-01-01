/**
 * Budget wiring of `buildTransformDeps` against a real accounting accumulator:
 * each `turn.completed` must be counted once however the deps object is reused.
 */
import { describe, it, expect, vi } from 'vitest';
import { AccountingAccumulator } from './accounting-accumulator.js';
import { buildTransformDeps } from './turn-stream-runner.transform-deps.js';
import type { TurnRunnerDeps } from './turn-stream-runner.js';
import { transformProviderEvent } from './stream-consumer.js';
import type { ProviderEvent } from '../provider.js';

function makeRunnerDeps() {
  const controller = new AbortController();
  const accounting = new AccountingAccumulator();
  const notifyBudgetAbort = vi.fn();
  const deps = {
    getConfig: () => ({ model: 'claude-haiku-4-5', maxBudgetUsd: 1, warnBudget: vi.fn(), notifyBudgetAbort }),
    getAbortController: () => controller,
    stateManager: { getSessionMetadata: () => ({ sessionId: 's' }) },
    accounting,
    setLastResponseMetadata: vi.fn(),
    conversationHistory: [],
  } as unknown as TurnRunnerDeps;
  return { deps, accounting, controller, notifyBudgetAbort };
}

const turn = (totalCostUsd: number): ProviderEvent => ({
  type: 'turn.completed',
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, stopReason: 'end_turn', totalCostUsd },
  sessionId: 's',
});

describe('buildTransformDeps budget total', () => {
  // `shared`: one turn's deps seeing several turn.completed events.
  // `rebuilt`: provider-lifecycle.ts builds new deps for every event.
  it.each(['shared', 'rebuilt'] as const)('counts each turn.completed once (%s deps)', (mode) => {
    const { deps, accounting, controller, notifyBudgetAbort } = makeRunnerDeps();
    const shared = buildTransformDeps(deps);
    const next = () => (mode === 'shared' ? shared : buildTransformDeps(deps));

    expect(transformProviderEvent(turn(0.3), next())?.type).toBe('done');
    accounting.recordSubagentCompletion(undefined, 0.1);
    expect(transformProviderEvent(turn(0.3), next())?.type).toBe('done'); // 0.7
    expect(controller.signal.aborted).toBe(false);

    expect(transformProviderEvent(turn(0.35), next())?.type).toBe('error'); // 1.05
    expect(controller.signal.aborted).toBe(true);
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(notifyBudgetAbort.mock.calls[0]?.[0]).toBeCloseTo(1.05);
  });
});
