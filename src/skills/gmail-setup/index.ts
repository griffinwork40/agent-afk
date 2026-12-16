/**
 * /gmail-setup skill — guides the user through Gmail onboarding for AFK
 * without OAuth tokens or credentials ever entering the model's context.
 *
 * This is a `fork` skill: the executor routes invocations through a forked
 * subagent that reads `prompts/system.md` as its system prompt. The handler
 * registered here is a no-op (never called for fork skills) and exists only
 * so the skill metadata can be registered.
 *
 * ## Why a skill (not just CLI commands)
 * Skills in AFK auto-register as `/gmail-setup` slash commands AND become
 * model-callable via the `skill` tool — one module gives both surfaces.
 *
 * Resume from `afk gmail check` rather than storing conversation state.
 * OAuth is a user-only terminal handoff. See `prompts/system.md`.
 *
 * @module skills/gmail-setup
 */

import { registerSkill, type SkillMetadata } from '../index.js';

/**
 * No-op handler. The skill's `context: 'fork'` setting routes invocations
 * through the fork pathway, which loads `prompts/system.md` and forks a
 * subagent — this handler is never called. Kept only because the registry's
 * type requires one.
 */
async function handler(): Promise<unknown> {
  throw new Error(
    'gmail-setup is a fork skill; its handler should never be called directly. ' +
      'Invoke via the `skill` tool or `/gmail-setup` slash command.',
  );
}

export const gmailSetupSkill: SkillMetadata = {
  name: 'gmail-setup',
  description:
    'Set up or resume Gmail access, verify selected mailboxes and manage aliases, default account and read-only or send permissions. OAuth stays in the user’s terminal and browser; never share tokens or credentials in chat.',
  handler,
  context: 'fork',
  whenToUse:
    'When the user wants to connect, troubleshoot or disable Gmail, add or remove accounts, or change Gmail tool permissions.',
  category: 'Setup & ops',
};

registerSkill(gmailSetupSkill);
