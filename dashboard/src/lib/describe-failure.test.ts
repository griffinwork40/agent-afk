import { describe, it, expect } from 'vitest';
import { ApiError, NetworkError, RequestTimeoutError } from './api';
import { describeFailure, failureText, isAbortError } from './describe-failure';

const api = (status: number, body: Record<string, unknown> | string, retryAfterMs?: number) =>
  typeof body === 'string'
    ? new ApiError(status, body, undefined, retryAfterMs)
    : new ApiError(status, JSON.stringify(body), body, retryAfterMs);

describe('describeFailure — server codes', () => {
  it('session_busy is retryable with a short default wait', () => {
    const d = describeFailure(api(409, { error: 'session_busy', message: 'session abc already has a turn in flight' }));
    expect(d.code).toBe('session_busy');
    expect(d.retryable).toBe(true);
    expect(d.retryAfterMs).toBeGreaterThan(0);
    expect(d.message).toMatch(/still busy/);
  });

  it('unknown_command names the command and the suggestion (404 commands, 422 prompt)', () => {
    for (const status of [404, 422]) {
      const d = describeFailure(api(status, { error: 'unknown_command', message: 'x', suggestion: '/help' }), { command: '/hlep' });
      expect(d.message).toBe('Unknown command /hlep. Did you mean /help?');
      expect(d.retryable).toBe(false);
    }
  });

  it('command_gated prefers the reason', () => {
    const d = describeFailure(api(403, { error: 'command_gated', message: 'gated', reason: 'Requires TTY' }));
    expect(d.message).toBe('Requires TTY');
  });

  it('payload_too_large (413), and the old 500 "request body too large", read the same', () => {
    const a = describeFailure(api(413, { error: 'payload_too_large', message: 'body exceeds 1000000 bytes' }));
    const b = describeFailure(api(500, { error: 'internal', message: 'request body too large' }));
    expect(a.message).toMatch(/too large to send/);
    expect(b.message).toBe(a.message);
    expect(b.code).toBe('payload_too_large');
    expect(b.retryable).toBe(false);
  });

  it('rate_limited uses retryAfterMs from the body, else the Retry-After header', () => {
    const body = describeFailure(api(429, { error: 'rate_limited', message: 'slow down', retryAfterMs: 4200 }));
    expect(body.retryAfterMs).toBe(4200);
    expect(body.message).toBe('Too many requests. Try again in 5 seconds.');
    const header = describeFailure(api(429, { error: 'rate_limited', message: 'slow down' }, 2000));
    expect(header.retryAfterMs).toBe(2000);
    expect(header.retryable).toBe(true);
  });

  it('unauthorized, session_not_owned, session_not_found have fixed wording', () => {
    expect(describeFailure(api(401, { error: 'unauthorized', message: 'x' })).message).toMatch(/Not signed in/);
    expect(describeFailure(api(401, 'Unauthorized')).message).toMatch(/Not signed in/);
    expect(describeFailure(api(403, { error: 'session_not_owned', message: 'x' })).message).toMatch(/another afk process/);
    expect(describeFailure(api(404, { error: 'session_not_found', message: 'x' })).message).toMatch(/no longer exists/);
  });

  it('internal keeps a readable server message and adds a hint', () => {
    const d = describeFailure(api(500, { error: 'internal', message: 'provider exploded' }));
    expect(d.message).toBe('provider exploded');
    expect(d.hint).toMatch(/terminal/);
    expect(d.retryable).toBe(true);
    expect(describeFailure(api(500, { error: 'internal', message: '' })).message).toMatch(/internal error \(500\)/);
  });

  it('passes a server hint through', () => {
    const d = describeFailure(api(409, { error: 'session_busy', message: 'x', hint: 'Press Stop first.' }));
    expect(d.hint).toBe('Press Stop first.');
    expect(failureText(d, 'Not sent')).toMatch(/^Not sent: .* Press Stop first\.$/);
  });

  it('unknown code falls back to the server message, then to a generic line', () => {
    expect(describeFailure(api(400, { error: 'bad_request', message: 'body must be { text: string }' })).message)
      .toBe('body must be { text: string }');
    expect(describeFailure(api(418, { error: 'teapot' })).message).toBe('The server refused the request (418).');
    expect(describeFailure(api(502, '<html><body>Bad gateway</body></html>')).message).toMatch(/internal error \(502\)/);
  });

  it('never shows raw JSON or a stack', () => {
    const raw = describeFailure(api(500, '{"error":"weird","message":{"nested":true}}'));
    expect(raw.message).not.toMatch(/[{}]/);
    const stack = describeFailure(new Error('boom\n    at foo (bar.js:1:1)'));
    expect(stack.message).not.toMatch(/ at /);
  });
});

describe('describeFailure — client-side failures', () => {
  it('network failure (NetworkError or a raw fetch TypeError)', () => {
    for (const err of [new NetworkError(new TypeError('Failed to fetch')), new TypeError('Failed to fetch')]) {
      const d = describeFailure(err);
      expect(d.code).toBe('network');
      expect(d.message).toBe('Could not reach the afk server.');
      expect(d.retryable).toBe(true);
    }
  });

  it('a deliberate abort is flagged so callers stay silent', () => {
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    expect(isAbortError(abort)).toBe(true);
    expect(describeFailure(abort).aborted).toBe(true);
  });

  it('a timeout is reported, not treated as an abort', () => {
    const d = describeFailure(new RequestTimeoutError(60_000));
    expect(d.aborted).toBe(false);
    expect(d.code).toBe('timeout');
    expect(d.message).toBe('The server did not answer within 60 seconds.');
    expect(d.retryable).toBe(true);
  });

  it('unknown thrown values get a generic line', () => {
    expect(describeFailure(undefined).message).toBe('Something went wrong.');
    expect(describeFailure('plain words').message).toBe('plain words');
  });
});
