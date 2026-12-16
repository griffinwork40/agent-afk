/**
 * Core execution engine for CLI-adapter tools.
 *
 * Takes a manifest entry + parsed model input + AbortSignal and returns a
 * ToolResult. All subprocess invocations use `execFile` (never shell) so
 * argv is never subject to shell word-splitting or injection.
 *
 * Safety contract:
 *   - 'send' risk entries are blocked unless `env.AFK_GMAIL_ALLOW_SEND === '1'`.
 *   - `env.AFK_GMAIL_NO_SEND === '1'` is a hard kill-switch that overrides ALLOW_SEND.
 *   - `--gmail-no-send` is passed as belt-and-suspenders unless ALLOW_SEND=1.
 *   - In `NODE_ENV=test`, `--dry-run` is always appended.
 *   - Binary existence is checked via `fs.access` before spawning.
 *   - Output is capped at 50 KB (head+tail).
 *   - AbortSignal is wired to the child process.
 *
 * @module agent/tools/cli-adapter/executor
 */

import { access } from 'node:fs/promises';
import { execFileAsync } from '../../../utils/exec-file.js';
import { env } from '../../../config/env.js';
import { getGogBinPath } from '../../../paths.js';
import { headAndTail } from '../handlers/_output-cap.js';
import type { CliToolManifestEntry, CliToolArgDef } from './types.js';
import type { ToolResult } from '../../providers/shared/tool-result.js';

/** Output cap for CLI tool results fed back to the model (50 KB). */
const CLI_OUTPUT_CAP_BYTES = 50_000;

/**
 * Validate and resolve the `account` parameter.
 *
 * Returns the resolved account string, or `undefined` to omit it, or a
 * ToolResult isError when the value fails the allowlist check.
 */
function resolveAccount(
  inputAccount: string | undefined,
): { account: string | undefined } | { error: ToolResult } {
  const account = inputAccount ?? env.AFK_GMAIL_DEFAULT_ACCOUNT;
  const allowlist = env.AFK_GMAIL_ACCOUNTS;
  const hasAllowlist = allowlist !== undefined && allowlist !== '';

  if (account === undefined || account === '') {
    // When an allowlist is configured, an unresolved account is a policy
    // violation — the subprocess must not launch with gog's own default.
    if (hasAllowlist) {
      return {
        error: {
          content:
            'AFK_GMAIL_ACCOUNTS is configured but no account was supplied and ' +
            'AFK_GMAIL_DEFAULT_ACCOUNT is not set. Provide an explicit account.',
          isError: true,
        },
      };
    }
    return { account: undefined };
  }

  if (hasAllowlist) {
    const permitted = allowlist!.split(',').map((s) => s.trim()).filter(Boolean);
    if (!permitted.includes(account)) {
      return {
        error: {
          content: `Account '${account}' is not in the AFK_GMAIL_ACCOUNTS allowlist.`,
          isError: true,
        },
      };
    }
  }
  return { account };
}

/**
 * Build the argv array for a manifest entry given the model's input.
 *
 * Returns `{ argv }` on success or `{ error }` when a required arg is missing.
 */
function buildArgv(
  entry: CliToolManifestEntry,
  input: Record<string, unknown>,
): { argv: string[] } | { error: ToolResult } {
  const flags: string[] = [];
  const positionals: string[] = [];

  for (const [key, def] of Object.entries(entry.args) as [string, CliToolArgDef][]) {
    // 'account' is handled separately via resolveAccount
    if (key === 'account') continue;
    // executor-only args (e.g. reply_all) are consumed by the executor layer
    // to select a subcommand and must not be forwarded to argv building.
    if (def.executorOnly) continue;

    const raw = input[key];

    if (raw === undefined || raw === null) {
      if (def.required) {
        return {
          error: {
            content: `Required argument '${key}' was not provided.`,
            isError: true,
          },
        };
      }
      continue;
    }

    const value = String(raw);

    if (def.positional === true) {
      positionals.push(value);
    } else {
      if (!def.flag) {
        return {
          error: {
            content: `Argument '${key}' has no flag and is not positional — manifest error.`,
            isError: true,
          },
        };
      }
      if (def.type === 'boolean') {
        if (raw === true || raw === 'true') {
          flags.push(def.flag);
        }
      } else {
        flags.push(def.flag, value);
      }
    }
  }

  const argv: string[] = [
    ...flags,
    ...(positionals.length > 0 ? ['--', ...positionals] : []),
  ];
  return { argv };
}

/**
 * Execute a single CLI-adapter manifest entry.
 *
 * @param entry       - The manifest entry to run.
 * @param input       - Raw decoded JSON input from the model.
 * @param signal      - Per-turn cancellation signal.
 */
