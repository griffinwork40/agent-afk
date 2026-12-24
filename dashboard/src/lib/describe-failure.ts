/**
 * Turn any value thrown by a request into something a person can read.
 *
 * Contract: `describeFailure` never returns raw JSON, HTML or a stack trace in
 * `message`. Known server codes get fixed wording; unknown codes fall back to
 * the server's own `message` (when it looks like prose), then to a generic line
 * keyed on the HTTP status. A deliberate abort comes back with `aborted: true`
 * so callers can stay silent; a timeout is NOT an abort (it is reported).
 * Tolerates both error shapes the server has used: `{ error, message }` with
 * optional `hint`, `retryAfterMs`, `suggestion`, `reason`, and older bodies
 * that carry only `error` or plain text.
 */

import type { ApiError, RequestTimeoutError } from './api';

// Invariant: recognise errors by shape, not `instanceof`. Tests replace
// '@/lib/api' with stub classes, and a stale bundle may hold a second copy of
// the module; neither must turn a described failure into a TypeError.
function isTimeout(err: unknown): err is RequestTimeoutError {
  return err instanceof Error && err.name === 'RequestTimeoutError';
}

function isApiError(err: unknown): err is ApiError {
  return err instanceof Error && typeof (err as { status?: unknown }).status === 'number';
}

export interface FailureDescription {
  /** One or two short sentences for the user. Never raw JSON. */
  message: string;
  /** Server error code (`session_busy`, ...) or a client code (`network`, `timeout`, `aborted`). */
  code: string;
  /** HTTP status when the server answered. */
  status?: number;
  /** True when trying the same request again later may succeed. */
  retryable: boolean;
  /** How long to wait before retrying, when the server (or the code) says. */
  retryAfterMs?: number;
  /** Optional next step for the user. */
  hint?: string;
  /** True for a deliberate cancel (AbortController); callers should not report it. */
  aborted: boolean;
}

export interface DescribeOptions {
  /** The slash token being run, for `unknown_command` wording (e.g. "/nope"). */
  command?: string;
}

const MAX_MESSAGE = 240;

/** True for an AbortController cancellation (not a timeout). */
export function isAbortError(err: unknown): boolean {
  if (isTimeout(err)) return false;
  return (
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
  );
}

/** Keep server prose; drop anything that looks like JSON, HTML or a stack. */
export function readableText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^[[{]/.test(text)) return undefined;
  if (/<\/?[a-z][^>]*>/i.test(text)) return undefined;
  if (/\n\s+at\s/.test(text)) return undefined;
  const firstLine = text.split('\n')[0]!.trim();
  return firstLine.length > MAX_MESSAGE ? `${firstLine.slice(0, MAX_MESSAGE - 1)}…` : firstLine;
}

