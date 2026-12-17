/**
 * `afk gmail` command group.
 *
 * Thin CLI veneer over the `gog` CLI auth layer. Provides sanctioned
 * introspection and configuration subcommands used by the `gmail-setup`
 * skill and future doctor/status tooling.
 *
 * Subcommands:
 *   afk gmail check           — gog install status + account list w/ validity
 *   afk gmail accounts        — formatted account list
 *   afk gmail set-default     — persist AFK_GMAIL_DEFAULT_ACCOUNT to afk.env
 *   afk gmail set-accounts    — persist AFK_GMAIL_ACCOUNTS (allowlist) to afk.env
 *
 * Contract: stdout is exactly one JSON object (or formatted text) terminated
 * by a newline. Exit code 0 on any well-formed result; non-zero only for
 * programmer errors (missing positional arg). JSON payloads convey failures.
 *
 * @module cli/commands/gmail
 */

import { Command } from 'commander';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { upsertEnvVar } from '../auth-wizard.js';
import { getEnvConfigPath, getGogBinPath } from '../../paths.js';
import { palette } from '../palette.js';

const execFileAsync = promisify(execFile);

// ── Types ────────────────────────────────────────────────────────────────────

interface GogAccount {
  email: string;
  valid: boolean;
  hasGmail: boolean;
  scopes: string[];
}

interface CheckResult {
  installed: boolean;
  gogVersion?: string;
  accounts: GogAccount[];
  reason?: string;
}

interface GogJsonAccount {
  email?: string;
  account?: string;
  scopes?: string[];
  valid?: boolean;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function parseGogJsonAccounts(raw: string): GogAccount[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const arr = Array.isArray(parsed) ? parsed : [];
  return arr.map((item: GogJsonAccount) => {
    const scopes: string[] = Array.isArray(item.scopes) ? item.scopes : [];
    return {
      email: String(item.email ?? item.account ?? ''),
      valid: item.valid !== false,
      hasGmail: scopes.some((s: string) =>
        s.includes('gmail') || s.includes('mail.google'),
      ),
      scopes,
    };
  });
}

async function runCheck(gogBin: string): Promise<CheckResult> {
  // Check installation
  let gogVersion: string | undefined;
  try {
    const { stdout } = await execFileAsync(gogBin, ['--version']);
    gogVersion = stdout.trim();
  } catch {
    return { installed: false, accounts: [], reason: 'gog-not-found' };
  }

  // List accounts with validity check
  let accounts: GogAccount[] = [];
  try {
    const { stdout } = await execFileAsync(gogBin, ['auth', 'list', '--json', '--check']);
    accounts = parseGogJsonAccounts(stdout);
  } catch {
    // Try without --check in case the flag isn't supported
    try {
      const { stdout } = await execFileAsync(gogBin, ['auth', 'list', '--json']);
      accounts = parseGogJsonAccounts(stdout);
    } catch {
      // gog installed but no accounts or auth subcommand error
      accounts = [];
    }
  }

  return { installed: true, gogVersion, accounts };
}

// ── Command registration ─────────────────────────────────────────────────────

export function registerGmailCommand(program: Command): void {
  const gmail = program
    .command('gmail')
    .description('Manage Gmail configuration for AFK (gog CLI auth layer)');

  // ── afk gmail check ───────────────────────────────────────────────────────

  gmail
    .command('check')
    .description(
      'Check gog install status and authenticated Gmail accounts; emit JSON ' +
      '{installed, gogVersion?, accounts: [{email, valid, hasGmail, scopes}]}',
    )
    .action(async () => {
      const result = await runCheck(getGogBinPath());
      process.stdout.write(JSON.stringify(result) + '\n');
    });

  // ── afk gmail accounts ────────────────────────────────────────────────────

  gmail
    .command('accounts')
    .description('List authenticated Gmail accounts in a human-readable format')
    .action(async () => {
      const result = await runCheck(getGogBinPath());
      if (!result.installed) {
        console.log(palette.error('✗ gog CLI not found. Install with: brew install openclaw/tap/gog'));
        return;
      }
      if (result.accounts.length === 0) {
        console.log(palette.warning('No accounts authenticated. Run: gog auth add <email> --services gmail'));
        return;
      }
      console.log(palette.heading('Gmail accounts:'));
      console.log(''); // console-ok
      for (const acc of result.accounts) {
        const statusMark = acc.valid ? palette.success('✓') : palette.error('✗');
        const gmailTag = acc.hasGmail ? palette.success(' [gmail]') : palette.warning(' [no-gmail]');
        console.log(`  ${statusMark} ${acc.email}${gmailTag}`); // console-ok
        if (acc.scopes.length > 0) {
          console.log(palette.dim(`     scopes: ${acc.scopes.join(', ')}`));
        }
      }
    });

  // ── afk gmail set-default <email> ─────────────────────────────────────────

  gmail
    .command('set-default <email>')
    .description(
      'Persist AFK_GMAIL_DEFAULT_ACCOUNT=<email> to ~/.afk/config/afk.env; emit JSON {ok, path}',
    )
    .action((email: string) => {
      if (!email || email.indexOf('@') === -1 || email.indexOf('@') !== email.lastIndexOf('@') || email.indexOf('@') === 0 || email.lastIndexOf('@') === email.length - 1) {
        process.stdout.write(
          JSON.stringify({ ok: false, reason: 'invalid-email' }) + '\n',
        );
        process.exit(2);
        return;
      }
      const envPath = getEnvConfigPath();
      upsertEnvVar(envPath, 'AFK_GMAIL_DEFAULT_ACCOUNT', email);
      process.stdout.write(JSON.stringify({ ok: true, path: envPath }) + '\n');
    });

  // ── afk gmail set-accounts <emails...> ───────────────────────────────────

  gmail
    .command('set-accounts <emails...>')
    .description(
      'Persist AFK_GMAIL_ACCOUNTS=<comma-sep allowlist> to ~/.afk/config/afk.env; emit JSON {ok, path}',
    )
    .action((emails: string[]) => {
      const invalid = emails.filter((e) => e.indexOf('@') === -1 || e.indexOf('@') !== e.lastIndexOf('@') || e.indexOf('@') === 0 || e.lastIndexOf('@') === e.length - 1);
      if (invalid.length > 0) {
        process.stdout.write(
          JSON.stringify({ ok: false, reason: 'invalid-email', invalid }) + '\n',
        );
        process.exit(2);
        return;
      }
      const envPath = getEnvConfigPath();
      upsertEnvVar(envPath, 'AFK_GMAIL_ACCOUNTS', emails.join(','));
      process.stdout.write(JSON.stringify({ ok: true, path: envPath }) + '\n');
    });
}
