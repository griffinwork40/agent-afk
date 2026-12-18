import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { scrubBashEnv } from '../agent/tools/handlers/bash-env-scrub.js';
import { gmailFailure } from './errors.js';

export interface GmailAccount {
  email: string;
  valid: boolean | null;
  hasGmail: boolean;
  /** Scope evidence only, not a successful send or permission from AFK. */
  canSend: boolean;
  verified: boolean;
  reason?: string;
  scopes: string[];
}

export interface GmailHealth {
  installed: boolean;
  gogVersion?: string;
  reason?: string;
  oauthClient: boolean | null;
  accounts: GmailAccount[];
}

const run = promisify(execFile);
const email = z.email().max(254).refine(value => !value.startsWith('-'));
const accountRow = z.object({
  email,
  valid: z.boolean().nullish(),
  services: z.array(z.string()).optional(),
  scopes: z.array(z.string()).default([]),
  error: z.string().optional(),
});
const clientRow = z.object({
  client: z.string().trim().min(1), path: z.string().trim().min(1).optional(), domains: z.array(z.string()).optional(),
});
const identityRow = z.object({ sendAsEmail: z.string().min(1), isPrimary: z.boolean().optional() });
const threadRow = z.object({ id: z.string().trim().min(1) });

/** Do not let an ambient access token, account or endpoint replace the selected identity. */
export function gmailChildEnv(): NodeJS.ProcessEnv {
  const child = scrubBashEnv(undefined);
  for (const key of Object.keys(child)) {
    if (/^GOG_(ACCESS_TOKEN|AUTH_MODE|GOOGLE_API_BASE_URL|ACCOUNT|CLIENT)$/i.test(key)) delete child[key];
  }
  return child;
}

async function invoke(bin: string, args: string[], deadline: number): Promise<string> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) throw new Error('timeout');
  const { stdout } = await run(bin, args, {
    env: gmailChildEnv(), encoding: 'utf8', maxBuffer: 1024 * 1024,
    timeout: Math.min(remaining, 10_000), killSignal: 'SIGKILL', windowsHide: true,
  });
  return stdout.trim();
}

// gogcli v0.31.0 and v0.49.0 internal/cmd/{auth_list_helpers,auth_credentials,
// gmail_sendas,gmail_search}.go emit named envelopes. internal/outfmt/outfmt.go
// unwraps --results-only BEFORE --select, so projections are arrays of objects.
async function rows<T>(bin: string, args: string[], deadline: number, key: string, schema: z.ZodType<T>): Promise<T[]> {
  const raw = await invoke(bin, [...args, '--json', '--no-input'], deadline);
  try {
    const json: unknown = JSON.parse(raw);
    const list = Array.isArray(json) ? json : z.object({
      [key]: z.array(z.unknown()), error: z.never().optional(),
    }).parse(json)[key];
    return z.array(schema).parse(list);
  } catch {
    // JSON.parse and validation errors can quote payload fragments.
    throw new Error('invalid-response');
  }
}

const FULL_GMAIL_SCOPE = 'https://mail.google.com/';

function summarize(row: z.infer<typeof accountRow>): GmailAccount {
  const { scopes } = row;
  // Exact element match on the scope list; never a URL substring test.
  const full = scopes.some(scope => scope === FULL_GMAIL_SCOPE);
  const prefix = 'https://www.googleapis.com/auth/gmail.';
  const canSend = full || ['send', 'compose', 'modify'].some(grant => scopes.includes(prefix + grant));
  const reason = row.error ? gmailFailure(row.error).reason : row.valid === false ? 'auth-required' : undefined;
  return {
    email: row.email, scopes, verified: false,
    hasGmail: full || scopes.some(scope => scope.startsWith(prefix)) || row.services?.includes('gmail') === true,
    canSend, valid: reason ? false : row.valid ?? null,
    ...(reason && { reason }),
  };
}

async function verify(bin: string, account: GmailAccount, deadline: number): Promise<void> {
  const args = ['--account', account.email, '--readonly', '--gmail-no-send', 'gmail'];
  try {
    // Confirm the primary identity before even searching. A default alias is not proof.
    const identities = await rows(bin, [
      ...args, 'settings', 'sendas', 'list', '--results-only', '--select', 'sendAsEmail,isPrimary',
    ], deadline, 'sendAs', identityRow);
    const primary = identities.filter(entry => entry.isPrimary);
    if (primary.length !== 1 || primary[0]?.sendAsEmail.toLowerCase() !== account.email.toLowerCase()) {
      throw new Error('account mismatch');
    }
    // Project away subject, sender and snippet in gog. A valid empty array is success.
    await rows(bin, [
      ...args, 'search', 'in:anywhere', '--max', '1', '--results-only', '--select', 'id',
    ], deadline, 'threads', threadRow);
    account.valid = true;
    account.verified = true;
    account.hasGmail = true;
  } catch (error) {
    account.valid = false;
    account.reason = gmailFailure(error).reason;
  }
}

export async function checkGmail(bin: string, verifyEmails: readonly string[] = []): Promise<GmailHealth> {
  const health: GmailHealth = { installed: false, oauthClient: null, accounts: [] };
  const deadline = performance.now() + 45_000;
  if (!bin.trim()) return { ...health, reason: 'gog-not-found' };
  try {
    const version = await invoke(bin, ['--version'], deadline);
    if (!/^(?:gog(?:cli)? )?v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?(?: \([\w.:+ -]+\))?$/.test(version)) {
      return { ...health, reason: 'gog-incompatible' };
    }
    health.installed = true;
    health.gogVersion = version;
  } catch (error) {
    return { ...health, reason: gmailFailure(error).reason };
  }
  try {
    const clients = await rows(bin, ['auth', 'credentials', 'list'], deadline, 'clients', clientRow);
    // Domain mappings without a credentials file also appear in this list.
    if (clients.some(c => c.path)) health.oauthClient = true;
    else if (clients.every(c => c.domains?.length)) health.oauthClient = false;
    else health.reason = 'invalid-response';
  } catch (error) {
    health.reason = gmailFailure(error).reason;
  }
  try {
    // Never use --check: gog would exchange every stored refresh token.
    const accounts = await rows(bin, ['auth', 'list'], deadline, 'accounts', accountRow);
    health.accounts = accounts.map(summarize);
  } catch (error) {
    return { ...health, reason: gmailFailure(error).reason };
  }

  const selected = new Set(verifyEmails.map(address => address.toLowerCase()));
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const account of health.accounts) {
    const key = account.email.toLowerCase();
    if (seen.has(key)) ambiguous.add(key);
    seen.add(key);
  }
  for (const account of health.accounts) {
    const key = account.email.toLowerCase();
    // One address may have multiple clients. Never credit one client's grant to another.
    if (ambiguous.has(key)) {
      account.reason = 'ambiguous-account';
      account.valid = false;
      account.canSend = false;
    } else if (selected.has(key) && account.valid !== false) {
      await verify(bin, account, deadline);
    }
  }
  return health;
}
