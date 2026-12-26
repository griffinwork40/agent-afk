import type { AgentSession } from '../../../agent/session.js';
import { setPresenceActivityPromptHead, setPresenceActivityTurnEnd } from '../../../agent/awareness/presence.activity.js';
import { setPresenceTurnState } from '../../../agent/awareness/presence.peer.js';
import { AUTO_RESUME_PREFIX } from './loop-iteration.injections.js';

/**
 * Start reporting a root REPL turn. Neither boundary waits for presence I/O.
 *
 * @param rawUserText  The text to publish as `activity.promptHead`. Pass
 *   `undefined` when the turn was not initiated by a typed user message (e.g. a
 *   model-initiated plan exit) so no synthetic harness text leaks into the
 *   presence file. The auto-resume sentinel is a special case of the same rule:
 *   auto-resume directives start with {@link AUTO_RESUME_PREFIX} and are also
 *   suppressed here.
 */
export function startPresenceTurn(
  session: Pick<AgentSession, 'sessionId' | 'waitForInitialization'>,
  rawUserText: string | undefined,
  stats: { totalTurns: number },
): () => void {
  const prompt =
    rawUserText === undefined || rawUserText.startsWith(AUTO_RESUME_PREFIX)
      ? undefined
      : rawUserText;
  // Pin the target now: reading the live getter later could follow /clear or /resume.
  const knownId = session.sessionId;
  let startedId: string | undefined;
  let endedAtTurn: number | undefined;

  function writeEnd(id: string, totalTurns: number): void {
    void setPresenceActivityTurnEnd(id, totalTurns, prompt).catch(() => {});
    void setPresenceTurnState(id, 'idle').catch(() => {});
  }

  function writeStart(id: string | undefined): void {
    if (!id) return;
    startedId = id;
    // These calls enqueue immediately on the same per-session presence queue.
    // Publish the prompt before busy so readers cannot see busy with old text.
    if (prompt !== undefined) void setPresenceActivityPromptHead(id, prompt).catch(() => {});
    if (endedAtTurn === undefined) void setPresenceTurnState(id, 'busy').catch(() => {});
    else writeEnd(id, endedAtTurn);
  }

  // A resumed session knows its ID before the provider creates the presence
  // file, and patches to a missing file are dropped, so always wait. A turn that
  // ends while waiting is written whole by this one callback. Callbacks on a
  // shared promise run in registration order, so consecutive turns stay ordered.
  // If initialization fails, the file may already exist, so still try a known ID.
  void session.waitForInitialization().then(
    (metadata) => writeStart(knownId || metadata.sessionId),
    () => writeStart(knownId),
  ).catch(() => {});

  return () => {
    if (endedAtTurn !== undefined) return;
    endedAtTurn = stats.totalTurns;
    if (startedId) writeEnd(startedId, endedAtTurn);
  };
}
