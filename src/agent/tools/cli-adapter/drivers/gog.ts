import { env } from '../../../../config/env.js';
import { getGogBinPath } from '../../../../paths.js';
import type { CliDriver, CliToolManifestEntry } from '../types.js';

/** The path helper has a platform fallback; that is not operator opt-in. */
export function isGmailEnabled(): boolean {
  return !!env.AFK_GOG_BIN;
}

function resolveAccount(value: unknown): { account?: string } | { error: string } {
  const account = typeof value === 'string' ? value : env.AFK_GMAIL_DEFAULT_ACCOUNT;
  const allowlist = env.AFK_GMAIL_ACCOUNTS;
  if (allowlist) {
    // Never let gog pick its own default when an allowlist is in force.
    if (!account) {
      return {
        error: 'AFK_GMAIL_ACCOUNTS is configured but no account was supplied and ' +
          'AFK_GMAIL_DEFAULT_ACCOUNT is not set. Provide an explicit account.',
      };
    }
    if (!allowlist.split(',').some(s => s.trim() === account)) {
      return { error: `Account '${account}' is not in the AFK_GMAIL_ACCOUNTS allowlist.` };
    }
  }
  return account ? { account } : {};
}

function buildArgs(entry: CliToolManifestEntry, input: Record<string, unknown>) {
  if (entry.risk === 'send') {
    if (env.AFK_GMAIL_NO_SEND === '1') {
      return { error: 'Gmail send operations are blocked by AFK_GMAIL_NO_SEND=1.' };
    }
    if (env.AFK_GMAIL_ALLOW_SEND !== '1') {
      return { error: 'Gmail send operations are disabled. Set AFK_GMAIL_ALLOW_SEND=1 to enable.' };
    }
  }
  const resolved = resolveAccount(input['account']);
  if ('error' in resolved) return resolved;

  const replyAll = input['reply_all'] === true || input['reply_all'] === 'true';
  const cmd = entry.name === 'gmail_reply' && replyAll ? ['gmail', 'reply-all'] : entry.cmd;
  const argv = [...cmd, ...entry.forcedFlags];
  // Defense in depth (#5742): normally unreachable because denied sends never spawn.
  if (entry.risk === 'send' && env.AFK_GMAIL_ALLOW_SEND !== '1') argv.push('--gmail-no-send');
  if (env.NODE_ENV === 'test') argv.push('--dry-run');
  if (resolved.account) argv.push('--account', resolved.account);

  const positionals: string[] = [];
  for (const [key, def] of Object.entries(entry.args)) {
    if (key === 'account' || def.executorOnly) continue;
    const value = input[key];
    if (value === undefined || value === null) {
      if (def.required) return { error: `Required argument '${key}' was not provided.` };
      continue;
    }
    if (def.positional) {
      positionals.push(String(value));
    } else if (!def.flag) {
      return { error: `Argument '${key}' has no flag and is not positional — manifest error.` };
    } else if (def.type === 'boolean') {
      if (value === true || value === 'true') argv.push(def.flag);
    } else {
      argv.push(def.flag, String(value));
    }
  }
  if (positionals.length) argv.push('--', ...positionals);
  return { argv };
}

export const gogDriver: CliDriver = {
  isEnabled: isGmailEnabled,
  resolveBinary: () => getGogBinPath(),
  binaryHint: 'Set AFK_GOG_BIN to override.',
  buildArgs,
  parseOutput(stdout) {
    const raw = stdout.trim();
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return '[Notice: output was not valid JSON — returning raw text]\n\n' + raw;
    }
  },
};
