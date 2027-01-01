/**
 * Tests for the Telegram budget-warning callback factory (issue #2194).
 *
 * Verifies:
 * - `warnBudget` sends a push to the originating chat at 80%.
 * - `notifyBudgetAbort` sends a push to the originating chat at 100%.
 * - Both callbacks include the thread id when present.
 * - A failed push (network error, bad token, etc.) is swallowed — the
 *   callbacks must never throw.
 * - Both callbacks are silent when TELEGRAM_BOT_TOKEN is unset.
 * - Integration: `transformProviderEvent` calls `notifyBudgetAbort` before
 *   `abortBudget` on the 100%-breach turn.
 *
 * @module telegram/budget-warn.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTelegramBudgetWarnCallbacks } from './budget-warn.js';
import { transformProviderEvent } from '../agent/session/stream-consumer.js';
import type { TransformDeps } from '../agent/session/stream-consumer.js';
import { BudgetExceededError } from '../utils/errors.js';
import type { ProviderEvent, ProviderUsage } from '../agent/provider.js';
import type { Message, SessionMetadata } from '../agent/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFetchOk(): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify({ ok: true, result: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  ) as unknown as typeof fetch;
}

function makeFetchFail(): typeof fetch {
  return vi.fn(async () => {
    throw new Error('network down');
  }) as unknown as typeof fetch;
}

function makeTurnCompleted(totalCostUsd: number): ProviderEvent {
  const usage: ProviderUsage = {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    stopReason: 'end_turn',
    totalCostUsd,
  };
  return { type: 'turn.completed', usage, sessionId: 'test-session' };
}

function makeSessionMetadata(): SessionMetadata {
  return { sessionId: 'test-session', model: 'claude-sonnet-5', permissionMode: 'bypassPermissions' };
}

function makeTransformDeps(opts: {
  maxBudgetUsd?: number;
  warnBudget?: (runningCostUsd: number, maxBudgetUsd: number) => void;
  notifyBudgetAbort?: (runningCostUsd: number, maxBudgetUsd: number) => void;
  abortBudget?: (reason: BudgetExceededError) => void;
} = {}): TransformDeps {
  let sessionMeta = makeSessionMetadata();
  const history: Message[] = [];
  return {
    conversationHistory: history,
    getSessionMetadata: () => sessionMeta,
    setSessionMetadata: (u) => { sessionMeta = u(sessionMeta); },
    updateSessionIdentity: vi.fn(),
    resolveInitialization: vi.fn(),
    setLastResponseMetadata: vi.fn(),
    maxBudgetUsd: opts.maxBudgetUsd,
    abortBudget: opts.abortBudget ?? vi.fn(),
    warnBudget: opts.warnBudget,
    notifyBudgetAbort: opts.notifyBudgetAbort,
    _runningCostUsd: 0,
  };
}

// ---------------------------------------------------------------------------
// makeTelegramBudgetWarnCallbacks — unit tests
// ---------------------------------------------------------------------------

describe('makeTelegramBudgetWarnCallbacks', () => {
  // *.test.ts files are exempt from the audit:env gate (audit-env-access.ts
  // explicitly skips test files). The same pattern is used throughout
  // push.test.ts and other Telegram tests.
  const TOKEN_KEY = 'TELEGRAM_BOT_TOKEN';
  let savedToken: string | undefined;

  beforeEach(() => {
    savedToken = process.env[TOKEN_KEY];
  });

  afterEach(() => {
    if (savedToken !== undefined) process.env[TOKEN_KEY] = savedToken;
    else delete process.env[TOKEN_KEY];
  });

  it('warnBudget pushes to chatId with correct percentage and amounts when token is set', async () => {
    process.env[TOKEN_KEY] = 'test-token';
    const fetchImpl = makeFetchOk();
    const { warnBudget } = makeTelegramBudgetWarnCallbacks(42, undefined, { fetchImpl });

    warnBudget(0.08, 0.10);

    // Fire-and-forget: yield to microtask queue so the push resolves.
    await new Promise<void>((r) => setTimeout(r, 0));

    expect(fetchImpl).toHaveBeenCalledOnce();
    const body = JSON.parse(
      ((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body['chat_id']).toBe(42);
    expect(body['text']).toMatch(/80%/);
    expect(body['text']).toMatch(/0\.0800/);
    expect(body['text']).toMatch(/0\.1000/);
    expect(body['message_thread_id']).toBeUndefined();
  });

  it('warnBudget includes message_thread_id when threadId is provided', async () => {
    process.env[TOKEN_KEY] = 'test-token';
    const fetchImpl = makeFetchOk();
    const { warnBudget } = makeTelegramBudgetWarnCallbacks(42, 7, { fetchImpl });

    warnBudget(0.08, 0.10);
    await new Promise<void>((r) => setTimeout(r, 0));

    const body = JSON.parse(
      ((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body['message_thread_id']).toBe(7);
  });

  it('notifyBudgetAbort pushes to chatId with abort message when token is set', async () => {
    process.env[TOKEN_KEY] = 'test-token';
    const fetchImpl = makeFetchOk();
    const { notifyBudgetAbort } = makeTelegramBudgetWarnCallbacks(99, undefined, { fetchImpl });

    notifyBudgetAbort(0.11, 0.10);
    await new Promise<void>((r) => setTimeout(r, 0));

    expect(fetchImpl).toHaveBeenCalledOnce();
    const body = JSON.parse(
      ((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body['chat_id']).toBe(99);
    expect(body['text']).toMatch(/110%/);
    expect(body['text']).toMatch(/abort/i);
    expect(body['text']).toMatch(/0\.1100/);
  });

  it('notifyBudgetAbort includes message_thread_id when threadId is provided', async () => {
    process.env[TOKEN_KEY] = 'test-token';
    const fetchImpl = makeFetchOk();
    const { notifyBudgetAbort } = makeTelegramBudgetWarnCallbacks(99, 13, { fetchImpl });

    notifyBudgetAbort(0.10, 0.10);
    await new Promise<void>((r) => setTimeout(r, 0));

    const body = JSON.parse(
      ((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1] as { body: string }).body,
    ) as Record<string, unknown>;
    expect(body['message_thread_id']).toBe(13);
  });

  it('omits message_thread_id for the General topic (id 1)', async () => {
    process.env[TOKEN_KEY] = 'test-token';
    const fetchImpl = makeFetchOk();
    const { warnBudget, notifyBudgetAbort } = makeTelegramBudgetWarnCallbacks(42, 1, { fetchImpl });

    warnBudget(0.08, 0.10);
    notifyBudgetAbort(0.10, 0.10);
    await new Promise<void>((r) => setTimeout(r, 0));

    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const body = JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>;
      expect(body).not.toHaveProperty('message_thread_id');
    }
  });

  it('warnBudget is silent when TELEGRAM_BOT_TOKEN is unset', async () => {
    delete process.env[TOKEN_KEY];
    const fetchImpl = makeFetchOk();
    const { warnBudget } = makeTelegramBudgetWarnCallbacks(42, undefined, { fetchImpl });

    warnBudget(0.08, 0.10);
    await new Promise<void>((r) => setTimeout(r, 0));

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('notifyBudgetAbort is silent when TELEGRAM_BOT_TOKEN is unset', async () => {
    delete process.env[TOKEN_KEY];
    const fetchImpl = makeFetchOk();
    const { notifyBudgetAbort } = makeTelegramBudgetWarnCallbacks(42, undefined, { fetchImpl });

    notifyBudgetAbort(0.10, 0.10);
    await new Promise<void>((r) => setTimeout(r, 0));

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('warnBudget swallows a push failure — does not throw or propagate', async () => {
    process.env[TOKEN_KEY] = 'test-token';
    const fetchImpl = makeFetchFail();
    const { warnBudget } = makeTelegramBudgetWarnCallbacks(42, undefined, { fetchImpl });

    // Must not throw synchronously or produce an unhandled rejection.
    expect(() => warnBudget(0.08, 0.10)).not.toThrow();
    await new Promise<void>((r) => setTimeout(r, 0));
    // fetchImpl was invoked (the network failed), but no exception surfaced.
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('notifyBudgetAbort swallows a push failure — does not throw or propagate', async () => {
    process.env[TOKEN_KEY] = 'test-token';
    const fetchImpl = makeFetchFail();
    const { notifyBudgetAbort } = makeTelegramBudgetWarnCallbacks(42, undefined, { fetchImpl });

    expect(() => notifyBudgetAbort(0.10, 0.10)).not.toThrow();
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Integration: notifyBudgetAbort wired via TransformDeps
// ---------------------------------------------------------------------------

describe('transformProviderEvent — notifyBudgetAbort at 100% breach', () => {
  it('calls notifyBudgetAbort before abortBudget on the breaching turn', () => {
    const callOrder: string[] = [];
    const notifyBudgetAbort = vi.fn(() => { callOrder.push('notify'); });
    const abortBudget = vi.fn(() => { callOrder.push('abort'); });

    const deps = makeTransformDeps({
      maxBudgetUsd: 0.05,
      notifyBudgetAbort,
      abortBudget,
    });

    const result = transformProviderEvent(makeTurnCompleted(0.06), deps);

    expect(result?.type).toBe('error');
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(abortBudget).toHaveBeenCalledOnce();
    // notify must fire BEFORE abort
    expect(callOrder).toEqual(['notify', 'abort']);

    const [runningArg, maxArg] = notifyBudgetAbort.mock.calls[0]! as unknown as [number, number];
    expect(runningArg).toBeCloseTo(0.06);
    expect(maxArg).toBeCloseTo(0.05);
  });

  it('does NOT call notifyBudgetAbort when cost is below 100%', () => {
    const notifyBudgetAbort = vi.fn();
    const deps = makeTransformDeps({
      maxBudgetUsd: 0.10,
      notifyBudgetAbort,
      abortBudget: vi.fn(),
    });

    const result = transformProviderEvent(makeTurnCompleted(0.07), deps);
    expect(result?.type).toBe('done');
    expect(notifyBudgetAbort).not.toHaveBeenCalled();
  });

  it('does NOT call notifyBudgetAbort when maxBudgetUsd is undefined', () => {
    const notifyBudgetAbort = vi.fn();
    const deps = makeTransformDeps({ notifyBudgetAbort });

    transformProviderEvent(makeTurnCompleted(9999), deps);
    expect(notifyBudgetAbort).not.toHaveBeenCalled();
  });

  it('calls notifyBudgetAbort but NOT warnBudget when cost jumps straight past 100%', () => {
    // 80%-warn branch is guarded by `_runningCostUsd < maxBudgetUsd`, so when
    // cost overshoots the ceiling in one turn, only the abort path fires.
    const warnBudget = vi.fn();
    const notifyBudgetAbort = vi.fn();
    const abortBudget = vi.fn();

    const deps = makeTransformDeps({
      maxBudgetUsd: 0.05,
      warnBudget,
      notifyBudgetAbort,
      abortBudget,
    });

    const result = transformProviderEvent(makeTurnCompleted(0.06), deps);

    expect(result?.type).toBe('error');
    expect(warnBudget).not.toHaveBeenCalled();
    expect(notifyBudgetAbort).toHaveBeenCalledOnce();
    expect(abortBudget).toHaveBeenCalledOnce();
  });
});
