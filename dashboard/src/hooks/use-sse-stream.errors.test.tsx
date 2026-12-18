import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSseStream } from './use-sse-stream';
import { getStreamHealth } from './stream-health';
import { END_FOLLOW_UP_MS, IDLE_SESSIONS_HEALTH, publishSessionsHealth } from './sessions-health';

vi.mock('@/lib/api', () => ({ getToken: () => 'token' }));

function errorResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return { ok: false, status, headers: new Headers(headers), body: null, text: async () => JSON.stringify(body) };
}
function openResponse(chunks: string[] = []) {
  return {
    ok: true, status: 200, headers: new Headers(),
    body: new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); } }),
  };
}
/** Let pending fetch promises and their state updates settle (no wall-clock wait). */
async function flush(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  vi.spyOn(Math, 'random').mockReturnValue(0.5); // jitter factor exactly 1
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('treats 400 (malformed session id) as permanent: no retry, reason exposed', async () => {
  const fetch = vi.fn().mockResolvedValue(errorResponse(400, { error: 'bad_session_id', message: 'invalid session id' }));
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useSseStream('bad..id'));
  await flush();
  expect(result.current.status).toBe('closed');
  expect(result.current.reason).toMatchObject({ kind: 'bad-request', status: 400, message: 'invalid session id' });
  await flush(60_000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('honours a Retry-After header on 429 instead of the 0.5 s backoff', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(errorResponse(429, { error: 'rate_limited', message: 'slow down' }, { 'retry-after': '7' }))
    .mockResolvedValueOnce(openResponse());
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useSseStream('one'));
  await flush();
  expect(result.current.reason?.kind).toBe('rate-limited');
  expect(result.current.nextRetryAt).toBe(Date.now() + 7_000);
  await flush(6_900);
  expect(fetch).toHaveBeenCalledTimes(1);
  await flush(100);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.current.status).toBe('open');
  expect(result.current.reason).toBeNull();
});

it('honours a retryAfterMs body field on 503', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(errorResponse(503, { error: 'unavailable', message: 'busy', retryAfterMs: 4_000 }))
    .mockResolvedValueOnce(openResponse());
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useSseStream('one'));
  await flush();
  expect(result.current.reason).toMatchObject({ kind: 'unavailable', status: 503 });
  await flush(3_999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await flush(1);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('exposes attempt and next retry time, advancing on each failure, and retryNow skips the wait', async () => {
  const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useSseStream('one'));
  await flush();
  const t0 = Date.now();
  expect(result.current).toMatchObject({ status: 'reconnecting', attempt: 1, nextRetryAt: t0 + 500, reason: { kind: 'network' } });
  await flush(500);
  expect(result.current).toMatchObject({ attempt: 2, nextRetryAt: t0 + 500 + 1_000 });
  await flush(1_000);
  expect(result.current).toMatchObject({ attempt: 3, nextRetryAt: t0 + 1_500 + 2_000 });
  expect(getStreamHealth()).toMatchObject({ sessionId: 'one', attempt: 3, downSince: t0 });
  fetch.mockResolvedValueOnce(openResponse());
  await act(async () => { result.current.retryNow(); await vi.advanceTimersByTimeAsync(0); });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(result.current).toMatchObject({ status: 'open', attempt: 0, nextRetryAt: null, reason: null });
});

it.each([
  ['old form', '{"error":"ENOENT: ledger vanished"}', 'ENOENT: ledger vanished'],
  ['new form', '{"type":"stream_error","message":"tail failed"}', 'tail failed'],
])('surfaces an in-band stream fault frame (%s) instead of dropping it', async (_label, frame, message) => {
  const fetch = vi.fn().mockResolvedValueOnce(openResponse([`data: {"record":{"kind":"user"}}\n\ndata: ${frame}\n\n`]))
    .mockImplementation(() => new Promise(() => undefined));
  vi.stubGlobal('fetch', fetch);
  const { result } = renderHook(() => useSseStream('one'));
  await flush();
  expect(result.current.fault).toBe(message);
  expect(getStreamHealth().fault).toBe(message);
  // The fault is not a ledger payload.
  expect(result.current.events).toEqual([{ record: { kind: 'user' } }]);
});

it('asks the session list to refresh when a stream ends, so a graceful server stop is noticed within seconds', async () => {
  const refresh = vi.fn();
  publishSessionsHealth({ ...IDLE_SESSIONS_HEALTH, loaded: true, refresh });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(openResponse([
    'id: 1:1\ndata: {"record":{"kind":"closed"},"replay":false}\n\n',
    'data: {"end":true,"reason":"session_closed"}\n\n',
  ])));
  const { result } = renderHook(() => useSseStream('one'));
  await flush();
  expect(result.current.status).toBe('ended');
  expect(refresh).toHaveBeenCalledTimes(1);
  // A server that is shutting down still answers the first look, so a second
  // one follows once it has had time to go away.
  await flush(END_FOLLOW_UP_MS - 1);
  expect(refresh).toHaveBeenCalledTimes(1);
  await flush(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  publishSessionsHealth(IDLE_SESSIONS_HEALTH);
});