export async function executeCliTool(
  entry: CliToolManifestEntry,
  input: unknown,
  signal: AbortSignal,
): Promise<ToolResult> {
  const start = Date.now();

  // --- Type-narrow input -------------------------------------------------------
  const rec = (typeof input === 'object' && input !== null && !Array.isArray(input))
    ? (input as Record<string, unknown>)
    : {};

  // --- Send-risk gate ----------------------------------------------------------
  if (entry.risk === 'send') {
    // AFK_GMAIL_NO_SEND is a hard kill-switch that overrides ALLOW_SEND.
    if (env.AFK_GMAIL_NO_SEND === '1') {
      return {
        content:
          'Gmail send operations are blocked by AFK_GMAIL_NO_SEND=1.',
        isError: true,
        durationMs: Date.now() - start,
      };
    }
    if (env.AFK_GMAIL_ALLOW_SEND !== '1') {
      return {
        content:
          'Gmail send operations are disabled. Set AFK_GMAIL_ALLOW_SEND=1 to enable.',
        isError: true,
        durationMs: Date.now() - start,
      };
    }
  }

  // --- Account resolution ------------------------------------------------------
  const accountResult = resolveAccount(
    typeof rec['account'] === 'string' ? rec['account'] : undefined,
  );
  if ('error' in accountResult) {
    return { ...accountResult.error, durationMs: Date.now() - start };
  }

  // --- Binary resolution + existence check -------------------------------------
  const binary = getGogBinPath();
  try {
    await access(binary);
  } catch {
    return {
      content: `CLI binary not found at '${binary}'. Set AFK_GOG_BIN to override.`,
      isError: true,
      durationMs: Date.now() - start,
    };
  }

  // --- Determine effective cmd (reply_all may switch subcommand) ---------------
  let cmd = entry.cmd;
  if (entry.name === 'gmail_reply' && (rec['reply_all'] === true || rec['reply_all'] === 'true')) {
    cmd = ['gmail', 'reply-all'];
  }

  // --- Build argv from manifest ------------------------------------------------
  const argvResult = buildArgv(entry, rec);
  if ('error' in argvResult) {
    return { ...argvResult.error, durationMs: Date.now() - start };
  }

  // --- Assemble full args array ------------------------------------------------
  const args: string[] = [...cmd];

  // Forced flags first
  args.push(...entry.forcedFlags);

  // Note: the send-risk gate above (L157-174) already returned early when
  // risk==='send' and ALLOW_SEND!=='1', so this branch is intentionally
  // unreachable in that case. It is retained as a belt-and-suspenders guard
  // in case the gate above is ever restructured, but it is not dead code in
  // the logical sense — it documents the invariant. Verified in #5742.
  if (entry.risk === 'send' && env.AFK_GMAIL_ALLOW_SEND !== '1') {
    args.push('--gmail-no-send');
  }

  // In test mode, always dry-run
  if (env.NODE_ENV === 'test') {
    args.push('--dry-run');
  }

  // Account flag
  if (accountResult.account !== undefined) {
    args.push('--account', accountResult.account);
  }

  // Arg-derived flags + positionals
  args.push(...argvResult.argv);

  // --- Spawn -------------------------------------------------------------------
  let stdout = '';
  let stderr = '';
  let exitCode = 0;

  try {
    const result = await execFileAsync(binary, args, {
      signal,
      maxBuffer: 10 * 1024 * 1024, // 10 MB hard buffer
    } as Parameters<typeof execFileAsync>[2]);
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: unknown };
    stdout = e.stdout ?? '';
    stderr = e.stderr ?? '';
    exitCode = typeof e.code === 'number' ? e.code : 1;

    if (signal.aborted) {
      return {
        content: 'Tool execution was cancelled.',
        isError: true,
        durationMs: Date.now() - start,
      };
    }

    if (exitCode !== 0) {
      const errText = (stderr || stdout || String(err)).trim();
      return {
        content: errText || `gog exited with code ${exitCode}`,
        isError: true,
        exitCode,
        durationMs: Date.now() - start,
      };
    }
  }

  // --- Parse stdout ------------------------------------------------------------
  const raw = stdout.trim();
  let content: string;
  let truncated = false;

  try {
    const parsed = JSON.parse(raw);
    const formatted = JSON.stringify(parsed, null, 2);
    if (Buffer.byteLength(formatted, 'utf8') > CLI_OUTPUT_CAP_BYTES) {
      content = headAndTail(formatted, CLI_OUTPUT_CAP_BYTES);
      truncated = true;
    } else {
      content = formatted;
    }
  } catch {
    // Not JSON — return raw with notice
    const notice = '[Notice: output was not valid JSON — returning raw text]\n\n';
    const combined = notice + raw;
    if (Buffer.byteLength(combined, 'utf8') > CLI_OUTPUT_CAP_BYTES) {
      content = headAndTail(combined, CLI_OUTPUT_CAP_BYTES);
      truncated = true;
    } else {
      content = combined;
    }
  }

  return {
    content,
    truncated,
    exitCode,
    durationMs: Date.now() - start,
  };
}
