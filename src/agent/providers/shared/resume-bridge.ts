/**
 * The filler message history repair inserts to keep user and assistant messages
 * alternating. It is harness text and says nothing about where a turn starts.
 *
 * @module agent/providers/shared/resume-bridge
 */
export const RESUME_BRIDGE_TEXT = '[resumed]';

/** True for a bridge, stored as a string or, after a resume, as one text block. */
export function isResumeBridge(msg: { content?: unknown }): boolean {
  const { content } = msg;
  if (!Array.isArray(content)) return content === RESUME_BRIDGE_TEXT;
  const [only] = content as Array<{ type?: string; text?: unknown }>;
  return content.length === 1 && only?.type === 'text' && only.text === RESUME_BRIDGE_TEXT;
}
