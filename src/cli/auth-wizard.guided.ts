import { env } from '../config/env.js';
import { promptAuthSecret } from './auth-wizard.prompt.js';
import { UsageLimitError } from '../utils/errors.js';
import { classifyError } from './errors/classifier.js';
import { palette } from './palette.js';
import { checkCredential } from './auth-wizard.check.js';

/**
 * Services have no portable common marker; require BOTH terminal streams.
 *
 * Note: this check is necessary but not sufficient for daemon/farm commands.
 * Those commands are unattended even when launched from a terminal, so callers
 * that hold a Commander `Command` object must ALSO check `command.name()` for
 * 'daemon' and 'farm' and refuse prompting there regardless of TTY state.
 * See `runFirstRunDetector` in first-run.ts for the reference implementation.
 */
export function canPromptForAuth(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !env.AFK_DAEMON_TASK);
}

// Prefix hints only, never a format allowlist. Gateways can use arbitrary keys.
const OTHER_PROVIDER_PREFIXES = [
  { prefix: 'sk-', provider: 'OpenAI' },
  { prefix: 'xai-', provider: 'xAI' },
] as const;

function credentialWarning(token: string): string | undefined {
  // Every Anthropic credential kind shares this prefix; the live check judges the rest.
  if (token.startsWith('sk-ant-')) return undefined;
  const other = OTHER_PROVIDER_PREFIXES.find(({ prefix }) => token.startsWith(prefix));
  return other
    ? `This looks like an ${other.provider} key, not an Anthropic key.`
    : 'This does not look like an Anthropic credential. Some gateways use other formats.';
}

async function confirmSave(question: string): Promise<boolean> {
  // Reuse the no-echo reader so an accidental second paste never echoes a key.
  const answer = await promptAuthSecret(`${question} Type yes to confirm (your typing stays hidden): `);
  return /^y(es)?$/i.test(answer.trim());
}

function nothingSaved(message: string): never {
  console.error(palette.error(`${message} Nothing saved.`));
  process.exit(1);
}

function showGuidance(): void {
  console.log(palette.info('Easiest: Ctrl+C, install Claude Code, run `claude /login` — afk detects it automatically.'));
  console.log(palette.info('Or paste an Anthropic API key below (https://console.anthropic.com).'));
  console.log(palette.info('Input is hidden. Press Enter when finished.'));
}

/** The only interactive sign-in flow, shared by first-run, login and setup. */
export async function guidedToken(readToken: () => Promise<string>): Promise<string> {
  if (!canPromptForAuth()) {
    return nothingSaved('Sign-in needs stdin and stdout to be interactive terminals. Run afk login in a terminal.');
  }
  showGuidance();
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = await readToken();
    if (!token) return nothingSaved('No token provided.');
    const warning = credentialWarning(token);
    if (warning) {
      console.log(palette.warning(warning));
      // A declined confirmation loops back and counts as one of the three
      // attempts — intentional: a suspicious key that is declined is still a
      // failed attempt, keeping the total bound predictable for the caller.
      if (!await confirmSave('Save this as an Anthropic key?')) continue;
    }
    // OAuth needs the subscription-specific handshake, not API-key validation.
    if (token.startsWith('sk-ant-oat')) {
      console.log(palette.warning('OAuth token was not checked here. It will be checked on your first message.'));
      return token;
    }
    console.log(palette.info('Checking with the provider...'));
    const result = await checkCredential(token);
    if (result.kind === 'rejected') {
      console.log(palette.warning('The provider rejected this credential. Check that you copied the whole key and try again.'));
      continue;
    }
    if (result.kind === 'credit') {
      const info = classifyError(new UsageLimitError('No API credit', { provider: 'anthropic', kind: 'credit' }));
      console.log(palette.warning(`Credential recognized, but ${info.userMessage}`));
      if (info.hint) console.log(palette.warning(info.hint));
      return token;
    }
    if (result.kind === 'accepted') {
      console.log(palette.success('Provider accepted the credential.'));
      return token;
    }
    console.log(palette.warning('Could not verify the credential. The provider could not be reached or returned an unknown result.'));
    if (await confirmSave('Save anyway and try it on your first message?')) return token;
    return nothingSaved('Sign-in cancelled.');
  }
  return nothingSaved('Sign-in stopped after three attempts. Run afk login to try again.');
}
