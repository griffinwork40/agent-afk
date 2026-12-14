/**
 * Credential-gate messaging for the first-run detector.
 *
 * When no credential is usable, the gate has two very different audiences to
 * address, and conflating them caused a real support incident:
 *
 *   - Genuinely no stored Claude Code login: the first-time auth wizard is
 *     the right screen.
 *   - A stored Claude Code login EXISTS but is damaged, empty, expired with
 *     nothing to renew it, or its refresh failed: the wizard is the WRONG
 *     screen. It claims auto-detection without saying it was tried, and it
 *     asks for an API key. A user who pastes one is silently moved onto paid
 *     API billing even though their subscription login could be repaired with
 *     a re-login. The user then sees the misleading screen every morning and
 *     cannot tell why. This module says which case it is, in plain words, and
 *     how to fix it. The caller must then stop with a non-zero exit instead of
 *     prompting.
 *
 * Contract: wording is written for a non-engineer. Never name the blob, JSON,
 * parsing, or the Keychain entry beyond "the Claude Code login saved in your
 * Keychain". No em dashes or dash asides. Nothing in this module carries
 * token material.
 *
 * @module cli/first-run.credential-gate
 */

import type { ClaudeLoginStatus } from '../agent/auth/claude-login-status.js';

// The single re-login fix, shared by every "stored login exists but is
// unusable" case. The refresh endpoint can fail for a transient reason (a
// captive network, an outage), so the wording offers a plain retry first.
const FIX_LINE =
  'Open a terminal, run `claude`, type `/login`, sign in, and then run afk again.';

const API_KEY_LINE =
  'Or run `afk login` to sign in with an API key instead. An API key is billed as API usage, '
  + 'not covered by your Claude subscription.';

const UNATTENDED_FIX_LINE =
  'Run `claude`, type `/login`, sign in, and then run afk again. '
  + 'Or run `afk login` to sign in with an API key, which is billed as API usage rather than your subscription.';

/**
 * The status cases where a stored Claude Code login exists but cannot be
 * used, so the first-time wizard must not be shown. `no-login` is absent on
 * purpose: that case keeps today's behaviour exactly (the wizard is shown).
 */
export const UNUSABLE_LOGIN_STATUSES: readonly ClaudeLoginStatus[] = [
  'unreadable',
  'no-token',
  'expired-no-refresh',
  'refresh-failed',
] as const;

/** True when the status means a stored login exists but is unusable. */
export function isUnusableStoredLogin(status: ClaudeLoginStatus | undefined): boolean {
  return status !== undefined && UNUSABLE_LOGIN_STATUSES.includes(status);
}

// Per-case reason line. The refresh-failed wording leads with the retry
// because that status is the one case that can be a transient network or
// server error rather than a dead login; a re-login is offered either way.
function reasonLine(status: ClaudeLoginStatus): string {
  switch (status) {
    case 'unreadable':
      return 'afk found a Claude Code login saved in your Keychain, but the stored information is damaged and afk cannot use it.';
    case 'no-token':
      return 'afk found a Claude Code login saved in your Keychain, but it holds no sign-in information afk can use.';
    case 'expired-no-refresh':
      return 'afk found a Claude Code login saved in your Keychain, but it has expired and afk has no way to renew it.';
    case 'refresh-failed':
      return 'afk found a Claude Code login saved in your Keychain, but afk could not renew it. This can be a temporary network problem, so it is worth trying again first.';
    default:
      // Exhausted by UNUSABLE_LOGIN_STATUSES above; kept total for strict TS.
      return 'afk found a Claude Code login saved in your Keychain, but it cannot be used right now.';
  }
}

/** Plain-language explanation for an unusable stored login (interactive case). */
export function unusableLoginExplanation(status: ClaudeLoginStatus): string[] {
  return [reasonLine(status), FIX_LINE, API_KEY_LINE];
}

/**
 * The unattended (no terminal) stderr line. Keeps the existing prefix so
 * callers and log scanners that match on it still match, then names the
 * reason and the fix. `undefined` status keeps the original message exactly.
 */
export function credentialGateMessage(status: ClaudeLoginStatus | undefined): string {
  if (status === undefined || !isUnusableStoredLogin(status)) {
    return 'agent-afk: No Anthropic credential found. Run `afk login` to authenticate.\n';
  }
  return `agent-afk: No Anthropic credential found. ${reasonLine(status)} ${UNATTENDED_FIX_LINE}\n`;
}