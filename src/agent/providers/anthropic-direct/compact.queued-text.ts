/**
 * Finds text the user sent while a tool round was running. Ctrl+B delivers it
 * as a text block beside that round's tool results (see `loop/tool-results.ts`),
 * so a compaction cut has to lift it out to keep it.
 *
 * @module agent/providers/anthropic-direct/compact.queued-text
 */
import type { MessageParam, TextBlockParam } from '@anthropic-ai/sdk/resources';
import { SOFT_DEADLINE_NOTE } from '../shared/soft-deadline.js';
import { ROUND_DELIVERY_NOTICE_PREFIX, WIND_DOWN_NOTE } from '../shared/tool-loop-cap.js';
import { VITALS_PREFIX } from '../shared/vitals.js';

/**
 * Openings of the notes the harness writes into the same slot. Anything else
 * there is the user's: a note missing from this list is carried needlessly,
 * which is safer than dropping what the user said.
 */
const HARNESS_NOTE_OPENINGS = [VITALS_PREFIX, ROUND_DELIVERY_NOTICE_PREFIX, WIND_DOWN_NOTE, SOFT_DEADLINE_NOTE];

/** The user's text from a tool-result message as its own user message, or `undefined` if it has none. */
export function queuedUserText(msg: MessageParam): MessageParam | undefined {
  if (msg.role !== 'user' || !Array.isArray(msg.content)) return undefined;
  if (!msg.content.some((block) => block.type === 'tool_result')) return undefined;
  const typed = msg.content.filter((block): block is TextBlockParam =>
    block.type === 'text' && !HARNESS_NOTE_OPENINGS.some((opening) => block.text.startsWith(opening)));
  return typed.length > 0 ? { role: 'user', content: typed } : undefined;
}
