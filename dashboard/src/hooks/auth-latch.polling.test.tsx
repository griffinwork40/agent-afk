/**
 * A tab left open across an `afk web` restart holds a dead token.
 *
 * Contract: after the first 401 the page sends nothing more, whichever poller
 * met it. The server's failed-auth limiter counts per IP and then rejects valid
 * tokens from that address too, so continued polling locks out the new tab.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/api';
import { isAuthRejected } from '@/lib/auth-latch';
import { usePendingApprovals } from './use-pending-approvals';
import { useSessions } from './use-sessions';
import { useSseStream } from './use-sse-stream';
import { useSessionsHealth } from './sessions-health';
import { useStreamHealth } from './stream-health';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const dead = () => json(401, { error: 'unauthorized', message: 'missing or invalid bearer token' });
/** An open event stream that ends when `end` is called, as it does on a restart. */
function openStream(): { res: Response; end: () => void } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const res = new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c; } }), { status: 200 });
  return { res, end: () => controller.close() };
}

let respond: (path: string) => Response | Promise<Response>;
const fetchMock = vi.fn((path: string) => Promise.resolve(respond(path)));
const healthy = (path: string): Response =>
  path === '/api/pending' ? json(200, { pending: [] }) : json(200, { sessions: [] });

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Everything the page polls with a chat open. */
function usePage() {
  usePendingApprovals();
  useSessions();
  useSseStream('s1');
  return { list: useSessionsHealth(), stream: useStreamHealth() };
}

describe('stale tab after a server restart', () => {
  it('stops every poller and reports the page as unauthorised', async () => {
    const stream = openStream();
    respond = (path) => (path.endsWith('/stream') ? stream.res : healthy(path));
    const { result } = renderHook(usePage);
    await advance(3_500);
    expect(fetchMock.mock.calls.filter(([p]) => p === '/api/pending').length).toBeGreaterThan(2);

    // Down: requests fail, polling continues (the server may come back).
    respond = () => Promise.reject(new TypeError('Failed to fetch'));
    await act(async () => { stream.end(); await vi.advanceTimersByTimeAsync(5_000); });
    expect(isAuthRejected()).toBe(false);

    // Back with a new token.
    respond = dead;
    fetchMock.mockClear();
    await advance(20_000);
    const failures = fetchMock.mock.calls.length;
    expect(failures).toBeGreaterThan(0);
    expect(failures).toBeLessThanOrEqual(3); // at most one per poller; the server allows 20 a minute
    await advance(10 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(failures);
    expect(result.current.list.failure?.kind).toBe('unauthorized');
    expect(result.current.list.nextRetryAt).toBeNull();
    expect(result.current.stream.reason?.kind).toBe('unauthorized');
  });

  it.each<[string, (settle: { resolve: (r: Response) => void; reject: (e: Error) => void }) => void]>([
    ['a 200', ({ resolve }) => resolve(json(200, { sessions: [] }))],
    ['a 429', ({ resolve }) => resolve(json(429, { error: 'rate_limited', message: 'x' }))],
    ['a network error', ({ reject }) => reject(new TypeError('Failed to fetch'))],
  ])('%s already in flight when the 401 arrives does not replace the warning', async (_name, settle) => {
    let list!: { resolve: (r: Response) => void; reject: (e: Error) => void };
    respond = (path) => (path === '/api/pending' ? dead() : new Promise<Response>((resolve, reject) => { list = { resolve, reject }; }));
    const { result } = renderHook(() => { usePendingApprovals(); useSessions(); return useSessionsHealth(); });
    await advance(50);
    expect(result.current.failure?.kind).toBe('unauthorized');
    await act(async () => { settle(list); await vi.advanceTimersByTimeAsync(50); });
    expect(result.current.failure?.kind).toBe('unauthorized');
    expect(result.current.nextRetryAt).toBeNull();
  });

  it('a manual request after the 401 fails locally with the same error', async () => {
    respond = dead;
    await expect(apiFetch('/api/sessions')).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    fetchMock.mockClear();
    await expect(apiFetch('/api/sessions', { method: 'POST' })).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([403, 429, 500])('HTTP %i does not stop polling: it does not mean the token is wrong', async (status) => {
    respond = () => json(status, { error: 'x', message: 'x' });
    renderHook(() => usePendingApprovals());
    await advance(5_000);
    expect(isAuthRejected()).toBe(false);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(3);
  });

  it('a valid tab that was locked out recovers by itself once the window passes', async () => {
    respond = () => json(429, { error: 'rate_limited', message: 'x', retryAfterMs: 30_000 }, { 'Retry-After': '30' });
    const { result } = renderHook(() => { useSessions(); return useSessionsHealth(); });
    await advance(1_000);
    expect(result.current.failure?.kind).toBe('rate-limited');
    respond = healthy;
    await advance(31_000);
    expect(result.current.failure).toBeNull();
  });
});
