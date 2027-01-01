/**
 * Unit tests for C6 budget enforcement in transformProviderEvent, plus
 * targeted transform tests for individual ProviderEvent cases.
 *
 * PR #203 removed the MessageQueue/consumeSdkStream architecture and replaced
 * it with a synchronous `transformProviderEvent` called directly by the
 * session's iterator loop. Budget enforcement is preserved: cost is accumulated
 * in `deps._runningCostUsd` across calls, and once the ceiling is crossed,
 * `abortBudget()` is called and an `{ type: 'error' }` OutputEvent is returned
 * (which the loop treats as a terminal event).
 *
 * Verifies that:
 * - abortBudget is called and an error OutputEvent is returned when the
 *   accumulated cost across turn.completed events crosses maxBudgetUsd.
 * - The gate correctly accumulates cost across multiple turns (not just
 *   the latest turn's cost) via the shared deps._runningCostUsd field.
 * - abortBudget is NOT called when totalCostUsd is undefined (provider
 *   doesn't supply cost — graceful no-op, not silent enforcement).
 * - abortBudget is NOT called when the running total is below the ceiling.
 * - abortBudget is NOT called when maxBudgetUsd is undefined (uncapped).
 * - The boundary condition (cost === ceiling) triggers abort.
 * - tool.diff ProviderEvents are transformed to tool_diff chunks with the
 *   diff payload preserved verbatim.
 *
 * @module agent/session/stream-consumer-budget.test
 */

import { describe, it, expect, vi } from 'vitest';
import type { ProviderEvent, ProviderUsage } from '../provider.js';
import type { TransformDeps } from './stream-consumer.js';
import { transformProviderEvent } from './stream-consumer.js';
import { BudgetExceededError } from '../../utils/errors.js';
import type { Message, SessionMetadata } from '../types.js';

// ---------------------------------------------------------------------------
// Minimal stubs
// ---------------------------------------------------------------------------

function makeSessionMetadata(): SessionMetadata {
  return {
    sessionId: 'test-session',
    model: 'claude-sonnet-5',
    permissionMode: 'bypassPermissions',
  };
}

/**
 * Build the minimal TransformDeps for budget tests.
 * A single deps object is reused across calls to simulate per-session state
 * (the _runningCostUsd accumulator lives on deps).
 */
function makeDeps(opts: {
  maxBudgetUsd?: number;
  abortBudget?: (reason: BudgetExceededError) => void;
  warnBudget?: (runningCostUsd: number, maxBudgetUsd: number) => void;
} = {}): TransformDeps {
  let sessionMeta = makeSessionMetadata();
  const history: Message[] = [];

  return {
    conversationHistory: history,
    getSessionMetadata: () => sessionMeta,
    setSessionMetadata: (updater) => { sessionMeta = updater(sessionMeta); },
    updateSessionIdentity: vi.fn(),
    resolveInitialization: vi.fn(),
    setLastResponseMetadata: vi.fn(),
    maxBudgetUsd: opts.maxBudgetUsd,
    abortBudget: opts.abortBudget,
    warnBudget: opts.warnBudget,
    _runningCostUsd: 0,
  };
}

/**
 * Build a minimal `turn.completed` event with the given cost.
 */
