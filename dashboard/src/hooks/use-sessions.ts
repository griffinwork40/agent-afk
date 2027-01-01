import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { isAuthRejected, onAuthRejected } from '@/lib/auth-latch';
import type { SessionSummary, SessionsResponse } from '@/types/api';
import type { StreamFailure, StreamFailureKind } from './stream-health';
import { cancelSessionsFollowUp, IDLE_SESSIONS_HEALTH, nextSessionsSeq, publishSessionsHealth, type SessionsHealth } from './sessions-health';

const POLL_INTERVAL_MS = 10_000;
/** While the list poll is failing, retry sooner: 2 s doubling up to the poll interval. */
const FAILURE_BASE_MS = 2_000;

interface UseSessionsResult {
  sessions: SessionSummary[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

function classify(err: unknown): StreamFailure {
  const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : undefined;
  const body = (err as { body?: unknown })?.body;
  const message = typeof (body as { message?: unknown })?.message === 'string' ? (body as { message: string }).message : undefined;
  let kind: StreamFailureKind = 'network';
  if (status === 401) kind = 'unauthorized';
  else if (status === 403) kind = 'forbidden';
  else if (status === 429) kind = 'rate-limited';
  else if (status !== undefined) kind = 'unavailable';
  return { kind, status, message };
}

/** Upper bound matches MAX_RETRY_AFTER_MS in use-sse-stream.ts. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

function retryAfterFrom(err: unknown): number | undefined {
  const ms = ((err as { body?: { retryAfterMs?: unknown } })?.body)?.retryAfterMs;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) return Math.min(ms, MAX_RETRY_AFTER_MS);
  return undefined;
}

/**
 * Poll GET /api/sessions on an interval.
 *
 * Sessions are sorted: running/active first (by liveness), then by updatedAt
 * descending. The hook re-fetches every 10s (sooner while failing) and on
 * manual refresh().
 */
export function useSessions(): UseSessionsResult {
  const [sessions, setSessions] = useState<SessionSummary[]>([] as SessionSummary[]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const unmountedRef = useRef(false);
  const healthRef = useRef<SessionsHealth>(IDLE_SESSIONS_HEALTH);
  const fetchRef = useRef<() => Promise<void>>(async () => undefined);

  const update = useCallback((patch: Partial<SessionsHealth>) => {
    healthRef.current = { ...healthRef.current, ...patch, refresh: () => void fetchRef.current() };
    publishSessionsHealth(healthRef.current);
  }, []);

  const fetchSessions = useCallback(async () => {
    const seq = nextSessionsSeq();
    let delay = POLL_INTERVAL_MS;
    try {
      const data = await apiFetch<SessionsResponse>('/api/sessions');
      // A 200 that was already on its way when another request met the 401 must
      // not clear the "not authorised" state: nothing would poll to restore it.
      if (unmountedRef.current || isAuthRejected()) return;
      // A slower, older response must not overwrite a newer one.
      if (seq < healthRef.current.shownSeq) return;
      setSessions(sortSessions(data.sessions));
      setError(null);
      update({ loaded: true, shownSeq: seq, failure: null, downSince: null, attempt: 0, nextRetryAt: null });
    } catch (err) {
      if (unmountedRef.current) return;
      // Likewise a late network error or 429: the 401 is what the user must act on.
      if (isAuthRejected() && classify(err).kind !== 'unauthorized') return;
      setError(err instanceof Error ? err.message : 'Failed to fetch sessions');
      const attempt = healthRef.current.attempt + 1;
      delay = retryAfterFrom(err) ?? Math.min(FAILURE_BASE_MS * 2 ** (attempt - 1), POLL_INTERVAL_MS);
      const now = Date.now();
      update({ failure: classify(err), downSince: healthRef.current.downSince ?? now, attempt, nextRetryAt: isAuthRejected() ? null : now + delay });
    } finally {
      if (!unmountedRef.current) {
        setLoading(false);
        // One timer chain: any fetch (poll or manual refresh) reschedules the next poll.
        clearTimeout(timerRef.current);
        // A rejected token never recovers on this page (auth-latch.ts), so the chain ends.
        if (!isAuthRejected()) timerRef.current = setTimeout(() => void fetchRef.current(), delay);
      }
    }
  }, [update]);
  fetchRef.current = fetchSessions;

  useEffect(() => {
    unmountedRef.current = false;
    void fetchSessions();
    // Whichever request met the 401 first, publish it now: the connection
    // banner reads this hook's failure. The latched fetch makes no request.
    const unsubscribe = onAuthRejected(() => void fetchRef.current());
    return () => {
      unsubscribe();
      unmountedRef.current = true;
      clearTimeout(timerRef.current);
      cancelSessionsFollowUp();
      healthRef.current = IDLE_SESSIONS_HEALTH;
      publishSessionsHealth(IDLE_SESSIONS_HEALTH);
    };
  }, [fetchSessions]);

  return { sessions, loading, error, refresh: fetchSessions };
}

function sortSessions(sessions: SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    // Active sessions first
    const aActive = isActive(a) ? 1 : 0;
    const bActive = isActive(b) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    // Then by updatedAt descending
    const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return bTime - aTime;
  });
}

function isActive(s: SessionSummary): boolean {
  return s.mode === 'live' || s.alive === true;
}
