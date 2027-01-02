/**
 * The label that opens an OpenAI tool-image follow-up: a `role:'user'` message
 * carrying images a tool returned, because OpenAI tool messages cannot hold
 * them. A session keeps these when it is switched to another provider, so both
 * providers' compaction must recognize them as tool output.
 *
 * @module agent/providers/shared/tool-image-label
 */

/** Label for a live follow-up. */
export function toolImageLabel(toolNames: readonly string[]): string {
  return toolNames.length === 1
    ? `Image output from the \`${toolNames[0]}\` tool call (referenced above):`
    : `Image output from ${toolNames.length} tool calls (${toolNames.join(', ')}):`;
}

/** Label for a follow-up rebuilt from the journal, where tool names are not at hand. */
export const RESUMED_TOOL_IMAGE_LABEL = 'Image output from tool calls (referenced above):';

/**
 * Matches every label above in full, because a user can also send an image with
 * text that starts "Image output from".
 */
const TOOL_IMAGE_LABEL =
  /^Image output from (?:the `[^`\n]+` tool call \(referenced above\)|\d+ tool calls \([^\n]+\)|tool calls \(referenced above\)):$/;

/** True for the content of a tool-image follow-up, in either provider's block shape. */
export function isToolImageContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  const [label, ...rest] = content as Array<{ type?: string; text?: unknown }>;
  return label?.type === 'text' && typeof label.text === 'string' && TOOL_IMAGE_LABEL.test(label.text)
    && rest.some((block) => block.type === 'image_url' || block.type === 'image');
}
