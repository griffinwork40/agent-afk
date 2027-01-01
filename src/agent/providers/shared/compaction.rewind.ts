/**
 * Keeps a compaction summary truthful after a conversation rewind. Shared by
 * both providers' rewind handlers.
 *
 * @module agent/providers/shared/compaction.rewind
 */
import { COMPACT_IN_TURN_NOTE, COMPACT_WITHDRAWN_NOTE } from './compaction.js';

/**
 * A cut inside a turn leaves `[summary, ack, request, ...rounds]`, where the
 * summary covers work on `request` and says to continue it. Rewinding to
 * `request` leaves only the preamble, so say the request was withdrawn instead.
 *
 * Invariant: replaces the summary message rather than editing it, because
 * JournalSync finds changes by object identity.
 */
export function withdrawRewoundRequest<M extends { content?: unknown }>(messages: M[]): void {
  const summary = messages[0];
  if (summary === undefined || messages.length !== 2) return;
  const withdraw = (text: string): string => text.replace(COMPACT_IN_TURN_NOTE, COMPACT_WITHDRAWN_NOTE);
  const { content } = summary;
  if (typeof content === 'string') {
    if (content.includes(COMPACT_IN_TURN_NOTE)) messages[0] = { ...summary, content: withdraw(content) };
    return;
  }
  if (!Array.isArray(content)) return;
  // A resumed session stores string content as text blocks.
  const blocks = content as Array<{ type?: string; text?: unknown }>;
  const has = (b: { text?: unknown }): b is { text: string } => typeof b.text === 'string' && b.text.includes(COMPACT_IN_TURN_NOTE);
  if (blocks.some(has)) {
    messages[0] = { ...summary, content: blocks.map((b) => (has(b) ? { ...b, text: withdraw(b.text) } : b)) };
  }
}
