import type { AgentSession } from '../../../agent/session.js';
import { setPresenceActivityPromptHead, setPresenceActivityTurnEnd } from '../../../agent/awareness/presence.activity.js';
import { setPresenceTurnState } from '../../../agent/awareness/presence.peer.js';
import { AUTO_RESUME_PREFIX } from './loop-iteration.injections.js';

/** Start reporting a root REPL turn. Neither boundary waits for presence I/O. */
export function startPresenceTurn(
  session: Pick<AgentSession, 'sessionId' | 'waitForInitialization'>,
  rawUserText: string,
  stats: { totalTurns: number },
): () => void {
  const prompt = rawUserText.startsWith(AUTO_RESUME_PREFIX) ? undefined : rawUserText;
  let sessionId = session.sessionId;
  let endedAtTurn: number | undefined;

  function writeEnd(id: string, totalTurns: number): void {
    void setPresenceActivityTurnEnd(id, totalTurns, prompt).catch(() => {});
    void setPresenceTurnState(id, 'idle').catch(() => {});
  }

  function writeStart(id: string): void {
    // These calls enqueue immediately on the same per-session presence queue.
    // Publish the prompt before busy so readers cannot see busy with old text.
    if (prompt !== undefined) void setPresenceActivityPromptHead(id, prompt).catch(() => {});
    if (endedAtTurn === undefined) void setPresenceTurnState(id, 'busy').catch(() => {});
    else writeEnd(id, endedAtTurn);
  }

  if (sessionId) {
    writeStart(sessionId);
  } else {
    // Capture this lifecycle's initialization promise now. Its metadata is a
    // snapshot; reading the live getter later could follow /clear or /resume.
    void session.waitForInitialization().then((metadata) => {
      sessionId = metadata.sessionId;
      if (sessionId) writeStart(sessionId);
    }).catch(() => {});
  }

  return () => {
    if (endedAtTurn !== undefined) return;
    endedAtTurn = stats.totalTurns;
    if (sessionId) writeEnd(sessionId, endedAtTurn);
  };
}
