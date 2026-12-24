/**
 * Process-wide snapshot of the selected session's stream connection.
 *
 * Contract: `useSseStream` publishes here so UI outside the transcript path
 * (the connection banner, the session pane) can read attempt / retry time /
 * failure reason without threading new fields through `useTranscript`. Only
 * one stream is open at a time (the selected session), so last writer wins.
 */

import { useSyncExternalStore } from 'react';

/** Why the stream is not open. Permanent kinds stop retrying. */
export type StreamFailureKind =
  | 'network' // fetch threw or the response ended: server unreachable
  | 'rate-limited' // 429
  | 'unavailable' // 503 or another 5xx
  | 'unauthorized' // 401 (permanent)
  | 'forbidden' // 403 (permanent)
  | 'not-found' // 404 (permanent)
  | 'bad-request'; // 400, e.g. malformed session id (permanent)

export interface StreamFailure {
  kind: StreamFailureKind;
  status?: number;
  message?: string;
}

export interface StreamHealth {
  sessionId: string | null;
  status: string;
  /** Consecutive failed attempts since the last successful open. */
  attempt: number;
  /** Epoch ms of the scheduled reconnect, or null when none is pending. */
  nextRetryAt: number | null;
  /** Epoch ms of the first failure in the current outage, or null when healthy. */
  downSince: number | null;
  reason: StreamFailure | null;
  /** Message from an in-band server stream fault frame, until dismissed. */
  fault: string | null;
  retryNow: () => void;
  dismissFault: () => void;
}

const noop = (): void => undefined;

export const IDLE_STREAM_HEALTH: StreamHealth = {
  sessionId: null, status: 'connecting', attempt: 0, nextRetryAt: null, downSince: null,
  reason: null, fault: null, retryNow: noop, dismissFault: noop,
};

let current: StreamHealth = IDLE_STREAM_HEALTH;
const listeners = new Set<() => void>();

export function publishStreamHealth(next: StreamHealth): void {
  current = next;
  for (const listener of listeners) listener();
}

export function getStreamHealth(): StreamHealth {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Subscribe a component to the selected session's stream health. */
export function useStreamHealth(): StreamHealth {
  return useSyncExternalStore(subscribe, getStreamHealth, getStreamHealth);
}

/** Permanent failures never reconnect on their own. */
export function isPermanentFailure(kind: StreamFailureKind): boolean {
  return kind === 'unauthorized' || kind === 'forbidden' || kind === 'not-found' || kind === 'bad-request';
}

/**
 * Server-requested wait from a 429/503 response: the `Retry-After` header
 * (delta seconds or HTTP date) or a JSON `retryAfterMs` body field. Returns
 * undefined when neither is present or parseable.
 */
export function parseRetryAfterMs(header: string | null | undefined, body: unknown, now = Date.now()): number | undefined {
  if (typeof body === 'object' && body !== null) {
    const ms = (body as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) return ms;
  }
  if (header) {
    const trimmed = header.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed) * 1000;
    const at = Date.parse(trimmed);
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }
  return undefined;
}

/** Cap a user-facing string to avoid displaying multi-kilobyte proxy HTML. */
export function capMessage(s: string, max = 200): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/**
 * Recognise an in-band stream fault frame. Old servers write `{ error: msg }`
 * (no id, no type, no record); newer ones `{ type: 'stream_error', message }`.
 */
export function streamFaultMessage(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const p = payload as { type?: unknown; message?: unknown; error?: unknown; record?: unknown };
  if (p.type === 'stream_error') {
    const msg = typeof p.message === 'string' && p.message ? p.message : 'The server reported a stream error';
    return capMessage(msg);
  }
  if (p.type === undefined && p.record === undefined && typeof p.error === 'string') return capMessage(p.error);
  return undefined;
}
