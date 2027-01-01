/**
 * Which chats are working right now, including the ones not on screen.
 *
 * The open chat reports its own turns over its event stream. For every other
 * chat the server's session list is the only witness (`busy`), and it is
 * polled, so it lags. Two rules keep the sidebar honest in that gap:
 *
 * - a chat that was working when the user left it keeps saying so until a
 *   list REQUESTED AFTER that moment says otherwise;
 * - while another chat is working or has messages queued, the list is asked
 *   for more often, so "Running" does not outlive the turn by much.
 *
 * A queued message in a chat that the list reports idle is sent then. The
 * server still decides: it refuses a prompt while a turn is running.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionSummary } from '@/types/api';
import { getStartedSessionsSeq, useSessionsHealth } from './sessions-health';

export const BACKGROUND_REFRESH_MS = 3_000;

interface ChatActivityOptions {
  sessions: readonly SessionSummary[];
  selectedSessionId: string | null;
  /** The open chat's own state, from its stream. */
  selectedBusy: boolean;
  /** Chats with a queued message that may go out on its own. */
  sendable: ReadonlySet<string>;
  /** Try to send the next queued message of an idle chat. */
  reconcile: (sessionId: string) => void;
}

export function useChatActivity({ sessions, selectedSessionId, selectedBusy, sendable, reconcile }: ChatActivityOptions): ReadonlySet<string> {
  const { shownSeq, failure, refresh } = useSessionsHealth();
  /** Chats left mid-turn → the newest list request already started by then. */
  const [leftBusy, setLeftBusy] = useState<ReadonlyMap<string, number>>(new Map());
  const open = useRef({ id: selectedSessionId, busy: selectedBusy });

  useEffect(() => {
    const previous = open.current;
    if (previous.id !== selectedSessionId) {
      if (previous.id && previous.busy) {
        const { id } = previous;
        setLeftBusy((map) => new Map(map).set(id, getStartedSessionsSeq()));
        refresh();
      }
      // The new chat's own state is not known until its stream replays.
      open.current = { id: selectedSessionId, busy: false };
      return;
    }
    // The list still shows the turn that just ended; it also learns here if it failed.
    if (previous.busy && !selectedBusy) refresh();
    open.current = { id: selectedSessionId, busy: selectedBusy };
  }, [selectedSessionId, selectedBusy, refresh]);

  useEffect(() => {
    setLeftBusy((map) => {
      const next = new Map([...map].filter(([, seq]) => seq >= shownSeq));
      return next.size === map.size ? map : next;
    });
  }, [shownSeq]);

  const busy = useMemo(() => {
    const ids = new Set<string>();
    for (const s of sessions) {
      if (s.id !== selectedSessionId && (s.busy || leftBusy.has(s.id))) ids.add(s.id);
    }
    if (selectedSessionId && selectedBusy) ids.add(selectedSessionId);
    return ids;
  }, [sessions, selectedSessionId, selectedBusy, leftBusy]);

  // Once per list: hand queued messages to the chats it reports idle.
  const latest = useRef({ sessions, busy, sendable, reconcile });
  latest.current = { sessions, busy, sendable, reconcile };
  useEffect(() => {
    const now = latest.current;
    for (const s of now.sessions) {
      if (s.mode === 'live' && !s.busy && !now.busy.has(s.id) && now.sendable.has(s.id)) now.reconcile(s.id);
    }
  }, [shownSeq]);

  // A failing list has its own backoff (and stops for good on 401): stay out of it.
  const watch = failure === null
    && sessions.some((s) => s.id !== selectedSessionId && (busy.has(s.id) || (s.mode === 'live' && sendable.has(s.id))));
  useEffect(() => {
    if (!watch) return;
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, BACKGROUND_REFRESH_MS);
    return () => clearInterval(timer);
  }, [watch, refresh]);

  return busy;
}
