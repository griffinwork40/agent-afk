/**
 * Builds a multi-block ContentBlockParam message for skill invocation via sendMessageStream.
 *
 * NOTE: This assembler intentionally does NOT delegate to buildUserPayload (user-payload.ts)
 * because it produces two separate text blocks (breadcrumb + instruction) that form a
 * load-bearing payload the model recognizes. Merging them into a single block would change
 * the payload structure and break the skill dispatch contract. The image-tail loop IS
 * shared with buildUserPayload via `appendImageBlocks` (image-blocks.ts) so a future
 * image-format change cannot drift between the two encoders.
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { SkillMetadata } from '../../../skills/skill-registry.js';
import type { ImageAttachment } from '../../input/attachments.js';
import { formatCommandBreadcrumb } from './command-tags.js';
import { appendImageBlocks } from '../../../agent/content/image-blocks.js';
import { registerInboundImageBlocks } from '../../../agent/content/attachment-registry.js';

/**
 * Builds the message to send when a skill is invoked via slash command.
 *
 * Default shape — 2 blocks (load-bearing, do not reorder):
 *   Block 1: breadcrumb with XML tags (visible anchor for "skill is loaded" guidance).
 *   Block 2: instruction to dispatch via the skill tool.
 *
 * When a `manifestBlock` is passed (from a registered SkillPreflight), a
 * third text block is prepended *before* the breadcrumb. The model reads
 * the manifest as additive context, then sees the same breadcrumb +
 * instruction pair it has always seen — so the `skill`-tool dispatch path
 * the model recognizes is preserved bit-for-bit at the tail of the array.
 *
 * @param skill - Skill metadata from the skill registry.
 * @param args  - Raw argument string from the slash command invocation.
 * @param manifestBlock - A03: Optional preflight manifest to prepend as additive
 *   context before the breadcrumb block. Must be trusted-origin content only —
 *   pass the `manifestBlock` field from `SkillPreflight`'s return value; never
 *   pass user-supplied text here. When undefined or empty/whitespace, the
 *   function falls back to the standard 2-block shape unchanged.
 *
 * When `attachments` are passed, one image block per attachment is appended
 * after the instruction block. The images are adjacent to the dispatch
 * instruction so the model sees them as part of the skill invocation context.
 */
export async function buildSkillInvocationMessage(
  skill: SkillMetadata,
  args: string,
  manifestBlock?: string,
  attachments?: readonly ImageAttachment[],
  sessionId?: string,
): Promise<ContentBlockParam[]> {
  const breadcrumb = formatCommandBreadcrumb(skill.name, args);

  // Contract: fork-mode skills run in an isolated subagent with NO conversation
  // history. When the user types `/diagnose that`, the fork receives only the
  // literal string "that" and cannot resolve it. The instruction below tells
  // the parent model to expand deictic references before calling the skill tool,
  // so the fork receives self-contained arguments. Load-mode skills run inline
  // in the parent context where references resolve naturally — they keep the
  // exact-JSON template so the model passes args verbatim.
  const instruction = skill.context === 'fork'
    ? `Call the \`skill\` tool to dispatch this skill. Name: \`${skill.name}\`. The user's raw arguments were: \`${args || '(none)'}\`\n\n` +
      'This skill forks an isolated subagent with NO conversation history. If the arguments reference the current conversation ' +
      '("that", "this", "it", "the error above", or other context-dependent terms), expand them into a self-contained description ' +
      'in the `arguments` field so the forked subagent can understand without prior context. If the arguments are already concrete ' +
      '(file paths, PR numbers, explicit descriptions), pass them as-is.'
    : `Use the \`skill\` tool with {"name": "${skill.name}", "arguments": "${args}"} to dispatch this skill.`;

  const blocks: ContentBlockParam[] = [];
  if (manifestBlock && manifestBlock.trim().length > 0) {
    blocks.push({ type: 'text', text: manifestBlock });
  }
  blocks.push({ type: 'text', text: breadcrumb });
  blocks.push({ type: 'text', text: instruction });
  if (attachments !== undefined && attachments.length > 0 && sessionId !== undefined) {
    await registerInboundImageBlocks(blocks, sessionId, attachments);
  } else {
    appendImageBlocks(blocks, attachments);
  }
  return blocks;
}
