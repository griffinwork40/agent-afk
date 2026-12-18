/**
 * Latest `attach_state` frame from the session stream (attached REPL sessions
 * only; undefined for every other session). The stream re-sends the current
 * state on (re)connect, so the newest frame is always authoritative.
 */
import { useMemo } from 'react';
import { isAttachStatePayload, type AttachStatePayload } from '@/types/attach-wire';

export function useAttachState(events: readonly unknown[]): AttachStatePayload | undefined {
  return useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (isAttachStatePayload(event)) return event;
    }
    return undefined;
  }, [events]);
}
