/**
 * React hook for the /api/sessions/:id/stream SSE endpoint.
 *
 * Invariant: uses fetch + ReadableStream instead of native EventSource so the
 * Authorization header can be set. EventSource only supports query-string auth,
 * which lands the token in logs, referrers, and screen shares. The cost is
 * manually implementing Last-Event-ID resume and exponential backoff here.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getToken } from '@/lib/api';
import { isAuthRejected, markAuthRejected } from '@/lib/auth-latch';
import { isLivePayload, type LiveClientEvent } from '@/types/live-wire';
import {
  IDLE_STREAM_HEALTH, capMessage, isPermanentFailure, parseRetryAfterMs, publishStreamHealth, streamFaultMessage,
  type StreamFailure, type StreamFailureKind,
} from './stream-health';
import { refreshSessionsNow } from './sessions-health';

export type StreamStatus = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'ended';

const MAX_BACKOFF_MS = 15_000;
const BASE_BACKOFF_MS = 500;
/** Upper bound on a server-requested Retry-After so a bad header cannot park the page. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

function failureKindFor(status: number): StreamFailureKind {
  switch (status) {
    case 400: return 'bad-request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not-found';
    case 429: return 'rate-limited';
    default: return status >= 500 ? 'unavailable' : status >= 400 ? 'unavailable' : 'network';
  }
}

async function readErrorBody(res: Response): Promise<unknown> {
  try {
    if (typeof res.text !== 'function') return undefined;
    const text = await res.text();
    try { return JSON.parse(text) as unknown; } catch { return text ? { message: text } : undefined; }
  } catch {
    return undefined;
  }
}

function bodyMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { message, hint } = body as { message?: unknown; hint?: unknown };
  const parts = [message, hint].filter((v): v is string => typeof v === 'string' && v.length > 0);
  const joined = parts.length ? parts.join(' ') : undefined;
  return joined !== undefined ? capMessage(joined) : undefined;
}

interface Health {
  attempt: number;
  nextRetryAt: number | null;
  downSince: number | null;
  reason: StreamFailure | null;
  fault: string | null;
}
const HEALTHY: Health = { attempt: 0, nextRetryAt: null, downSince: null, reason: null, fault: null };

// Inline SSE parsing — avoids importing from the server-side sse-protocol module.

interface ParsedSseEvent {
  id: string | undefined;
  data: string;
}

interface ParseSseChunkResult {
  events: ParsedSseEvent[];
  remainder: string;
}

function parseSseChunk(buffer: string): ParseSseChunkResult {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const rawFrames = normalized.split('\n\n');
  const remainder = rawFrames.pop() ?? '';

  const events: ParsedSseEvent[] = [];
  for (const rawFrame of rawFrames) {
    if (rawFrame.trim() === '') continue;
    let id: string | undefined;
    let data: string | undefined;
    for (const line of rawFrame.split('\n')) {
      if (line.startsWith('id: ')) {
        id = line.slice('id: '.length);
      } else if (line.startsWith('id:')) {
        id = line.slice('id:'.length).trimStart();
      } else if (line.startsWith('data: ')) {
        data = line.slice('data: '.length);
      } else if (line.startsWith('data:')) {
        data = line.slice('data:'.length).trimStart();
      }
      // Comment/keepalive lines starting with ':' are ignored.
    }
    if (data !== undefined) {
      events.push({ id, data });
    }
  }

  return { events, remainder };
}

function isSseEndFrame(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { end?: unknown }).end === true
  );
}

export interface UseSseStreamResult {
  /** Raw SSE payloads in arrival order. */
  events: unknown[];
  status: StreamStatus;
  error: string | null;
  generation: number;
  /** Consecutive failed connection attempts since the last successful open. */
  attempt: number;
  /** Epoch ms when the next reconnect fires, or null when none is scheduled. */
  nextRetryAt: number | null;
  /** Why the stream is not open (null while healthy). */
  reason: StreamFailure | null;
  /** Message from an in-band server stream fault frame, or null. */
  fault: string | null;
  /** Skip the backoff wait and reconnect immediately (no-op when not waiting). */
  retryNow: () => void;
}

/**
 * Connect to the SSE stream for a session.
 *
 * When sessionId changes the old connection is torn down and a new one opens.
 * Passing null disconnects without opening anything.
 */