function makeTurnCompleted(
  totalCostUsd: number | undefined,
  sessionId = 'test-session',
): ProviderEvent {
  const usage: ProviderUsage = {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    stopReason: 'end_turn',
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
  return { type: 'turn.completed', usage, sessionId };
}

/** Build a minimal `tool.output` provider event. */
function makeToolOutput(toolName: string | undefined, isError = false): ProviderEvent {
  return {
    type: 'tool.output',
    toolUseId: `tu-${toolName ?? 'x'}-${Math.random().toString(36).slice(2, 7)}`,
    content: 'ok',
    ...(toolName !== undefined ? { toolName } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('transformProviderEvent — budget enforcement (C6)', () => {
  it('calls abortBudget and returns error OutputEvent when cost exceeds ceiling on first turn', () => {
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.02, abortBudget });

    const result = transformProviderEvent(makeTurnCompleted(0.05), deps);

    expect(result).not.toBeNull();
    expect(result?.type).toBe('error');
    expect((result as { type: 'error'; error: Error }).error).toBeInstanceOf(BudgetExceededError);

    expect(abortBudget).toHaveBeenCalledOnce();
    const reason = abortBudget.mock.calls[0]![0] as BudgetExceededError;
    expect(reason).toBeInstanceOf(BudgetExceededError);

    // Must contain the accumulated cost and the ceiling.
    expect(reason.message).toContain('0.0500');
    expect(reason.message).toContain('0.0200');
    // Must be readable — not just numbers.
    expect(reason.message.toLowerCase()).toMatch(/budget|ceiling|limit/);
  });

  it('accumulates cost across multiple turns before triggering', () => {
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.08, abortBudget });

    // Turn 1: running = 0.03, below 0.08
    const r1 = transformProviderEvent(makeTurnCompleted(0.03), deps);
    expect(r1?.type).toBe('done');
    expect(abortBudget).not.toHaveBeenCalled();

    // Turn 2: running = 0.06, below 0.08
    const r2 = transformProviderEvent(makeTurnCompleted(0.03), deps);
    expect(r2?.type).toBe('done');
    expect(abortBudget).not.toHaveBeenCalled();

    // Turn 3: running = 0.09, exceeds 0.08 → abort
    const r3 = transformProviderEvent(makeTurnCompleted(0.03), deps);
    expect(r3?.type).toBe('error');
    expect(abortBudget).toHaveBeenCalledOnce();

    const reason = abortBudget.mock.calls[0]![0] as BudgetExceededError;
    expect(reason.message).toContain('0.0900');
    expect(reason.message).toContain('0.0800');
  });

  it('does NOT call abortBudget when total remains below ceiling', () => {
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget });

    const r1 = transformProviderEvent(makeTurnCompleted(0.01), deps);
    expect(r1?.type).toBe('done');

    const r2 = transformProviderEvent(makeTurnCompleted(0.01), deps);
    expect(r2?.type).toBe('done');

    expect(abortBudget).not.toHaveBeenCalled();
  });

  it('does NOT call abortBudget when totalCostUsd is undefined (cost unavailable)', () => {
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.001, abortBudget });

    const result = transformProviderEvent(makeTurnCompleted(undefined), deps);
    // Should complete normally, not abort
    expect(result?.type).toBe('done');
    expect(abortBudget).not.toHaveBeenCalled();
  });

  it('does NOT call abortBudget when maxBudgetUsd is undefined (uncapped)', () => {
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: undefined, abortBudget });

    const result = transformProviderEvent(makeTurnCompleted(9999), deps);
    expect(result?.type).toBe('done');
    expect(abortBudget).not.toHaveBeenCalled();
  });

  it('fires exactly at the boundary: cost equal to ceiling triggers abort', () => {
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget });

    const result = transformProviderEvent(makeTurnCompleted(0.05), deps);

    expect(result?.type).toBe('error');
    expect(abortBudget).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// 80% budget warning (warnBudget callback) — #2194
// ---------------------------------------------------------------------------

