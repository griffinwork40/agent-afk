import { describe, it, expect } from 'vitest';
import { ledgerRecordToItem, ledgerToItems } from './ledger-adapter.js';
import { classifyLedgerError } from './ledger-adapter.failure.js';

describe('ledger error records: structured failure class', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['404 model not found', { status: 404, errorType: 'not_found_error', errorName: 'NotFoundError' }, 'model'],
    ['OpenAI model_not_found', { status: 400, errorCode: 'model_not_found', errorName: 'BadRequestError' }, 'model'],
    ['ModelRejectedError', { errorName: 'ModelRejectedError', status: 400 }, 'model'],
    ['401 auth', { status: 401, errorType: 'authentication_error', errorName: 'AuthenticationError' }, 'auth'],
    ['403 permission', { status: 403, errorType: 'permission_error' }, 'auth'],
    ['429 rate limit', { status: 429, errorType: 'rate_limit_error', retryAfterMs: 7000 }, 'rate_limit'],
    ['usage limit beats 429', { status: 429, errorName: 'UsageLimitError', resetsAt: '2026-12-19T00:00:00.000Z' }, 'usage_limit'],
    ['529 overloaded', { status: 529, errorType: 'overloaded_error' }, 'overloaded'],
    ['503 unavailable', { status: 503 }, 'overloaded'],
    ['context length', { status: 400, errorCode: 'context_length_exceeded' }, 'context'],
    ['budget', { errorName: 'BudgetExceededError' }, 'budget'],
    ['network code', { errorName: 'Error', errorCode: 'ECONNREFUSED' }, 'network'],
    ['connection error class', { errorName: 'APIConnectionError' }, 'network'],
    ['plain Error', { errorName: 'Error' }, 'unknown'],
  ];
  it.each(cases)('%s', (_label, facts, expected) => {
    expect(classifyLedgerError({ kind: 'error', message: 'raw', ...facts })).toBe(expected);
  });

  it('carries status, retry delay and the raw message onto the item', () => {
    const item = ledgerRecordToItem({ kind: 'error', message: '429 slow down', status: 429, errorType: 'rate_limit_error', retryAfterMs: 7000, errorName: 'RateLimitError' });
    expect(item).toMatchObject({ kind: 'error', message: '429 slow down', failure: 'rate_limit', status: 429, retryAfterMs: 7000 });
  });

  it('maps an OLD message-only record exactly as before (no failure class, no extra fields)', () => {
    const item = ledgerRecordToItem({ v: 1, ts: 1, kind: 'error', message: '404 model: grok-4.5 (type: not_found_error)' });
    expect(item).toEqual({ kind: 'error', id: expect.any(String), message: '404 model: grok-4.5 (type: not_found_error)' });
    expect(ledgerRecordToItem({ kind: 'error' })).toEqual({ kind: 'error', id: expect.any(String), message: 'error' });
  });
});

describe('notices carry a structural noticeKind', () => {
  it('fatal done → turn-failed with its stopReason', () => {
    for (const stopReason of ['error', 'budget_ceiling', 'stalled']) {
      expect(ledgerRecordToItem({ kind: 'done', stopReason })).toMatchObject({ kind: 'notice', noticeKind: 'turn-failed', stopReason });
    }
  });
  it('rate_limit → rate-limit (with retryAfterMs when present), paused → paused', () => {
    expect(ledgerRecordToItem({ kind: 'rate_limit', retryAfterMs: 5000 })).toMatchObject({ noticeKind: 'rate-limit', retryAfterMs: 5000 });
    expect(ledgerRecordToItem({ kind: 'rate_limit' })).not.toHaveProperty('retryAfterMs');
    expect(ledgerRecordToItem({ kind: 'paused' })).toMatchObject({ noticeKind: 'paused' });
  });
  it('routine notices have no noticeKind', () => {
    const routine = ledgerToItems([
      { kind: 'done', stopReason: 'end_turn' }, { kind: 'resumed' }, { kind: 'tool_activity', activeCount: 0 },
      { kind: 'progress', message: 'x' }, { kind: 'plan_mode', mode: 'plan' },
    ]);
    for (const item of routine) expect(item).not.toHaveProperty('noticeKind');
  });
});