function str(body: Record<string, unknown> | undefined, key: string): string | undefined {
  const v = body?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function num(body: Record<string, unknown> | undefined, key: string): number | undefined {
  const v = body?.[key];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function seconds(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  return s === 1 ? '1 second' : `${s} seconds`;
}

function looksLikeNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TypeError' || err.name === 'NetworkError') return true;
  return /failed to fetch|networkerror|load failed|network request failed|ECONNREFUSED/i.test(err.message);
}

function describeApiError(err: ApiError, opts: DescribeOptions): FailureDescription {
  const body = err.body;
  const status = err.status;
  const code = str(body, 'error') ?? `http_${status}`;
  const serverText = readableText(str(body, 'message'));
  const hint = readableText(str(body, 'hint'));
  const retryAfterMs = num(body, 'retryAfterMs') ?? (typeof err.retryAfterMs === 'number' ? err.retryAfterMs : undefined);
  const base = { code, status, hint, aborted: false } as const;

  // Older servers: an oversized body surfaced as a 500 "request body too large".
  if (code === 'payload_too_large' || status === 413 || (status >= 500 && /too large/i.test(serverText ?? ''))) {
    return { ...base, code: 'payload_too_large', message: 'The message is too large to send. Shorten it and try again.', retryable: false };
  }

  switch (code) {
    case 'session_busy':
      return {
        ...base,
        message: 'The session is still busy with a turn. Wait for it to finish, or stop it first.',
        retryable: true,
        retryAfterMs: retryAfterMs ?? 1000,
      };
    case 'unknown_command': {
      const suggestion = str(body, 'suggestion');
      const name = opts.command ? `Unknown command ${opts.command}.` : 'Unknown command.';
      return { ...base, message: suggestion ? `${name} Did you mean ${suggestion}?` : name, retryable: false };
    }
    case 'command_gated':
      return {
        ...base,
        message: readableText(str(body, 'reason')) ?? serverText ?? 'This command is not available in the browser.',
        retryable: false,
      };
    case 'rate_limited':
      return {
        ...base,
        message: retryAfterMs !== undefined
          ? `Too many requests. Try again in ${seconds(retryAfterMs)}.`
          : 'Too many requests. Wait a moment and try again.',
        retryable: true,
        retryAfterMs: retryAfterMs ?? 2000,
      };
    case 'unauthorized':
      return unauthorized(base);
    case 'session_not_owned':
      return {
        ...base,
        message: 'This session is owned by another afk process and cannot be driven from this page.',
        retryable: false,
      };
    case 'session_not_found':
      return { ...base, message: 'This session no longer exists. Pick another one from the sidebar.', retryable: false };
    case 'internal':
      return internal(base, serverText);
    default:
      break;
  }

  if (status === 401) return unauthorized(base);
  if (status === 429) {
    return {
      ...base,
      message: retryAfterMs !== undefined
        ? `Too many requests. Try again in ${seconds(retryAfterMs)}.`
        : 'Too many requests. Wait a moment and try again.',
      retryable: true,
      retryAfterMs: retryAfterMs ?? 2000,
    };
  }
  if (status === 409) {
    return { ...base, message: serverText ?? 'The session is busy. Try again in a moment.', retryable: true, retryAfterMs: retryAfterMs ?? 1000 };
  }
  if (serverText) return { ...base, message: serverText, retryable: status >= 500, retryAfterMs };
  if (status >= 500) return internal(base, undefined);
  return { ...base, message: `The server refused the request (${status}).`, retryable: false };
}

function unauthorized(base: { code: string; status?: number; hint?: string; aborted: false }): FailureDescription {
  return {
    ...base,
    message: 'Not signed in: the access token is missing or no longer valid.',
    hint: base.hint ?? 'Open the link printed by `afk web` in your terminal again.',
    retryable: false,
  };
}

function internal(
  base: { code: string; status?: number; hint?: string; aborted: false },
  serverText: string | undefined,
): FailureDescription {
  return {
    ...base,
    message: serverText && serverText.toLowerCase() !== 'internal'
      ? serverText
      : `The server hit an internal error${base.status ? ` (${base.status})` : ''}.`,
    hint: base.hint ?? 'Check the terminal running afk web for details.',
    retryable: true,
  };
}

/** Describe any thrown value from a request. See the module contract. */
export function describeFailure(err: unknown, opts: DescribeOptions = {}): FailureDescription {
  if (isTimeout(err)) {
    return {
      message: `The server did not answer within ${seconds(err.timeoutMs ?? 0)}.`,
      code: 'timeout',
      retryable: true,
      hint: 'Check that afk web is still running in your terminal.',
      aborted: false,
    };
  }
  if (isAbortError(err)) {
    return { message: 'Request cancelled.', code: 'aborted', retryable: false, aborted: true };
  }
  if (isApiError(err)) return describeApiError(err, opts);
  if (looksLikeNetworkFailure(err)) {
    return {
      message: 'Could not reach the afk server.',
      code: 'network',
      retryable: true,
      retryAfterMs: 2000,
      hint: 'Check that afk web is still running in your terminal.',
      aborted: false,
    };
  }
  const text = err instanceof Error ? readableText(err.message) : readableText(err);
  return { message: text ?? 'Something went wrong.', code: 'unknown', retryable: false, aborted: false };
}

/** `"<prefix>: <message> <hint>"` as one line, for toasts and inline errors. */
export function failureText(desc: FailureDescription, prefix?: string): string {
  const body = desc.hint ? `${desc.message} ${desc.hint}` : desc.message;
  return prefix ? `${prefix}: ${body}` : body;
}
