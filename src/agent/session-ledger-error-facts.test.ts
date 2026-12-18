import { describe, it, expect } from 'vitest';
import { projectOutputEvent } from './session-ledger-project.js';
import { extractLedgerErrorFacts } from './session-ledger-error-facts.js';
import { UsageLimitError } from '../utils/errors.js';

// SDK-shaped errors, duck-typed: the agent core never imports a model SDK.
class NotFoundError extends Error {}
class AuthenticationError extends Error {}
class RateLimitError extends Error {}
class InternalServerError extends Error {}

function sdkError<T extends Error>(Ctor: new (m: string) => T, status: number, type: string, message: string, headers: Record<string, string> = {}): T {
  const err = new Ctor(`${status} ${message}`);
  Object.assign(err, { status, headers, error: { type: 'error', error: { type, message } } });
  return err;
}

const project = (error: Error) => projectOutputEvent({ type: 'error', error });

describe('ledger error record facts', () => {
  it('records status, provider type and class for a 404 model not found', () => {
    const err = sdkError(NotFoundError, 404, 'not_found_error', 'model: grok-4.5');
    expect(project(err)).toEqual({
      kind: 'error', message: '404 model: grok-4.5', status: 404, errorType: 'not_found_error', errorName: 'NotFoundError',
    });
  });

  it('records a 401 authentication error', () => {
    const err = sdkError(AuthenticationError, 401, 'authentication_error', 'invalid x-api-key');
    expect(project(err)).toMatchObject({ kind: 'error', status: 401, errorType: 'authentication_error', errorName: 'AuthenticationError' });
  });

  it('records the retry delay of a 429 with retry-after (seconds and ms headers)', () => {
    const sec = sdkError(RateLimitError, 429, 'rate_limit_error', 'slow down', { 'retry-after': '7' });
    expect(project(sec)).toMatchObject({ status: 429, errorType: 'rate_limit_error', retryAfterMs: 7000 });
    const ms = sdkError(RateLimitError, 429, 'rate_limit_error', 'slow down', { 'retry-after-ms': '1500' });
    expect(project(ms)).toMatchObject({ retryAfterMs: 1500 });
    const viaGet = sdkError(RateLimitError, 429, 'rate_limit_error', 'slow down');
    Object.assign(viaGet, { headers: new Headers({ 'retry-after': '3' }) });
    expect(project(viaGet)).toMatchObject({ retryAfterMs: 3000 });
  });

  it('records an overloaded error', () => {
    const err = sdkError(InternalServerError, 529, 'overloaded_error', 'Overloaded');
    expect(project(err)).toMatchObject({ status: 529, errorType: 'overloaded_error', errorName: 'InternalServerError' });
  });

  it('reads a flat OpenAI-style body and its code', () => {
    const err = new Error('model not found');
    Object.assign(err, { status: 404, error: { type: 'invalid_request_error', code: 'model_not_found', message: 'x' } });
    expect(project(err)).toMatchObject({ status: 404, errorType: 'invalid_request_error', errorCode: 'model_not_found' });
  });

  it('records a usage limit: class, status, reset time, and the cause body', () => {
    const resetsAt = new Date('2026-12-19T00:00:00Z');
    const cause = sdkError(RateLimitError, 429, 'rate_limit_error', 'usage limit');
    const err = new UsageLimitError('Claude usage limit reached', { provider: 'anthropic', kind: 'subscription', resetsAt }, { cause });
    expect(project(err)).toMatchObject({
      status: 429, errorType: 'rate_limit_error', errorName: 'UsageLimitError', resetsAt: resetsAt.toISOString(),
    });
  });

  it('records a network error code', () => {
    const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(project(err)).toEqual({ kind: 'error', message: 'connect ECONNREFUSED', errorCode: 'ECONNREFUSED', errorName: 'Error' });
  });

  it('omits every absent fact for a plain Error, keeping only the errorName marker', () => {
    expect(project(new Error('nope'))).toEqual({ kind: 'error', message: 'nope', errorName: 'Error' });
  });

  it('never throws on hostile shapes', () => {
    const err = new Error('x');
    Object.defineProperty(err, 'headers', { get() { throw new Error('boom'); } });
    expect(() => extractLedgerErrorFacts(err)).not.toThrow();
    expect(extractLedgerErrorFacts(null)).toEqual({});
    expect(extractLedgerErrorFacts('string')).toEqual({});
  });
});