export function useSseStream(
  sessionId: string | null,
  revision = 0,
  onReset?: () => void,
  onLive?: (event: LiveClientEvent) => void,
): UseSseStreamResult {
  const streamKey = `${sessionId ?? ''}:${revision}`;
  const [snapshot, setSnapshot] = useState<{ key: string; events: unknown[]; generation: number }>({ key: streamKey, events: [], generation: 0 });
  const onResetRef = useRef(onReset);
  onResetRef.current = onReset;
  // Invariant: live_* frames go ONLY to onLive, never into `events` — they
  // arrive at token rate and `events` is append-only for the session.
  const onLiveRef = useRef(onLive);
  onLiveRef.current = onLive;
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<Health>(HEALTHY);
  const retryNowRef = useRef<() => void>(() => undefined);
  const retryNow = useCallback(() => retryNowRef.current(), []);
  const dismissFault = useCallback(() => setHealth((h) => (h.fault === null ? h : { ...h, fault: null })), []);

  // Stable refs so the async loop always reads current values without
  // appearing as effect dependencies.
  const abortRef = useRef<AbortController | undefined>(undefined);
  const lastEventIdRef = useRef<string | undefined>(undefined);
  const attemptRef = useRef(0);

  useEffect(() => {
    // Local cancellation prevents an old reader/retry becoming live again
    // when a new effect opens the replacement stream after clear/navigation.
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    if (sessionId === null) {
      // No session selected — stay silent, don't mark as closed.
      setSnapshot({ key: streamKey, events: [], generation: 0 });
      setStatus('connecting');
      setError(null);
      setHealth(HEALTHY);
      return;
    }

    // Capture as a non-null string so the async closure sees the narrowed type.
    const sid: string = sessionId;

    // Reset state for the new session.
    setSnapshot({ key: streamKey, events: [], generation: 0 });
    setError(null);
    setHealth(HEALTHY);
    lastEventIdRef.current = undefined;
    attemptRef.current = 0;
    retryNowRef.current = () => {
      // Only meaningful while a backoff timer is pending.
      if (stopped || retryTimer === undefined) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      void connect();
    };

    /** Permanent failure: surface it and never reconnect. */
    function giveUp(failure: StreamFailure): void {
      stopped = true;
      setError(failure.kind);
      setStatus('closed');
      setHealth((h) => ({ ...h, nextRetryAt: null, downSince: h.downSince ?? Date.now(), reason: failure }));
    }

    async function connect(): Promise<void> {
      if (stopped) return;
      retryTimer = undefined;
      // Another request already met the 401: do not spend one more failed attempt.
      if (isAuthRejected()) { giveUp({ kind: 'unauthorized', status: 401 }); return; }
      setHealth((h) => (h.nextRetryAt === null ? h : { ...h, nextRetryAt: null }));
      let failure: StreamFailure = { kind: 'network' };
      let retryAfterMs: number | undefined;

      setStatus(attemptRef.current === 0 ? 'connecting' : 'reconnecting');
      // Ephemeral choices/progress cannot use the ledger cursor. A reconnect
      // invalidates the previous connection's sidebands; the server snapshots
      // currently pending choices to the new subscriber after attachment.
      if (attemptRef.current > 0) {
        setSnapshot((prev) => ({ ...prev, events: [...prev.events, { type: 'choice_stream_boundary' }] }));
        onLiveRef.current?.({ type: 'live_reset' });
      }

      let ended = false;
      const controller = new AbortController();
      abortRef.current = controller;

      const token = getToken();
      const headers: Record<string, string> = {};
      if (token) headers['authorization'] = `Bearer ${token}`;
      if (lastEventIdRef.current !== undefined) {
        headers['last-event-id'] = lastEventIdRef.current;
      }

      try {
        const res = await fetch(
          `/api/sessions/${encodeURIComponent(sid)}/stream`,
          { headers, signal: controller.signal },
        );

        if (stopped) return;
        if (!res.ok) {
          const body = await readErrorBody(res);
          if (stopped) return;
          const kind = failureKindFor(res.status);
          failure = { kind, status: res.status, message: bodyMessage(body) };
          // Permanent errors (400/401/403/404) — stop and surface, do not retry.
          if (isPermanentFailure(kind)) {
            giveUp(failure);
            if (kind === 'unauthorized') markAuthRejected();
            return;
          }
          if (res.status === 429 || res.status === 503) {
            retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), body);
          }
          throw new Error(`stream ${res.status}`);
        }
        if (res.body === null) throw new Error('stream: no body');

        attemptRef.current = 0;
        setStatus('open');
        setHealth((h) => ({ ...HEALTHY, fault: h.fault }));

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        outer: for (;;) {
          const { done, value } = await reader.read();
          // Guard: the effect may have been torn down while we were awaiting;
          // discard this frame rather than forwarding it to a new session.
          if (stopped) break;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { events: frames, remainder } = parseSseChunk(buffer);
          buffer = remainder;
          // One state update per network chunk, not per frame.
          let appended: unknown[] = [];
          const flushAppended = (): void => {
            if (appended.length === 0) return;
            const batch = appended;
            appended = [];
            setSnapshot((prev) => ({ ...prev, key: streamKey, events: [...prev.events, ...batch] }));
          };

          for (const frame of frames) {
            if (frame.id !== undefined) lastEventIdRef.current = frame.id;

            let payload: unknown;
            try {
              payload = JSON.parse(frame.data) as unknown;
            } catch {
              // A single malformed frame must not tear down the stream.
              continue;
            }

            // Invariant: the terminal frame is consumed here and NOT forwarded
            // to callers, matching the behaviour in the original sse-client.ts.
            if (isSseEndFrame(payload)) {
              flushAppended();
              ended = true;
              stopped = true;
              break outer;
            }

            if (typeof payload === 'object' && payload !== null &&
                (payload as { reset?: unknown }).reset === true) {
              // Reset is nonterminal; IDs are opaque and generation-qualified.
              lastEventIdRef.current = frame.id;
              appended = [];
              onResetRef.current?.();
              onLiveRef.current?.({ type: 'live_reset' });
              setSnapshot((prev) => ({ key: streamKey, events: [], generation: prev.generation + 1 }));
              continue;
            }
            if (isLivePayload(payload)) {
              onLiveRef.current?.(payload);
              continue;
            }
            // In-band server fault (old `{error}` or new `{type:'stream_error'}`):
            // surface it instead of dropping it; the server closes the stream
            // after writing one, and the normal reconnect path follows.
            const fault = streamFaultMessage(payload);
            if (fault !== undefined) {
              setHealth((h) => ({ ...h, fault }));
              continue;
            }
            appended.push(payload);
          }
          flushAppended();
        }
      } catch (err) {
        // Ignore AbortError (from stop/cleanup) — fall through to reconnect.
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        // Other errors fall through to reconnect.
      }

      // Contract: stopped is set by explicit stop (cleanup) OR by the
      // terminal frame above. Both paths skip the reconnect.
      if (stopped) {
        if (ended) {
          setStatus('ended');
          // A graceful server shutdown closes each session cleanly, so the
          // stream sees an ordinary end frame and never reconnects. Without
          // this the outage is only noticed by the next 10 s list poll.
          refreshSessionsNow();
        }
        return;
      }

      attemptRef.current += 1;
      // ±25% jitter prevents thundering-herd when multiple components reconnect.
      const jitter = 0.75 + Math.random() * 0.5;
      // Contract: a server-requested wait (429/503 Retry-After or body
      // retryAfterMs) replaces the exponential backoff for this attempt.
      const delay = retryAfterMs !== undefined
        ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS)
        : Math.min(BASE_BACKOFF_MS * 2 ** (attemptRef.current - 1), MAX_BACKOFF_MS) * jitter;
      const now = Date.now();
      const attempt = attemptRef.current;
      setStatus('reconnecting');
      setHealth((h) => ({ ...h, attempt, nextRetryAt: now + delay, downSince: h.downSince ?? now, reason: failure }));
      retryTimer = setTimeout(() => void connect(), delay);
    }

    void connect();

    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      retryNowRef.current = () => undefined;
      abortRef.current?.abort();
    };
  }, [sessionId, revision, streamKey]);

  // Publish for UI outside the transcript path (connection banner, session pane).
  useEffect(() => {
    publishStreamHealth({ sessionId, status, ...health, retryNow, dismissFault });
  }, [sessionId, status, health, retryNow, dismissFault]);
  useEffect(() => () => publishStreamHealth(IDLE_STREAM_HEALTH), []);

  return { events: snapshot.key === streamKey ? snapshot.events : [], status, error,
    generation: snapshot.key === streamKey ? snapshot.generation : 0, ...health, retryNow };
}
