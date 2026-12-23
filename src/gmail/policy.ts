import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { env } from '../config/env.js';
import { isExplicitlyEnabled } from '../config/env-helpers.js';
import { getGmailPolicyPath } from '../paths.js';
import { atomicWriteFileAsync } from '../utils/atomic-write.js';

const email = z.email().max(254).refine(value => !value.startsWith('-'));
const alias = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).refine(value => value.toLowerCase() !== 'all');
const schema = z.strictObject({
  accounts: z.array(z.strictObject({ email, alias, access: z.enum(['read-only', 'read-send']) })),
  defaultAccount: email.optional(),
}).refine(({ accounts, defaultAccount }) => {
  const emails = new Set(accounts.map(a => a.email.toLowerCase()));
  const aliases = new Set(accounts.map(a => a.alias.toLowerCase()));
  return emails.size === accounts.length && aliases.size === accounts.length &&
    (defaultAccount === undefined || emails.has(defaultAccount.toLowerCase()));
});

export type GmailPolicy = z.infer<typeof schema>;

/** Only a missing file enables legacy behavior. Never expose parser or filesystem details. */
export function readGmailPolicy(): GmailPolicy | null {
  try {
    const path = getGmailPolicyPath();
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
        throw new Error('Unsafe Gmail policy file.');
      }
      return schema.parse(JSON.parse(readFileSync(fd, 'utf8')));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('Invalid or unreadable Gmail policy.');
  }
}

export async function saveGmailPolicy(policy: GmailPolicy): Promise<void> {
  try {
    const data = JSON.stringify(schema.parse(policy), null, 2) + '\n';
    await atomicWriteFileAsync(getGmailPolicyPath(), data, {
      mode: 0o600, exactMode: true, mkdirMode: 0o700, secure: true,
    });
  } catch {
    throw new Error('Cannot save Gmail policy. Check the policy and file permissions.');
  }
}

function legacyAllowlist(): Set<string> | undefined {
  const raw = env.AFK_GMAIL_ACCOUNTS;
  if (!raw) return undefined;
  // A nonempty but unusable list denies everything, including ambient reads.
  return new Set(raw.split(',').map(s => s.trim().toLowerCase()).filter(s => email.safeParse(s).success));
}

/** For fan-out and source disambiguation, never widen policy with legacy settings. */
export function approvedGmailAccounts(): string[] {
  const policy = readGmailPolicy();
  const allowed = legacyAllowlist();
  if (!policy) return [...(allowed ?? [])];
  return policy.accounts.map(a => a.email).filter(address => !allowed || allowed.has(address.toLowerCase()));
}

function noSendSet(): boolean {
  const v = env.AFK_GMAIL_NO_SEND;
  return v !== undefined && v !== '' && isExplicitlyEnabled(v);
}

function sendAllowed(): boolean {
  const allow = env.AFK_GMAIL_ALLOW_SEND;
  return !noSendSet() && allow !== undefined && allow !== '' && isExplicitlyEnabled(allow);
}

export function resolveGmailAccount(input: string | undefined, send: boolean): { email?: string; readOnly: boolean } {
  const policy = readGmailPolicy();
  if (send && !sendAllowed()) {
    throw new Error(noSendSet()
      ? 'Gmail sending blocked by AFK_GMAIL_NO_SEND.'
      : 'Gmail sending requires AFK_GMAIL_ALLOW_SEND=1.');
  }
  const allowed = legacyAllowlist();
  const selector = input === undefined ? (policy ? policy.defaultAccount : env.AFK_GMAIL_DEFAULT_ACCOUNT) : input;
  if (selector === undefined) {
    if (!policy && !send && !allowed && env.AFK_GOG_BIN?.trim()) return { readOnly: true };
    throw new Error('Provide an explicit Gmail account or configure a default account.');
  }
  if (!email.safeParse(selector).success && !(policy && alias.safeParse(selector).success)) {
    throw new Error('Invalid Gmail account.');
  }
  const key = selector.toLowerCase();
  const account = policy?.accounts.find(a => a.email.toLowerCase() === key || a.alias.toLowerCase() === key);
  if (policy && !account) throw new Error('Account not permitted by Gmail policy.');
  const address = account?.email ?? selector;
  if (allowed && !allowed.has(address.toLowerCase())) throw new Error('Account not in AFK_GMAIL_ACCOUNTS allowlist.');
  const readOnly = account?.access === 'read-only' || !sendAllowed();
  if (send && readOnly) throw new Error('Gmail account is read-only.');
  return { email: address, readOnly };
}

function enabled(send: boolean): boolean {
  try {
    if (send && !sendAllowed()) return false;
    const policy = readGmailPolicy();
    if (!send) return policy ? policy.accounts.length > 0 : !!env.AFK_GOG_BIN?.trim();
    const allowed = legacyAllowlist();
    if (!policy) return !!env.AFK_GOG_BIN?.trim() && (!allowed || allowed.size > 0);
    return policy.accounts.some(a => a.access === 'read-send' && (!allowed || allowed.has(a.email.toLowerCase())));
  } catch {
    return false;
  }
}

export function gmailEnabled(): boolean { return enabled(false); }
export function gmailSendEnabled(): boolean { return enabled(true); }
