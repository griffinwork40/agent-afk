/**
 * One connection-state banner for the whole dashboard.
 *
 * Contract: it merges two sources, the selected session's stream
 * (`useStreamHealth`) and the session-list poll (`useSessionsHealth`), into
 * ONE outage, so a stopped server shows a single banner, never two.
 *
 *   healthy ──failure──▶ pending (grace) ──GRACE_MS──▶ shown
 *   pending ──recovered──▶ healthy (nothing was ever shown: no flicker)
 *   shown ──recovered──▶ reconnected ──RECONNECTED_MS──▶ healthy
 *
 * Permanent auth failures (401/403) skip the grace and stay until reload.
 * Bad/unknown session ids are not an outage: the session pane explains those.
 */

import { useEffect, useRef, useState } from 'react';
import { useSessionsHealth } from '@/hooks/sessions-health';
import { useStreamHealth, type StreamFailure } from '@/hooks/stream-health';

/** Outages shorter than this never show a banner (fast reloads, sub-second reconnects). */
export const GRACE_MS = 2_000;
/** How long "Reconnected" stays up after an outage that was visible. */
export const RECONNECTED_MS = 2_500;
const TICK_MS = 500;

type RetryableOutage = { kind: 'rate-limited' | 'unavailable' | 'network'; since: number; nextRetryAt: number | null; attempt: number; status?: number; message?: string };
type Outage = { kind: 'unauthorized'; message?: string } | RetryableOutage;

/** Plain-words description of a failure (no countdown). */
export function describeFailure(reason: StreamFailure): string {
  switch (reason.kind) {
    case 'network': return 'Cannot reach the afk server.';
    case 'rate-limited': return 'The afk server is rate limiting requests.';
    case 'unavailable': return `The afk server is temporarily unavailable${reason.status ? ` (HTTP ${reason.status})` : ''}.`;
    case 'unauthorized':
    case 'forbidden': return 'This page is not authorised to talk to the afk server.';
    case 'not-found': return 'Session not found.';
    case 'bad-request': return 'This session link is not valid.';
  }
}

const RANK = { network: 3, unavailable: 2, 'rate-limited': 1 } as const;

