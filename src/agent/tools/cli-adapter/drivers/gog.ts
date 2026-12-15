/**
 * `gog` driver — the Gmail-specific half of the CLI adapter.
 *
 * Owns every gog/Gmail policy that used to live in the shared executor:
 *   - Opt-in: enabled only when `AFK_GOG_BIN` is set.
 *   - Send gate: `send` entries are blocked unless `AFK_GMAIL_ALLOW_SEND=1`;
 *     `AFK_GMAIL_NO_SEND=1` is a hard kill-switch that overrides it.
 *   - `--gmail-no-send` belt-and-suspenders flag when send is not allowed.
 *   - `--dry-run` whenever `NODE_ENV=test`.
 *   - Account resolution: input → `AFK_GMAIL_DEFAULT_ACCOUNT` → omit, checked
 *     against the `AFK_GMAIL_ACCOUNTS` allowlist.
 *   - Reply routing: `gmail_reply` with `reply_all=true` runs `gmail reply-all`.
 *   - Output parsing: JSON is pretty-printed; anything else is returned raw
 *     with a notice.
 *
 * @module agent/tools/cli-adapter/drivers/gog
 */

import { env } from '../../../../config/env.js';
import { getGogBinPath } from '../../../../paths.js';
import type { CliDriver, CliPrepareResult, CliToolManifestEntry } from '../types.js';

/** Notice prefixed to non-JSON gog output. */
export const GOG_NON_JSON_NOTICE = '[Notice: output was not valid JSON — returning raw text]\n\n';

/** True when `AFK_GOG_BIN` is set to a non-empty value. Read live per call. */
export function isGogEnabled(): boolean {
  const bin = env.AFK_GOG_BIN;
  return bin !== undefined && bin !== '';
}

/**
 * Resolve the `account` parameter against the default and the allowlist.
 * Returns the account (or `undefined` to omit it), or an error string.
 */
export function resolveGmailAccount(
  inputAccount: string | undefined,
): { account: string | undefined } | { error: string } {
  const account = inputAccount ?? env.AFK_GMAIL_DEFAULT_ACCOUNT;
  const allowlist = env.AFK_GMAIL_ACCOUNTS;
  const hasAllowlist = allowlist !== undefined && allowlist !== '';

  if (account === undefined || account === '') {
    // With an allowlist configured, an unresolved account is a policy
    // violation: the subprocess must not launch with gog's own default.
    if (hasAllowlist) {
      return {
        error:
          'AFK_GMAIL_ACCOUNTS is configured but no account was supplied and ' +
          'AFK_GMAIL_DEFAULT_ACCOUNT is not set. Provide an explicit account.',
      };
    }
    return { account: undefined };
  }

  if (hasAllowlist) {
    const permitted = allowlist.split(',').map((s) => s.trim()).filter(Boolean);
    if (!permitted.includes(account)) {
      return { error: `Account '${account}' is not in the AFK_GMAIL_ACCOUNTS allowlist.` };
    }
  }
  return { account };
}

/** Send-gate check for `send`-risk entries; `null` means allowed. */
function sendGateError(entry: CliToolManifestEntry): string | null {
  if (entry.risk !== 'send') return null;
  if (env.AFK_GMAIL_NO_SEND === '1') {
    return 'Gmail send operations are blocked by AFK_GMAIL_NO_SEND=1.';
  }
  if (env.AFK_GMAIL_ALLOW_SEND !== '1') {
    return 'Gmail send operations are disabled. Set AFK_GMAIL_ALLOW_SEND=1 to enable.';
  }
  return null;
}

function prepareGog(entry: CliToolManifestEntry, input: Record<string, unknown>): CliPrepareResult {
  const gateError = sendGateError(entry);
  if (gateError !== null) return { ok: false, error: gateError };

  const accountResult = resolveGmailAccount(
    typeof input['account'] === 'string' ? input['account'] : undefined,
  );
  if ('error' in accountResult) return { ok: false, error: accountResult.error };

  const replyAll = input['reply_all'] === true || input['reply_all'] === 'true';
  const cmd = entry.name === 'gmail_reply' && replyAll ? ['gmail', 'reply-all'] : entry.cmd;

  const extraArgs: string[] = [];
  // Unreachable while the send gate above returns early; kept so the CLI-level
  // guard survives any future restructuring of that gate (#5742).
  if (entry.risk === 'send' && env.AFK_GMAIL_ALLOW_SEND !== '1') extraArgs.push('--gmail-no-send');
  if (env.NODE_ENV === 'test') extraArgs.push('--dry-run');
  if (accountResult.account !== undefined) extraArgs.push('--account', accountResult.account);

  return { ok: true, invocation: { cmd, extraArgs } };
}

function parseGogOutput(stdout: string): string {
  try {
    return JSON.stringify(JSON.parse(stdout), null, 2);
  } catch {
    return GOG_NON_JSON_NOTICE + stdout;
  }
}

export const GOG_DRIVER: CliDriver = {
  displayName: 'gog',
  isEnabled: isGogEnabled,
  resolveBinary: () => getGogBinPath(),
  binaryHint: 'Set AFK_GOG_BIN to override.',
  enableHint: 'Set AFK_GOG_BIN to the gog binary path to enable Gmail tools.',
  driverArgs: ['account'],
  prepare: prepareGog,
  parseOutput: parseGogOutput,
};
