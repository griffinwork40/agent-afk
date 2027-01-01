/**
 * API client for the AFK web-server.
 *
 * Reads the bearer token from the `<meta name="afk-token">` tag (templated by
 * the server on bootstrap) or from sessionStorage on refresh. All fetches go
 * through `apiFetch` which attaches the Authorization header.
 */

import { isAuthRejected, markAuthRejected } from './auth-latch';

const TOKEN_STORAGE_KEY = 'afk_web_token';

/** The server replaces this in the HTML; when we read it raw, there is no token. */
const TOKEN_PLACEHOLDER = '__AFK_WEB_TOKEN__';

let cachedToken: string | null = null;

/** Evict the in-memory token cache (e.g. after a 401 response). */
function clearTokenCache(): void {
  cachedToken = null;
  try {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // sessionStorage may be unavailable in some contexts
  }
}

/** Read the bearer token, preferring the meta tag, falling back to storage. */
export function getToken(): string {
  if (cachedToken) return cachedToken;

  const meta = document.querySelector<HTMLMetaElement>('meta[name="afk-token"]');
  const metaValue = meta?.content;

  if (metaValue && metaValue !== TOKEN_PLACEHOLDER) {
    cachedToken = metaValue;
    try {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, metaValue);
    } catch {
      // sessionStorage may be unavailable in some contexts
    }
    // Scrub the token from the URL bar if present
    scrubTokenFromUrl();
    return metaValue;
  }

  // Fallback: cookie-authenticated refresh, token in sessionStorage
  try {
    const stored = sessionStorage.getItem(TOKEN_STORAGE_KEY);
    if (stored) {
      cachedToken = stored;
      return stored;
    }
  } catch {
    // sessionStorage unavailable
  }

  return '';
}

function scrubTokenFromUrl(): void {
  const url = new URL(window.location.href);
  if (url.searchParams.has('token') || url.searchParams.has('k')) {
    url.searchParams.delete('token');
    url.searchParams.delete('k');
    window.history.replaceState({}, '', url.toString());
  }
}

/**
 * Default ceiling for one API request. Generous enough for session creation
 * (which can start MCP servers) yet short enough that nothing waits forever.
 */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Ceiling for POST /commands. The server holds that request open while a
 * choice dialog is pending (its broker gives up after 120 s) and while a
 * command reports progress (e.g. /compact); its own 15 s idle watchdog ends a
 * silent hang. This cap only guarantees the composer is released even if the
 * server never answers at all.
 */
export const COMMAND_TIMEOUT_MS = 300_000;

/** The timeout a request gets when the caller does not pass `timeoutMs`. */
export function defaultTimeoutFor(path: string, method = 'GET'): number {
  return method.toUpperCase() === 'POST' && /\/api\/sessions\/[^/]+\/commands(?:\?|$)/.test(path)
    ? COMMAND_TIMEOUT_MS
    : DEFAULT_TIMEOUT_MS;
}

export interface ApiFetchOptions extends RequestInit {
  /**
   * Abort the request with `RequestTimeoutError` after this many ms.
   * `0` disables the timer. Defaults to `defaultTimeoutFor(path)`. The event
   * stream does not go through `apiFetch`, so it is never subject to this.
   */
  timeoutMs?: number;
}

/** Same envelope the server sends, for requests refused here after a 401. */
const AUTH_REJECTED_BODY = JSON.stringify({ error: 'unauthorized', message: 'missing or invalid bearer token' });

/** Fetch wrapper that attaches auth + sets JSON content type for bodies. */
export async function apiFetch<T>(
  path: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  // See auth-latch.ts: a page whose token was rejected must stop asking.
  if (isAuthRejected()) throw new ApiError(401, AUTH_REJECTED_BODY);
  const { timeoutMs = defaultTimeoutFor(path, options.method), ...init } = options;
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  // Our own controller carries both the caller's abort and the timeout, so a
  // timeout can be told apart from a deliberate cancel.
  const controller = new AbortController();
  const callerSignal = init.signal ?? undefined;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) controller.abort(callerSignal.reason);
  else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
    : undefined;

  try {
    let res: Response;
    try {
      res = await fetch(path, { ...init, headers, signal: controller.signal });
    } catch (err) {
      if (timedOut) throw new RequestTimeoutError(timeoutMs);
      if (controller.signal.aborted) throw abortError();
      throw new NetworkError(err);
    }
    if (!res.ok) {
      // The token is dead for the life of this page: drop it and stop all polling.
      if (res.status === 401) { clearTokenCache(); markAuthRejected(); }
      const text = await res.text().catch(() => res.statusText);
      // Try to parse JSON body for structured error fields.
      let body: Record<string, unknown> | undefined;
      try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* raw text */ }
      throw new ApiError(res.status, text, body, parseRetryAfter(res.headers.get('Retry-After')));
    }
    try {
      return await (res.json() as Promise<T>);
    } catch (err) {
      if (timedOut) throw new RequestTimeoutError(timeoutMs);
      if (controller.signal.aborted) throw abortError();
      throw err;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

function abortError(): Error {
  const err = new Error('The request was cancelled.');
  err.name = 'AbortError';
  return err;
}

/** `Retry-After` is either delta-seconds or an HTTP date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** First line of readable server prose, or undefined for JSON/HTML/empty. */
function proseOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || /^[[{<]/.test(text)) return undefined;
  return text.split('\n')[0]!.slice(0, 240);
}

/**
 * A non-2xx response. `message` is human-readable (the server's `message`
 * field, else a status line), never the raw body; `rawBody` keeps the text.
 * For wording aimed at users, prefer `describeFailure` in describe-failure.ts.
 */
export class ApiError extends Error {
  /** Parsed JSON body from the error response, if available. */
  readonly body: Record<string, unknown> | undefined;
  /**
   * The response body as received — unfiltered server text.
   * Do not display this directly; pass the error to `describeFailure()` instead.
   */
  readonly rawBody: string;
  /** From the `Retry-After` header, when present. */
  readonly retryAfterMs: number | undefined;

  constructor(
    public readonly status: number,
    message: string,
    body?: Record<string, unknown>,
    retryAfterMs?: number,
  ) {
    let parsed = body;
    if (parsed === undefined) {
      try {
        const candidate: unknown = JSON.parse(message);
        if (candidate && typeof candidate === 'object') parsed = candidate as Record<string, unknown>;
      } catch { /* raw text */ }
    }
    super(proseOf(parsed?.['message']) ?? proseOf(parsed ? undefined : message) ?? `Request failed (${status})`);
    this.name = 'ApiError';
    this.body = parsed;
    this.rawBody = message;
    this.retryAfterMs = retryAfterMs;
  }

  /** The server's error code (`session_busy`, ...), when the body has one. */
  get code(): string | undefined {
    const code = this.body?.['error'];
    return typeof code === 'string' ? code : undefined;
  }
}

/** The request did not get an answer within its timeout. */
export class RequestTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`No answer from the server within ${Math.round(timeoutMs / 1000)} s`);
    this.name = 'RequestTimeoutError';
  }
}

/** The request never reached the server (server down, connection refused). */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('Could not reach the server');
    this.name = 'NetworkError';
    (this as { cause?: unknown }).cause = cause;
  }
}
