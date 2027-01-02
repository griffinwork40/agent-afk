/**
 * Keeps a compaction summary truthful after a conversation rewind. Shared by
 * both providers' rewind handlers.
 *
 * @module agent/providers/shared/compaction.rewind
 */
import { COMPACT_IN_TURN_NOTE, COMPACT_PARTLY_WITHDRAWN_NOTE, COMPACT_WITHDRAWN_NOTE } from './compaction.js';
import { isResumeBridge } from './resume-bridge.js';

/** Messages `[summary, ack]` put in front of the carried user messages. */
const PREAMBLE_LENGTH = 2;

/**
 * A cut inside a turn leaves `[summary, ack, request, ...corrections, ...rounds]`,
 * where the summary covers work on those user messages and says to continue it.
 * After rewinding to one of them, say which were withdrawn instead: all of them,
 * or only the later ones. Call this once the rewind has truncated `messages`.
 *
 * The kept rounds start with an assistant message, so a rewind landed among the
 * carried messages exactly when no assistant message is left after the preamble,
 * apart from the bridges history repair puts between user messages.
 *
 * Invariant: replaces the summary message rather than editing it, because
 * JournalSync finds changes by object identity.
 */
export function withdrawRewoundRequest<M extends { role: string; content?: unknown }>(messages: M[]): void {
  const summary = messages[0];
  if (summary === undefined || messages.length < PREAMBLE_LENGTH) return;
  const carried = messages.slice(PREAMBLE_LENGTH);
  if (carried.some((m) => m.role === 'assistant' && !isResumeBridge(m))) return;
  const note = carried.length === 0 ? COMPACT_WITHDRAWN_NOTE : COMPACT_PARTLY_WITHDRAWN_NOTE;
  // A second rewind can go further back, so the partial note is replaceable too.
  const withdraw = (text: string): string =>
    text.replace(COMPACT_IN_TURN_NOTE, note).replace(COMPACT_PARTLY_WITHDRAWN_NOTE, note);
  const { content } = summary;
  if (typeof content === 'string') {
    const next = withdraw(content);
    if (next !== content) messages[0] = { ...summary, content: next };
    return;
  }
  if (!Array.isArray(content)) return;
  // A resumed session stores string content as text blocks.
  let changed = false;
  const blocks = (content as Array<{ text?: unknown }>).map((block) => {
    if (typeof block.text !== 'string') return block;
    const text = withdraw(block.text);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  if (changed) messages[0] = { ...summary, content: blocks };
}