function useOutage(): { outage: Outage | null; retryNow: () => void } {
  const stream = useStreamHealth();
  const list = useSessionsHealth();
  const retryNow = (): void => { stream.retryNow(); if (list.failure) list.refresh(); };

  const sources: { reason: StreamFailure; since: number; nextRetryAt: number | null; attempt: number }[] = [];
  const streamReason = stream.sessionId ? stream.reason : null;
  if (streamReason && stream.status !== 'open') {
    sources.push({ reason: streamReason, since: stream.downSince ?? Date.now(), nextRetryAt: stream.nextRetryAt, attempt: stream.attempt });
  }
  if (list.failure) {
    sources.push({ reason: list.failure, since: list.downSince ?? Date.now(), nextRetryAt: list.nextRetryAt, attempt: list.attempt });
  }
  const auth = sources.find((s) => s.reason.kind === 'unauthorized' || s.reason.kind === 'forbidden');
  if (auth) return { outage: { kind: 'unauthorized', message: auth.reason.message }, retryNow };

  let best: RetryableOutage | null = null;
  for (const s of sources) {
    const kind = s.reason.kind;
    if (kind !== 'network' && kind !== 'unavailable' && kind !== 'rate-limited') continue;
    if (!best) {
      best = { kind, since: s.since, nextRetryAt: s.nextRetryAt, attempt: s.attempt, status: s.reason.status, message: s.reason.message };
      continue;
    }
    // Merge: the strongest kind names the outage, earliest start, soonest retry.
    const nextRetryAt: number | null = best.nextRetryAt === null ? s.nextRetryAt
      : s.nextRetryAt === null ? best.nextRetryAt : Math.min(best.nextRetryAt, s.nextRetryAt);
    const stronger: boolean = RANK[kind] > RANK[best.kind];
    best = {
      kind: stronger ? kind : best.kind,
      since: Math.min(best.since, s.since),
      nextRetryAt,
      attempt: Math.max(best.attempt, s.attempt),
      status: stronger ? s.reason.status : best.status,
      message: stronger ? s.reason.message : best.message,
    };
  }
  return { outage: best, retryNow };
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

export function ConnectionBanner() {
  const { outage, retryNow } = useOutage();
  const stream = useStreamHealth();
  const list = useSessionsHealth();
  const [reconnectedUntil, setReconnectedUntil] = useState<number | null>(null);
  const shownRef = useRef(false);
  // useNow ticks every 500 ms for the countdown; skip for auth-only outages
  // (permanent — no countdown or retry timer is ever shown for them).
  const retryableOutage = outage !== null && outage.kind !== 'unauthorized';
  const now = useNow(retryableOutage || reconnectedUntil !== null);

  const visible = outage !== null && (outage.kind === 'unauthorized' || now - outage.since >= GRACE_MS);

  // Recovery nudge: when one source comes back, the other is probably back
  // too; retry it now instead of waiting out its backoff (up to 15 s).
  const streamOpen = stream.status === 'open';
  const listOk = list.loaded && list.failure === null;
  const streamWaiting = stream.reason !== null && stream.nextRetryAt !== null;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: fire only when streamOpen flips
  useEffect(() => {
    if (streamOpen && list.failure) list.refresh();
  }, [streamOpen]); // eslint-disable-line react-hooks/exhaustive-deps -- intentional: fire only when streamOpen flips
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: fire only when listOk flips
  useEffect(() => {
    if (listOk && streamWaiting) stream.retryNow();
  }, [listOk]); // eslint-disable-line react-hooks/exhaustive-deps -- intentional: fire only when listOk flips

  useEffect(() => {
    if (visible) {
      shownRef.current = true;
      setReconnectedUntil(null);
    } else if (outage === null && shownRef.current) {
      shownRef.current = false;
      setReconnectedUntil(Date.now() + RECONNECTED_MS);
    }
  }, [visible, outage]);
  useEffect(() => {
    if (reconnectedUntil !== null && now >= reconnectedUntil) setReconnectedUntil(null);
  }, [now, reconnectedUntil]);

  if (visible && outage) {
    if (outage.kind === 'unauthorized') {
      return (
        <Bar tone="error">
          <span>
            <strong className="font-semibold">Not authorised.</strong>{' '}
            The afk server rejected this page&apos;s access token, usually because it was restarted. Reopen the dashboard using the URL that
            {' '}<code className="font-mono">afk web</code> printed in your terminal.
          </span>
        </Bar>
      );
    }
    const seconds = outage.nextRetryAt === null ? null : Math.max(0, Math.ceil((outage.nextRetryAt - now) / 1000));
    const headline = describeFailure({ kind: outage.kind, status: outage.status, message: outage.message });
    const detail = outage.kind === 'network'
      ? 'Check that afk web is still running in your terminal.'
      : outage.message;
    return (
      <Bar tone="warn">
        <span>
          <strong className="font-semibold">{headline}</strong>
          {detail ? <> {detail}</> : null}{' '}
          <span className="whitespace-nowrap text-foreground/70" data-testid="connection-retry">
            {seconds === null || seconds === 0 ? 'Retrying…' : `Retrying in ${seconds} s`}
            {outage.attempt > 0 ? ` (attempt ${outage.attempt})` : ''}
          </span>
        </span>
        <button type="button" onClick={retryNow}
          className="shrink-0 rounded-md border border-current/30 px-2.5 py-1 text-xs font-medium hover:bg-foreground/5">
          Retry now
        </button>
      </Bar>
    );
  }
  if (reconnectedUntil !== null) {
    return <Bar tone="ok"><span>Reconnected to the afk server.</span></Bar>;
  }
  if (stream.fault && stream.sessionId) {
    return (
      <Bar tone="error">
        <span>
          <strong className="font-semibold">The server hit an error while streaming this session.</strong>{' '}
          <span data-testid="stream-fault">{stream.fault}</span>
        </span>
        <button type="button" onClick={stream.dismissFault}
          className="shrink-0 rounded-md border border-current/30 px-2.5 py-1 text-xs font-medium hover:bg-foreground/5">
          Dismiss
        </button>
      </Bar>
    );
  }
  return null;
}

const TONES = {
  warn: 'border-status-blocked/40 bg-status-blocked/10 text-foreground',
  error: 'border-red-600/40 bg-red-600/10 text-foreground',
  ok: 'border-status-running/40 bg-status-running/10 text-foreground',
} as const;

function Bar({ tone, children }: { tone: keyof typeof TONES; children: React.ReactNode }) {
  return (
    <div role={tone === 'ok' ? 'status' : 'alert'} data-testid="connection-banner" data-tone={tone}
      className={`flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-sm ${TONES[tone]}`}>
      {children}
    </div>
  );
}
