/**
 * Attach-state sideband for the stream route (extracted to keep
 * stream-route.ts small). For a session that is a live REPL in another
 * process, opening its stream connects the attach manager on demand (which
 * starts feeding the REPL's live turn into the LiveBroker) and forwards every
 * `attach_state` change as an id-less frame. Non-attachable sessions get no
 * frames at all.
 *
 * @module web-server/stream-route.attached
 */
import type { AttachManager } from './attach-manager.js';
import type { AttachStatePayload } from './shared/attach-wire.js';

export function subscribeAttached(
  manager: AttachManager,
  sessionId: string,
  write: (frame: AttachStatePayload) => void,
): { stop: () => void; resend: () => void } {
  let active = true;
  let attachable = false;
  const unsubscribe = manager.subscribeState(sessionId, (frame) => {
    if (active && attachable) write(frame);
  });
  void manager.ensure(sessionId).then((client) => {
    if (!active) return;
    if (client === undefined) {
      unsubscribe();
      return;
    }
    attachable = true;
    write(manager.statePayload(sessionId));
  }, () => unsubscribe());
  return {
    stop: () => {
      active = false;
      unsubscribe();
    },
    // A ledger reset makes the client drop every frame it holds; re-send state.
    resend: () => {
      if (active && attachable) write(manager.statePayload(sessionId));
    },
  };
}
