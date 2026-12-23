import { env } from '../../../../config/env.js';
import { gmailFailure } from '../../../../gmail/errors.js';
import { gmailChildEnv } from '../../../../gmail/health.js';
import { approvedGmailAccounts, gmailEnabled, gmailSendEnabled, resolveGmailAccount } from '../../../../gmail/policy.js';
import { getGogBinPath } from '../../../../paths.js';
import type { ToolResult } from '../../../providers/shared/tool-result.js';
import { searchMailboxes, type GmailResponse } from '../gmail-search.js';
import type { CliDriver, CliInvoke, CliToolManifestEntry } from '../types.js';

export { gmailEnabled as isGmailEnabled };

function error(content: string): ToolResult {
  return { content, isError: true };
}

/** No coercion of arrays/objects, arbitrary flags, or alternate account selectors. */
function buildArgv(entry: CliToolManifestEntry, input: Record<string, unknown>): string[] | ToolResult {
  if (Object.keys(input).some(key => !Object.hasOwn(entry.args, key))) {
    return error('Unknown tool argument.');
  }
  const flags: string[] = [];
  const positionals: string[] = [];
  for (const [key, def] of Object.entries(entry.args)) {
    const value = input[key];
    if (value === undefined && !def.required) continue;
    if (typeof value !== def.type || (typeof value === 'string' &&
      (!value.trim() || value.trimStart().startsWith('-') || value.includes('\0') ||
        (def.enum && !def.enum.includes(value))))) {
      return error(`Invalid or missing argument '${key}'.`);
    }
    if (key === 'max_results' && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100)) {
      return error('max_results must be an integer between 1 and 100.');
    }
    if (key === 'account' || def.executorOnly) continue;
    if (def.positional) {
      positionals.push(String(value));
    } else if (!def.flag) {
      return error(`Missing manifest flag for '${key}'.`);
    } else if (typeof value === 'boolean') {
      if (value) flags.push(def.flag);
    } else {
      flags.push(`${def.flag}=${value}`);
    }
  }
  if (positionals.length) flags.push('--', ...positionals);
  return flags;
}

function needsSource(entry: CliToolManifestEntry, selector: string | undefined): boolean {
  return !selector && (entry.name === 'gmail_reply' || entry.name === 'gmail_forward') && approvedGmailAccounts().length !== 1;
}

async function runMailbox(
  entry: CliToolManifestEntry,
  selector: string | undefined,
  args: string[],
  invoke: CliInvoke,
): Promise<GmailResponse> {
  const send = entry.risk === 'send';
  let resolved;
  try {
    resolved = resolveGmailAccount(selector, send);
  } catch (e) {
    // Only the policy resolver guarantees safe, user-actionable Error messages.
    return { failure: { reason: 'denied', message: e instanceof Error ? e.message : 'Gmail access denied.' } };
  }
  const account = resolved.email;
  if (!account || account.trimStart().startsWith('-')) {
    return { failure: { reason: 'account_required', message: 'Provide an explicit Gmail account or configure a default.' } };
  }
  if (send && (resolved.readOnly || !gmailSendEnabled())) {
    return { failure: { reason: 'denied', message: 'Sending is disabled for this Gmail account.' } };
  }
  const argv = [
    ...entry.cmd, ...entry.forcedFlags,
    ...(!send ? ['--readonly', '--gmail-no-send'] : []),
    ...(env.NODE_ENV === 'test' ? ['--dry-run'] : []),
    '--account', account, ...args,
  ];
  let stdout: string;
  try {
    // Pin the exact identity across the asynchronous binary check, even if an
    // alias, default, or the set of approved reply sources changes meanwhile.
    stdout = await invoke(argv, () => !needsSource(entry, selector) && resolveGmailAccount(selector, send).email === account);
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { failure: { reason: 'invalid-response', message: 'Gmail output exceeded the process buffer limit.' }, truncated: true };
    }
    return { failure: gmailFailure(e), exitCode: typeof code === 'number' ? code : 1 };
  }
  try {
    return { account, data: JSON.parse(stdout) };
  } catch {
    const message = send ? 'Invalid Gmail response. Check delivery before retrying.' : 'Invalid Gmail response.';
    return { failure: { reason: 'invalid-response', message } };
  }
}

export const gogDriver: CliDriver = {
  isEnabled: gmailEnabled,
  isVisible: entry => entry.risk === 'read' || gmailSendEnabled(),
  resolveBinary: getGogBinPath,
  childEnv: gmailChildEnv,
  async execute(entry, input, invoke, signal) {
    const args = buildArgv(entry, input);
    if (!Array.isArray(args)) return args;
    const selector = input['account'] as string | undefined;
    if (selector === 'all') {
      if (entry.name !== 'gmail_search') return error("account='all' is only supported for gmail_search.");
      const accounts = approvedGmailAccounts();
      if (!accounts.length) return error('No approved accounts to search. Configure Gmail accounts first.');
      return searchMailboxes(accounts, email => runMailbox(entry, email, args, invoke), signal);
    }
    if (needsSource(entry, selector)) {
      return error('Provide the explicit source account for this Gmail message, even when a default is configured.');
    }
    const operation = entry.name === 'gmail_reply' && input['reply_all'] === true
      ? { ...entry, cmd: ['gmail', 'reply-all'] } : entry;
    const response = await runMailbox(operation, selector, args, invoke);
    if ('failure' in response) {
      const { failure, ...details } = response;
      return { ...error(`${failure.reason}: ${failure.message}`), ...details };
    }
    if (entry.name === 'gmail_search') {
      return searchMailboxes([response.account], async () => response, signal);
    }
    return { content: JSON.stringify(response, null, 2), truncated: false, exitCode: 0 };
  },
};
