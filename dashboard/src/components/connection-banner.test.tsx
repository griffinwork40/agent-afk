import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConnectionBanner, GRACE_MS, RECONNECTED_MS } from './connection-banner';
import { IDLE_STREAM_HEALTH, publishStreamHealth, type StreamHealth } from '@/hooks/stream-health';
import { IDLE_SESSIONS_HEALTH, publishSessionsHealth, type SessionsHealth } from '@/hooks/sessions-health';

const streamRetry = vi.fn();
const listRefresh = vi.fn();
function streamDown(patch: Partial<StreamHealth> = {}) {
  act(() => publishStreamHealth({ ...IDLE_STREAM_HEALTH, sessionId: 's1', status: 'reconnecting', attempt: 2,
    nextRetryAt: Date.now() + 4_000, downSince: Date.now(), reason: { kind: 'network' }, retryNow: streamRetry, ...patch }));
}
function streamUp() {
  act(() => publishStreamHealth({ ...IDLE_STREAM_HEALTH, sessionId: 's1', status: 'open', retryNow: streamRetry }));
}
function listDown(patch: Partial<SessionsHealth> = {}) {
  act(() => publishSessionsHealth({ ...IDLE_SESSIONS_HEALTH, loaded: true, shownSeq: 1, failure: { kind: 'network' },
    downSince: Date.now(), attempt: 1, nextRetryAt: Date.now() + 2_000, refresh: listRefresh, ...patch }));
}
function listUp() {
  act(() => publishSessionsHealth({ ...IDLE_SESSIONS_HEALTH, loaded: true, shownSeq: 2, refresh: listRefresh }));
}
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  streamRetry.mockReset(); listRefresh.mockReset();
  publishStreamHealth(IDLE_STREAM_HEALTH);
  publishSessionsHealth(IDLE_SESSIONS_HEALTH);
});
afterEach(() => vi.useRealTimers());

it('stays hidden during the grace period, then says the server cannot be reached with a countdown', () => {
  render(<ConnectionBanner />);
  streamDown();
  expect(screen.queryByTestId('connection-banner')).toBeNull();
  advance(GRACE_MS - 500);
  expect(screen.queryByTestId('connection-banner')).toBeNull();
  advance(500);
  expect(screen.getByTestId('connection-banner').textContent).toContain('Cannot reach the afk server.');
  expect(screen.getByTestId('connection-retry').textContent).toBe('Retrying in 2 s (attempt 2)');
  act(() => screen.getByRole('button', { name: 'Retry now' }).click());
  expect(streamRetry).toHaveBeenCalledTimes(1);
  expect(listRefresh).not.toHaveBeenCalled(); // the list is healthy: nothing to retry there
});

it('never shows anything for a sub-second reconnect', () => {
  render(<ConnectionBanner />);
  streamDown();
  advance(800);
  streamUp();
  advance(RECONNECTED_MS + GRACE_MS);
  expect(screen.queryByTestId('connection-banner')).toBeNull();
});

it('shows ONE banner when both the stream and the session list are failing, and clears on recovery', () => {
  render(<ConnectionBanner />);
  listDown();
  streamDown();
  advance(GRACE_MS);
  expect(screen.getAllByTestId('connection-banner')).toHaveLength(1);
  expect(screen.getAllByText('Cannot reach the afk server.')).toHaveLength(1);
  // Soonest retry of the two sources drives the countdown.
  expect(screen.getByTestId('connection-retry').textContent).toContain('Retrying');
  streamUp();
  // The list was still failing; the stream recovering nudges it to refresh now.
  expect(listRefresh).toHaveBeenCalled();
  expect(screen.getByTestId('connection-banner').textContent).toContain('Cannot reach');
  listUp();
  expect(screen.getByTestId('connection-banner').textContent).toContain('Reconnected');
  advance(RECONNECTED_MS);
  expect(screen.queryByTestId('connection-banner')).toBeNull();
});

it('appears for a failing session-list poll alone (no session open)', () => {
  render(<ConnectionBanner />);
  listDown();
  advance(GRACE_MS);
  expect(screen.getByTestId('connection-banner').textContent).toContain('Cannot reach the afk server.');
});

it('explains rate limiting with the server message and retry time', () => {
  render(<ConnectionBanner />);
  streamDown({ reason: { kind: 'rate-limited', status: 429, message: 'Too many requests.' }, nextRetryAt: Date.now() + 30_000, attempt: 1 });
  advance(GRACE_MS);
  const text = screen.getByTestId('connection-banner').textContent!;
  expect(text).toContain('rate limiting');
  expect(text).toContain('Too many requests.');
  expect(screen.getByTestId('connection-retry').textContent).toBe('Retrying in 28 s (attempt 1)');
});

it('tells the user what to do when not authorised, without waiting for the grace period', () => {
  render(<ConnectionBanner />);
  listDown({ failure: { kind: 'unauthorized', status: 401 } });
  const text = screen.getByTestId('connection-banner').textContent!;
  expect(text).toContain('Not authorised.');
  expect(text).toContain('URL that afk web printed in your terminal');
});

it('shows a stream fault until dismissed', () => {
  const dismiss = vi.fn();
  render(<ConnectionBanner />);
  act(() => publishStreamHealth({ ...IDLE_STREAM_HEALTH, sessionId: 's1', status: 'open', fault: 'tail failed', dismissFault: dismiss }));
  expect(screen.getByTestId('stream-fault').textContent).toBe('tail failed');
  act(() => screen.getByRole('button', { name: 'Dismiss' }).click());
  expect(dismiss).toHaveBeenCalled();
});
