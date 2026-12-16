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
 * ## How the model reads/writes config
 * Four sanctioned subcommands (added to `afk gmail`) read the gog auth layer
 * in-process and emit only safe metadata as JSON:
 *   - `afk gmail check`                → {installed, gogVersion?, accounts[]}
 *   - `afk gmail accounts`             → formatted human-readable list
 *   - `afk gmail set-default <email>`  → {ok, path}
 *   - `afk gmail set-accounts <e,...>` → {ok, path}
 *
 * OAuth tokens are stored in the OS keychain by gog and never cross the
 * model's tool-call boundary. See `prompts/system.md` for the full flow.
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
    'Guide the user through Gmail setup for AFK. Uses sanctioned `afk gmail` subcommands to check gog CLI install status, verify authenticated accounts, set the default account, and configure the accounts allowlist — OAuth tokens are stored in the OS keychain and never enter the model context. Use when the user wants to connect Gmail, set up gmail_search/gmail_read tools, or configure which accounts AFK can access.',
  handler,
  context: 'fork',
  whenToUse:
    'When the user wants to set up Gmail for AFK, connect a Google account, enable gmail_search or gmail_read tools, or configure Gmail account settings. Triggers on "set up gmail", "connect gmail", "gmail setup", "add google account", or when AFK_GMAIL_DEFAULT_ACCOUNT is unset and the user asks about Gmail tools.',
  category: 'Setup & ops',
};

registerSkill(gmailSetupSkill);
