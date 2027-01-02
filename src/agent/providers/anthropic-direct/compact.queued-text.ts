/**
 * Finds text the user sent while a tool round was running. Ctrl+B delivers it
 * as a text block beside that round's tool results (see `loop/tool-results.ts`),
 * so a compaction cut has to lift it out to keep it. Text typed after an OpenAI
 * screenshot round sits in the tool-image follow-up in the same way.
 *
 * @module agent/providers/anthropic-direct/compact.queued-text
 */
import type { MessageParam, TextBlockParam } from '@anthropic-ai/sdk/resources';
import { isHarnessNote } from '../shared/harness-notes.js';
import { isToolImageContent } from '../shared/tool-image-label.js';

/** The user's text from a tool-result message as its own user message, or `undefined` if it has none. */
export function queuedUserText(msg: MessageParam): MessageParam | undefined {
  if (msg.role !== 'user' || !Array.isArray(msg.content)) return undefined;
  const isImages = isToolImageContent(msg.content);
  if (!isImages && !msg.content.some((block) => block.type === 'tool_result')) return undefined;
  const typed = msg.content.slice(isImages ? 1 : 0).filter((block): block is TextBlockParam =>
    block.type === 'text' && !isHarnessNote(block.text));
  return typed.length > 0 ? { role: 'user', content: typed } : undefined;
}
