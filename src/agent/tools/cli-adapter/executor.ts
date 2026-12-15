/**
 * Execute manifest-defined gog commands without a shell. A handler can be
 * called without going through the advertised schemas, so every invocation
 * checks live policy and validates input before launching a subprocess.
 *
 * @module agent/tools/cli-adapter/executor
 */

import { env } from '../../../config/env.js';
import { gmailFailure } from '../../../gmail/errors.js';
import { gmailChildEnv } from '../../../gmail/health.js';
import { gmailEnabled, gmailSendEnabled, readGmailPolicy, resolveGmailAccount } from '../../../gmail/policy.js';
import { getGogBinPath } from '../../../paths.js';
import { execFileAsync } from '../../../utils/exec-file.js';
import type { ToolResult } from '../../providers/shared/tool-result.js';
import { headAndTail } from '../handlers/_output-cap.js';
import { OUTPUT_CAP_BYTES, searchMailboxes, type GmailResponse } from './gmail-search.js';
import type { CliToolManifestEntry } from './types.js';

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

/** The policy file takes precedence; the legacy allowlist can only narrow it. */
function approvedAccounts(): string[] {
  const policy = readGmailPolicy();
  const legacy = env.AFK_GMAIL_ACCOUNTS;
  const allowed = new Set(legacy?.split(',').map(item => item.trim().toLowerCase()).filter(Boolean));
  if (!policy) return [...allowed];
  return policy.accounts.map(a => a.email).filter(email => !legacy || allowed.has(email.toLowerCase()));
}

async function runMailbox(
  entry: CliToolManifestEntry,
  selector: string | undefined,
  args: string[],
  signal: AbortSignal,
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
  const binary = getGogBinPath();
  if (!binary) return { failure: gmailFailure({ code: 'ENOENT' }) };
  const argv = [
    ...entry.cmd, ...entry.forcedFlags,
    ...(!send ? ['--readonly', '--gmail-no-send'] : []),
    ...(env.NODE_ENV === 'test' ? ['--dry-run'] : []),
    '--account', account, ...args,
  ];
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(binary, argv, {
      env: gmailChildEnv(), signal, timeout: 30_000, maxBuffer: 10 * 1024 * 1024,
    } as Parameters<typeof execFileAsync>[2]));
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    return { failure: gmailFailure(e), exitCode: typeof code === 'number' ? code : 1 };
  }
  try {
    return { account, data: JSON.parse(stdout) };
  } catch {
    const message = send ? 'Invalid Gmail response. Check delivery before retrying.' : 'Invalid Gmail response.';
    return { failure: { reason: 'invalid-response', message } };
  }
}

async function execute(entry: CliToolManifestEntry, input: unknown, signal: AbortSignal): Promise<ToolResult> {
  if (!gmailEnabled()) return error('Gmail is disabled or its configuration is invalid.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) return error('Expected tool arguments.');
  const rec = input as Record<string, unknown>;
  const args = buildArgv(entry, rec);
  if (!Array.isArray(args)) return args;
  const selector = rec['account'] as string | undefined;
  if (selector === 'all') {
    if (entry.name !== 'gmail_search') return error("account='all' is only supported for gmail_search.");
    const accounts = approvedAccounts();
    if (!accounts.length) return error('No approved accounts to search. Configure Gmail accounts first.');
    return searchMailboxes(accounts, email => runMailbox(entry, email, args, signal), signal);
  }
  if (!selector && (entry.name === 'gmail_reply' || entry.name === 'gmail_forward') && approvedAccounts().length !== 1) {
    return error('Provide the explicit source account for this Gmail message, even when a default is configured.');
  }
  const operation = entry.name === 'gmail_reply' && rec['reply_all'] === true
    ? { ...entry, cmd: ['gmail', 'reply-all'] } : entry;
  const response = await runMailbox(operation, selector, args, signal);
  if ('failure' in response) {
    return { ...error(`${response.failure.reason}: ${response.failure.message}`), exitCode: response.exitCode };
  }
  if (entry.name === 'gmail_search') {
    return searchMailboxes([response.account], async () => response, signal);
  }
  const output = JSON.stringify(response, null, 2);
  const content = headAndTail(output, OUTPUT_CAP_BYTES);
  return { content, truncated: content !== output, exitCode: 0 };
}

export async function executeCliTool(
  entry: CliToolManifestEntry,
  input: unknown,
  signal: AbortSignal,
): Promise<ToolResult> {
  const start = Date.now();
  let result: ToolResult;
  try {
    if (signal.aborted) return error('Tool execution was cancelled.');
    result = await execute(entry, input, signal);
  } catch (e) {
    result = error(gmailFailure(e).message);
  }
  if (signal.aborted) result = error('Tool execution was cancelled.');
  return { ...result, durationMs: Date.now() - start };
}