describe('transformProviderEvent — 80% budget warning (warnBudget)', () => {
  it('calls warnBudget when running cost first crosses 80% of ceiling', () => {
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.10, abortBudget, warnBudget });

    // Turn 1: running = 0.09, crosses 80% (0.08) but not 100%
    const result = transformProviderEvent(makeTurnCompleted(0.09), deps);

    expect(result?.type).toBe('done');
    expect(abortBudget).not.toHaveBeenCalled();
    expect(warnBudget).toHaveBeenCalledOnce();
    const [runningArg, maxArg] = warnBudget.mock.calls[0]! as [number, number];
    expect(runningArg).toBeCloseTo(0.09);
    expect(maxArg).toBeCloseTo(0.10);
  });

  it('fires warnBudget at the 80% boundary (cost just above 80% of ceiling)', () => {
    const warnBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.10, abortBudget: vi.fn(), warnBudget });

    // 0.081 > 0.10 * 0.8 = 0.08 (avoids floating-point ambiguity at exactly 0.08)
    transformProviderEvent(makeTurnCompleted(0.081), deps);

    expect(warnBudget).toHaveBeenCalledOnce();
  });

  it('does NOT call warnBudget when cost is below 80% of ceiling', () => {
    const warnBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.10, abortBudget: vi.fn(), warnBudget });

    // 0.07 < 0.08 (80% of 0.10) — no warning
    transformProviderEvent(makeTurnCompleted(0.07), deps);

    expect(warnBudget).not.toHaveBeenCalled();
  });

  it('calls warnBudget only once even when multiple turns stay in the 80–99% band', () => {
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.20, abortBudget, warnBudget });

    // Turn 1: 0.09 (45%) — no warn
    transformProviderEvent(makeTurnCompleted(0.09), deps);
    expect(warnBudget).not.toHaveBeenCalled();

    // Turn 2: +0.08 → running = 0.17 (85%) — warn fires
    transformProviderEvent(makeTurnCompleted(0.08), deps);
    expect(warnBudget).toHaveBeenCalledOnce();

    // Turn 3: +0.01 → running = 0.18 (90%) — warn NOT repeated
    transformProviderEvent(makeTurnCompleted(0.01), deps);
    expect(warnBudget).toHaveBeenCalledOnce();
  });

  it('does NOT call warnBudget when cost jumps straight past 100% (abort takes over)', () => {
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.05, abortBudget, warnBudget });

    // 0.06 > 0.05 → abort, never enters the warn branch
    const result = transformProviderEvent(makeTurnCompleted(0.06), deps);

    expect(result?.type).toBe('error');
    expect(abortBudget).toHaveBeenCalledOnce();
    expect(warnBudget).not.toHaveBeenCalled();
  });

  it('does NOT call warnBudget when maxBudgetUsd is undefined (uncapped)', () => {
    const warnBudget = vi.fn();
    const deps = makeDeps({ warnBudget });

    transformProviderEvent(makeTurnCompleted(9999), deps);

    expect(warnBudget).not.toHaveBeenCalled();
  });

  it('does NOT call warnBudget when totalCostUsd is undefined (unknown model price)', () => {
    // The outer `typeof metadata.totalCostUsd === "number"` guard short-circuits
    // the entire budget block. Even with a very low ceiling, an unknown-priced
    // turn must not trigger the warning — the guard makes it safe today (#6130).
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();
    const deps = makeDeps({ maxBudgetUsd: 0.001, abortBudget, warnBudget });

    const result = transformProviderEvent(makeTurnCompleted(undefined), deps);

    expect(result?.type).toBe('done');
    expect(warnBudget).not.toHaveBeenCalled();
    expect(abortBudget).not.toHaveBeenCalled();
  });

  it('fires warnBudget only once across turns when deps is rebuilt each turn (production pattern)', () => {
    // Regression test for the bug reported in PR #5992: buildTransformDeps()
    // creates a fresh TransformDeps per turn. Without the fix, _warnedBudget is
    // lost between turns and the warning fires on every turn in the 80–99% band.
    //
    // This test simulates the production pattern: a separate deps object per
    // turn, with _warnedBudget and onBudgetWarned wired to session-scoped state
    // (as TurnStreamRunner._warnedBudget does). The warning must fire exactly
    // once even though two separate deps objects are used.
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();

    // Session-scoped state — mirrors TurnStreamRunner._warnedBudget
    let sessionWarnedBudget = false;

    // Helper that builds a fresh deps object per turn, seeding _warnedBudget
    // from session-scoped state and writing it back via onBudgetWarned.
    // This matches what TurnStreamRunner.buildTransformDeps() does after the fix.
    const buildDeps = (): TransformDeps => ({
      ...makeDeps({ maxBudgetUsd: 0.20, abortBudget, warnBudget }),
      _warnedBudget: sessionWarnedBudget,
      onBudgetWarned: () => { sessionWarnedBudget = true; },
    });

    // Turn 1: running = 0.17 (85%) — first crossing; warn fires, flag persists
    const deps1 = buildDeps();
    transformProviderEvent(makeTurnCompleted(0.17), deps1);
    expect(warnBudget).toHaveBeenCalledOnce();

    // Turn 2: fresh deps object (as production creates), running = 0.18 (90%)
    // Without the fix: _warnedBudget resets to false → warn fires again (bug).
    // With the fix: _warnedBudget seeded from sessionWarnedBudget=true → no repeat.
    const deps2 = buildDeps();
    transformProviderEvent(makeTurnCompleted(0.01), deps2);
    expect(warnBudget).toHaveBeenCalledOnce(); // still exactly once
  });

  // Behaviour (2): no warn when session resumes with cost already above 80%.
  // seededBudgetCost() places _runningCostUsd at the seed value so the first
  // turn that completes does not re-fire a warning that already happened.
  it('does NOT fire warnBudget on the first turn of a resumed session already above 80%', () => {
    const warnBudget = vi.fn();
    const abortBudget = vi.fn();

    // Simulate: session resumes with 0.17 already spent (85% of 0.20), and
    // the warn was persisted as fired (sessionWarnedBudget=true).
    const deps = {
      ...makeDeps({ maxBudgetUsd: 0.20, abortBudget, warnBudget }),
      _runningCostUsd: 0.17, // seeded from prior session cost
      _warnedBudget: true,   // warn already fired — seeded from persisted flag
    };

    // First turn after resume: adds 0.01 → running = 0.18 (still in 80–99% band)
    const result = transformProviderEvent(makeTurnCompleted(0.01), deps);

    expect(result?.type).toBe('done');
    expect(warnBudget).not.toHaveBeenCalled(); // must not repeat
    expect(abortBudget).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Behaviour (1): synchronously-throwing notifyBudgetAbort must not block abort
// ---------------------------------------------------------------------------

describe('transformProviderEvent — notifyBudgetAbort throw-safety', () => {
  it('still calls abortBudget when notifyBudgetAbort throws synchronously', () => {
    // notifyBudgetAbort is fire-and-forget and documented as "must never throw".
    // The turn-handler wraps it in try/catch so a misbehaving surface callback
    // cannot skip budget enforcement.
    const abortBudget = vi.fn();
    const notifyBudgetAbort = vi.fn(() => { throw new Error('push failed hard'); });

    const deps: TransformDeps = {
      ...makeDeps({ maxBudgetUsd: 0.05, abortBudget }),
      notifyBudgetAbort,
    };

    // Must not throw at the transformProviderEvent level.
    expect(() => transformProviderEvent(makeTurnCompleted(0.06), deps)).not.toThrow();

    // notifyBudgetAbort was attempted.
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    // abortBudget must still fire — enforcement is not skipped by the throw.
    expect(abortBudget).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// tool.diff event transform
// ---------------------------------------------------------------------------

describe('tool.diff event transform', () => {
  it('transforms tool.diff provider event to a tool_diff chunk with payload preserved', () => {
    const deps = makeDeps();
    const minimalDiff = { hunks: [], addedLines: 0, removedLines: 0 };
    const event = {
      type: 'tool.diff' as const,
      toolUseId: 'tu-123',
      diff: minimalDiff,
      sessionId: 'sess-abc',
    };
    const result = transformProviderEvent(event, deps);
    expect(result).not.toBeNull();
    expect(result!.type).toBe('chunk');
    if (result!.type === 'chunk') {
      expect(result!.chunk.type).toBe('tool_diff');
      if (result!.chunk.type === 'tool_diff') {
        expect(result!.chunk.toolUseId).toBe('tu-123');
        expect(result!.chunk.diff).toEqual(minimalDiff);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// successfulToolNames metadata accumulation (daemon Done-verification signal)
// ---------------------------------------------------------------------------

/** Read successfulToolNames off a `done` OutputEvent's metadata. */
function doneToolNames(result: ReturnType<typeof transformProviderEvent>): string[] | undefined {
  if (result?.type !== 'done') return undefined;
  return result.metadata.successfulToolNames;
}

describe('transformProviderEvent — successfulToolNames accumulation', () => {
  it('accumulates successful evidence-tool names in call order and stamps them on turn.completed', () => {
    const deps = makeDeps();
    deps._successfulToolNames = []; // buildTransformDeps() initializes this per turn
    transformProviderEvent(makeToolOutput('write_file'), deps);
    transformProviderEvent(makeToolOutput('bash'), deps);
    const result = transformProviderEvent(makeTurnCompleted(0), deps);
    expect(doneToolNames(result)).toEqual(['write_file', 'bash']);
  });

  it('records read-only tools too (policy-free — the CONSUMER decides evidence)', () => {
    const deps = makeDeps();
    deps._successfulToolNames = [];
    transformProviderEvent(makeToolOutput('read_file'), deps);
    transformProviderEvent(makeToolOutput('grep'), deps);
    const result = transformProviderEvent(makeTurnCompleted(0), deps);
    // The field is the raw observation; it is NOT filtered to evidence tools.
    expect(doneToolNames(result)).toEqual(['read_file', 'grep']);
  });

  it('excludes tools whose output reported an error', () => {
    const deps = makeDeps();
    deps._successfulToolNames = [];
    transformProviderEvent(makeToolOutput('write_file', true), deps); // errored — excluded
    transformProviderEvent(makeToolOutput('bash'), deps); // ok — included
    const result = transformProviderEvent(makeTurnCompleted(0), deps);
    expect(doneToolNames(result)).toEqual(['bash']);
  });

  it('skips tool.output events with no toolName (e.g. some Codex-synthesized events)', () => {
    const deps = makeDeps();
    deps._successfulToolNames = [];
    transformProviderEvent(makeToolOutput(undefined), deps);
    const result = transformProviderEvent(makeTurnCompleted(0), deps);
    // No named successful tools ⇒ field omitted (shape unchanged for such turns).
    expect(doneToolNames(result)).toBeUndefined();
  });

  it('omits successfulToolNames when the turn ran no successful tools (shape parity)', () => {
    const deps = makeDeps();
    deps._successfulToolNames = [];
    const result = transformProviderEvent(makeTurnCompleted(0), deps);
    expect(doneToolNames(result)).toBeUndefined();
  });
});
