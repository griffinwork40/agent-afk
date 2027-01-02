import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@/types/api';
import { BACKGROUND_REFRESH_MS, useChatActivity } from './use-chat-activity';
import { IDLE_SESSIONS_HEALTH, nextSessionsSeq, publishSessionsHealth } from './sessions-health';

const refresh = vi.fn();
const reconcile = vi.fn();
const none = new Set<string>();
const chat = (id: string, busy?: boolean): SessionSummary => ({ id, mode: 'live', ...(busy === undefined ? {} : { busy }) });
/** A list response arrives; `seq` defaults to one requested just now. */
const listArrives = (seq = nextSessionsSeq(), failure: unknown = null) => act(() =>
  publishSessionsHealth({ ...IDLE_SESSIONS_HEALTH, loaded: true, shownSeq: seq, failure: failure as never, refresh }));

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); listArrives(); });
afterEach(() => { vi.useRealTimers(); publishSessionsHealth(IDLE_SESSIONS_HEALTH); });

const mount = (props: Partial<Parameters<typeof useChatActivity>[0]>) => renderHook(
  (p: Parameters<typeof useChatActivity>[0]) => useChatActivity(p),
  { initialProps: { sessions: [chat('a', false), chat('b', false)], selectedSessionId: 'a', selectedBusy: false, sendable: none, reconcile, ...props } },
);

it('keeps a chat "running" after the user leaves it, until a newer list says it stopped', () => {
  const sessions = [chat('a', false), chat('b', false)];
  const base = { sessions, sendable: none, reconcile };
  const inFlight = nextSessionsSeq(); // requested before the switch: proves nothing
  const { result, rerender } = mount({ selectedBusy: true });
  expect([...result.current]).toEqual(['a']);
  rerender({ ...base, selectedSessionId: 'b', selectedBusy: false });
  expect([...result.current]).toEqual(['a']);
  expect(refresh).toHaveBeenCalled();
  listArrives(inFlight);
  expect([...result.current]).toEqual(['a']);
  listArrives();
  expect([...result.current]).toEqual([]);
});

it('trusts the server for chats that are not open', () => {
  const { result } = mount({ sessions: [chat('a', false), chat('b', true)] });
  expect([...result.current]).toEqual(['b']);
});

it('sends queued messages of a chat the list reports idle, and never of a busy one', () => {
  mount({ sessions: [chat('a', false), chat('b', true)], sendable: new Set(['b']) });
  listArrives();
  expect(reconcile).not.toHaveBeenCalled();
  mount({ sessions: [chat('a', false), chat('b', false)], sendable: new Set(['b']) });
  listArrives();
  expect(reconcile).toHaveBeenCalledWith('b');
});

it('polls faster only while another chat needs watching, and never against a failing list', () => {
  const { unmount } = mount({});
  act(() => { vi.advanceTimersByTime(BACKGROUND_REFRESH_MS * 2); });
  expect(refresh).not.toHaveBeenCalled();
  unmount();
  mount({ sessions: [chat('a', false), chat('b', true)] });
  act(() => { vi.advanceTimersByTime(BACKGROUND_REFRESH_MS); });
  expect(refresh).toHaveBeenCalledTimes(1);
  listArrives(nextSessionsSeq(), { kind: 'unauthorized' });
  act(() => { vi.advanceTimersByTime(BACKGROUND_REFRESH_MS * 3); });
  expect(refresh).toHaveBeenCalledTimes(1);
});
