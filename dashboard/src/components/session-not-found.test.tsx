import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { SessionContent } from './session-content';
import { IDLE_SESSIONS_HEALTH, nextSessionsSeq, publishSessionsHealth } from '@/hooks/sessions-health';
import { IDLE_STREAM_HEALTH, publishStreamHealth } from '@/hooks/stream-health';

const totals = { costUsd: 0, durationMs: 0, turns: 0 } as never;
const other = { id: 'other', mode: 'live' as const };

function pane(props: { loading: boolean; sessions: typeof other[]; onNewSession?: () => void; onCloseSession?: () => void }) {
  return (
    <SessionContent {...props} selectedSession={props.sessions.find((s) => s.id === 'gone')}
      selectedSessionId="gone" items={[]} cmdItems={[]} totals={totals} status="open" turnActive={false} />
  );
}

beforeEach(() => {
  publishSessionsHealth(IDLE_SESSIONS_HEALTH);
  publishStreamHealth(IDLE_STREAM_HEALTH);
});

it('does not flash not-found (or the landing page) while the list is still loading, then shows it once loaded', () => {
  const seq = nextSessionsSeq(); // the first list request starts before the pane mounts
  const { rerender } = render(pane({ loading: true, sessions: [] }));
  expect(screen.queryByTestId('session-not-found')).toBeNull();
  expect(screen.queryByText('Your next idea starts here')).toBeNull();
  // A list requested BEFORE selection proves nothing about the selected id.
  act(() => publishSessionsHealth({ ...IDLE_SESSIONS_HEALTH, loaded: true, shownSeq: seq }));
  rerender(pane({ loading: false, sessions: [other] }));
  expect(screen.queryByTestId('session-not-found')).toBeNull();
  expect(screen.getByTestId('session-pending')).toBeTruthy();
  const later = nextSessionsSeq();
  act(() => publishSessionsHealth({ ...IDLE_SESSIONS_HEALTH, loaded: true, shownSeq: later }));
  expect(screen.getByTestId('session-not-found').textContent).toContain('ended when the server restarted');
});

it('offers a new chat and a way back to the list', () => {
  const onNewSession = vi.fn();
  const onCloseSession = vi.fn();
  render(pane({ loading: false, sessions: [other], onNewSession, onCloseSession }));
  act(() => publishSessionsHealth({ ...IDLE_SESSIONS_HEALTH, loaded: true, shownSeq: nextSessionsSeq() }));
  act(() => screen.getByRole('button', { name: 'New chat' }).click());
  act(() => screen.getByRole('button', { name: 'Back to sessions' }).click());
  expect(onNewSession).toHaveBeenCalledTimes(1);
  expect(onCloseSession).toHaveBeenCalledTimes(1);
});

it('says the link is not valid when the stream rejected the id with 400', () => {
  render(pane({ loading: true, sessions: [] }));
  act(() => publishStreamHealth({ ...IDLE_STREAM_HEALTH, sessionId: 'gone', status: 'closed',
    reason: { kind: 'bad-request', status: 400 } }));
  expect(screen.getByTestId('session-not-found').textContent).toContain('This session link is not valid');
});
