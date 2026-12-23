/** Gmail setup commands. Only the two terminal actions may initiate OAuth setup. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { isExplicitlyEnabled } from '../../config/env-helpers.js';
import { checkGmail, gmailChildEnv, type GmailAccount } from '../../gmail/health.js';
import { installGog } from '../../gmail/install.js';
import {
  gmailEnabled, gmailSendEnabled, readGmailPolicy, resolveGmailAccount, saveGmailPolicy,
  type GmailPolicy,
} from '../../gmail/policy.js';
import { getEnvConfigPath, getGogBinPath } from '../../paths.js';
import { upsertEnvVar } from '../auth-wizard.js';
import { palette } from '../palette.js';

function output(result: object): void {
  process.stdout.write(JSON.stringify(result) + '\n');
}

function fail(reason: string, extra: object = {}): void {
  process.exitCode = 2;
  output({ ok: false, reason, ...extra });
}

const emailSchema = z.email().max(254).refine(value => !value.startsWith('-'));
function isEmail(input: string): boolean {
  return emailSchema.safeParse(input).success;
}

// Validate the selection *before* making any live probes. saveGmailPolicy
// enforces the complete policy invariants again at the persistence boundary.
const selection = z.strictObject({
  accounts: z.array(z.strictObject({
    email: emailSchema,
    alias: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/i).refine(a => a.toLowerCase() !== 'all'),
    access: z.enum(['read-only', 'read-send']),
  })),
  defaultAccount: emailSchema.optional(),
}).refine(({ accounts, defaultAccount }) => {
  const emails = new Set(accounts.map(a => a.email.toLowerCase()));
  const aliases = new Set(accounts.map(a => a.alias.toLowerCase()));
  return emails.size === accounts.length && aliases.size === accounts.length &&
    (!defaultAccount || emails.has(defaultAccount.toLowerCase()));
});

function legacyEmails(): string[] {
  const allowed = env.AFK_GMAIL_ACCOUNTS;
  const raw = allowed ? allowed.split(',') : [env.AFK_GMAIL_DEFAULT_ACCOUNT ?? ''];
  return [...new Set(raw.map(s => s.trim().toLowerCase()).filter(isEmail))];
}

function warnings(policy: GmailPolicy | null, saving = false): string[] {
  const notes: string[] = [];
  const noSendRaw = env.AFK_GMAIL_NO_SEND;
  if (noSendRaw && isExplicitlyEnabled(noSendRaw)) notes.push('AFK_GMAIL_NO_SEND blocks sending.');
  if (policy && env.AFK_GMAIL_ACCOUNTS) {
    const allowed = new Set(legacyEmails());
    const blocked = policy.accounts.filter(a => !allowed.has(a.email.toLowerCase()));
    if (blocked.length) notes.push(`AFK_GMAIL_ACCOUNTS blocks: ${blocked.map(a => a.email).join(', ')}`);
  }
  if (policy && env.AFK_GMAIL_DEFAULT_ACCOUNT) notes.push('Policy replaces AFK_GMAIL_DEFAULT_ACCOUNT.');
  if (policy?.accounts.some(a => a.access === 'read-send') && env.AFK_GMAIL_ALLOW_SEND !== '1' &&
    (!saving || env.AFK_GMAIL_ALLOW_SEND !== undefined)) {
    notes.push('Check AFK_GMAIL_ALLOW_SEND overrides before sending.');
  }
  return notes;
}

function verified(account: GmailAccount): boolean {
  return account.verified && account.valid === true && account.hasGmail;
}

function permitted(email: string, send: boolean): boolean {
  try {
    const resolved = resolveGmailAccount(email, send);
    return resolved.email?.toLowerCase() === email.toLowerCase() && (!send || !resolved.readOnly);
  } catch {
    return false;
  }
}

async function inspectGmail() {
  let policy: GmailPolicy | null = null;
  let policyInvalid = false;
  try { policy = readGmailPolicy(); } catch { policyInvalid = true; }
  const selected = policyInvalid ? [] : policy?.accounts.map(a => a.email) ?? legacyEmails();
  const inventory = await checkGmail(getGogBinPath(), selected.filter(email => permitted(email, false)));
  const enabled = !policyInvalid && gmailEnabled();
  const sendEnabled = enabled && gmailSendEnabled();
  const configured = new Set(selected.map(email => email.toLowerCase()));
  const accounts = inventory.accounts.map(account => {
    const read = enabled && configured.has(account.email.toLowerCase()) && verified(account) && permitted(account.email, false);
    const send = read && sendEnabled && account.canSend && permitted(account.email, true);
    return { ...account, effectiveAccess: send ? 'read-send' : read ? 'read-only' : 'disabled' };
  });
  return { ...inventory, accounts, policy, policyInvalid, enabled, sendEnabled, warnings: warnings(policy) };
}

async function check(formatted: boolean): Promise<void> {
  try {
    const result = await inspectGmail();
    if (!formatted) return output(result);
    if (!result.installed) return console.log(palette.error('gog not found. Run: afk gmail install --yes'));
    if (result.policyInvalid) console.log(palette.error('Invalid Gmail policy. Run: afk gmail configure <json>'));
    if (!result.accounts.length) {
      return console.log(palette.warning('No accounts available. Run: afk gmail check'));
    }
    console.log(palette.heading('Gmail accounts:'));
    for (const a of result.accounts) {
      const mark = a.valid === false ? '✗' : verified(a) ? '✓' : '?';
      console.log(`  ${mark} ${a.email} [${a.hasGmail ? 'gmail' : 'no-gmail'}] ${a.effectiveAccess}`); // console-ok
      if (a.scopes.length) console.log(palette.dim(`     scopes: ${a.scopes.join(', ')}`));
    }
  } catch { fail('check-failed'); }
}

async function verify(emails: string[]): Promise<GmailAccount[] | undefined> {
  try {
    const result = await checkGmail(getGogBinPath(), emails);
    if (!result.installed) fail('gog-not-found');
    else return result.accounts;
  } catch { fail('verification-failed'); }
  return undefined;
}

function match(accounts: GmailAccount[], email: string): GmailAccount | undefined {
  const matches = accounts.filter(a => a.email.toLowerCase() === email.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

async function configure(json: string, allowSend: boolean): Promise<void> {
  let policy: GmailPolicy;
  try { policy = selection.parse(JSON.parse(json)); } catch { return fail('invalid-policy'); }
  const send = policy.accounts.some(a => a.access === 'read-send');
  if (send && !allowSend) return fail('allow-send-required');
  const noSendCfg = env.AFK_GMAIL_NO_SEND;
  if (send && noSendCfg && isExplicitlyEnabled(noSendCfg)) return fail('no-send');

  // An empty policy disables Gmail, even when gog is absent or offline.
  if (policy.accounts.length) {
    const accounts = await verify(policy.accounts.map(a => a.email));
    if (!accounts) return;
    for (const requested of policy.accounts) {
      const account = match(accounts, requested.email);
      if (!account || !verified(account)) return fail('verification-failed', { email: requested.email });
      if (requested.access === 'read-send' && !account.canSend) {
        return fail('missing-send-scope', { email: requested.email });
      }
    }
  }

  // Always narrow the account set FIRST. A failed write must never enable
  // sending in legacy mode. Leave unrelated legacy settings intact.
  try { await saveGmailPolicy(policy); } catch { return fail('policy-save-failed'); }
  if (send) {
    try { upsertEnvVar(getEnvConfigPath(), 'AFK_GMAIL_ALLOW_SEND', '1'); } catch {
      return fail('send-setting-save-failed', { policySaved: true });
    }
  }
  output({ ok: true, warnings: warnings(policy, true) });
}

function legacy(key: 'AFK_GMAIL_DEFAULT_ACCOUNT' | 'AFK_GMAIL_ACCOUNTS', emails: string[]): void {
  if (!emails.every(isEmail)) return fail('invalid-email');
  try {
    if (readGmailPolicy()) return fail('policy-configured-use-configure');
  } catch { return fail('invalid-policy'); }
  try {
    const path = getEnvConfigPath();
    upsertEnvVar(path, key, emails.join(','));
    output({ ok: true, path });
  } catch { fail('env-save-failed'); }
}

function terminalAuth(args: string[]): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) return fail('terminal-required');
  try {
    const bin = getGogBinPath();
    if (!bin) return fail('gog-not-found');
    // Browser callback only. Never relay OAuth URLs, keyring prompts or raw
    // subprocess output to the agent (even on failure).
    const child = spawnSync(bin, ['auth', ...args, '--no-input'], {
      shell: false, stdio: 'ignore', env: gmailChildEnv(), timeout: 6 * 60_000,
    });
    if (child.error || child.status !== 0) return fail('auth-failed');
    output({ ok: true });
  } catch { fail('auth-failed'); }
}

export function registerGmailCommand(program: Command): void {
  const gmail = program.command('gmail').description('Manage Gmail accounts and access for AFK');
  gmail.command('check').description('Show gog inventory, Gmail policy and verified access as JSON')
    .action(() => check(false));
  gmail.command('accounts').description('List authenticated Gmail accounts and verified access')
    .action(() => check(true));
  gmail.command('install').description('Install a managed copy of gog').option('--yes', 'Approve installation')
    .action(async ({ yes }) => {
      if (!yes) return fail('confirmation-required');
      try { output({ ok: true, path: await installGog() }); } catch { fail('install-failed'); }
    });
  gmail.command('verify <email>').description('Try a live Gmail read for this account only')
    .action(async (email: string) => {
      if (!isEmail(email)) return fail('invalid-email');
      const accounts = await verify([email]);
      if (!accounts) return;
      const account = match(accounts, email);
      if (!account || !verified(account)) return fail('verification-failed', { account });
      output({ ok: true, account });
    });
  gmail.command('configure <json>').description('Replace Gmail policy; {"accounts":[]} disables all accounts')
    .option('--allow-send', 'Approve read-send accounts and persist AFK_GMAIL_ALLOW_SEND=1')
    .action((json: string, { allowSend }) => configure(json, allowSend === true));
  gmail.command('import-client <file>').description('Store a Google OAuth desktop client in gog (terminal only)')
    .action((file: string) => {
      if (!file || file === '-') return fail('invalid-file');
      terminalAuth(['credentials', 'set', resolve(file)]);
    });
  gmail.command('authorize <email>').description('Authorize Gmail read access in a browser (terminal only)')
    .option('--allow-send', 'Request Gmail send scope too; does not change AFK policy')
    .action((email: string, { allowSend }) => {
      if (!isEmail(email)) return fail('invalid-email');
      const noSendAuth = env.AFK_GMAIL_NO_SEND;
      if (allowSend && noSendAuth && isExplicitlyEnabled(noSendAuth)) return fail('no-send');
      const args = ['add', email, '--services', 'gmail', '--gmail-scope=readonly', '--force-consent'];
      if (allowSend) args.push('--extra-scopes=https://www.googleapis.com/auth/gmail.send');
      terminalAuth(args);
    });
  gmail.command('set-default <email>').description('Set legacy AFK_GMAIL_DEFAULT_ACCOUNT')
    .action((email: string) => legacy('AFK_GMAIL_DEFAULT_ACCOUNT', [email]));
  gmail.command('set-accounts <emails...>').description('Set legacy AFK_GMAIL_ACCOUNTS allowlist')
    .action((emails: string[]) => legacy('AFK_GMAIL_ACCOUNTS', emails.flatMap(e => e.split(','))));
}
