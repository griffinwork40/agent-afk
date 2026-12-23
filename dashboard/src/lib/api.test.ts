import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  apiFetch,
  ApiError,
  COMMAND_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  defaultTimeoutFor,
  NetworkError,
  RequestTimeoutError,
} from './api';

/** A fetch that never answers but honours its abort signal, like the real one. */
function hangingFetch() {
  return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('apiFetch timeout', () => {
  it('rejects with RequestTimeoutError when the server never answers', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', hangingFetch());
    const p = apiFetch('/api/sessions');
    const settled = expect(p).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS);
    await settled;
  });

  it('a caller abort is an AbortError, not a timeout', async () => {
    vi.stubGlobal('fetch', hangingFetch());
    const ac = new AbortController();
    const p = apiFetch('/api/sessions', { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('an already-aborted signal is an AbortError, not a timeout', async () => {
    // fetch mock that also rejects immediately when the signal is already aborted
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      if (init?.signal?.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })));
    const ac = new AbortController();
    ac.abort();
    await expect(apiFetch('/api/sessions', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('commands get the long ceiling; everything else the default', () => {
    expect(defaultTimeoutFor('/api/sessions/abc/commands', 'POST')).toBe(COMMAND_TIMEOUT_MS);
    expect(defaultTimeoutFor('/api/sessions/abc/prompt', 'POST')).toBe(DEFAULT_TIMEOUT_MS);
    expect(defaultTimeoutFor('/api/commands')).toBe(DEFAULT_TIMEOUT_MS);
  });

  it('timeoutMs: 0 disables the timer', async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    let settled = false;
    void apiFetch('/api/x', { timeoutMs: 0 }).catch(() => undefined).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS * 2);
    expect(settled).toBe(false);
  });
});

describe('apiFetch errors', () => {
  it('a refused connection becomes NetworkError', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(apiFetch('/api/x')).rejects.toBeInstanceOf(NetworkError);
  });

  it('ApiError carries the parsed body, a readable message and Retry-After', async () => {
    const body = { error: 'rate_limited', message: 'Too many requests' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), {
      status: 429, headers: { 'Retry-After': '3' },
    })));
    const err = await apiFetch('/api/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    const apiErr = err as ApiError;
    expect(apiErr.status).toBe(429);
    expect(apiErr.code).toBe('rate_limited');
    expect(apiErr.body).toEqual(body);
    expect(apiErr.message).toBe('Too many requests');
    expect(apiErr.retryAfterMs).toBe(3000);
  });

  it('ApiError.message is never the raw JSON body', () => {
    const e = new ApiError(500, '{"error":"internal"}');
    expect(e.message).toBe('Request failed (500)');
    expect(e.body).toEqual({ error: 'internal' });
    expect(e.rawBody).toBe('{"error":"internal"}');
  });
});
