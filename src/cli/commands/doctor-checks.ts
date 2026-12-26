/**
 * Shared health-check logic for `afk doctor` (CLI) and `/doctor` (REPL slash command).
 *
 * Each exported function returns a Check (or null to omit the check from the
 * report). `runDoctorChecks()` runs all checks and returns the full list.
 *
 * Neither this module nor any function it exports calls process.exit() or
 * writes to stdout/stderr — rendering is the caller's responsibility.
 */

import { env, getMissingRequiredEnvVars } from '../../config/env.js';
import { getConcurrencyStatuses } from '../../config/concurrency.js';
import { access, constants, mkdir, readFile } from 'fs/promises';
import { execSync } from 'child_process';
import nodePath from 'path';
import { getApiKey } from '../shared-helpers.js';
import { preloadClaudeKeychainOAuth } from '../../agent/auth/credential-resolver.js';
import { resolveOpenAIAuth } from '../../agent/providers/openai-compatible/auth.js';
import { isErrnoCode } from '../../utils/errors.js';
import {
  getAfkConfigDir,
  getAfkStateDir,
  getLogsDir,
  getJsonConfigPath,
} from '../../paths.js';
import {
  detectSources,
  loadImportFromConfig,
  type DetectedSource,
  type ImportFromConfig,
} from '../../config/import-sources.js';
import { checkSlotEndpoints } from './doctor-slot-endpoints.js';
import {
  checkMemoryStore,
  checkDaemonState,
  checkNodeVersion,
  checkHookConfig,
  checkWitnessDir,
} from './doctor-checks.subsystem.js';
import { checkTmuxTerminal, checkHyperCopyCount } from './doctor-checks.terminal.js';

export {
  checkTmuxTerminal,
  checkHyperCopyCount,
  parseTmuxConf,
  isTmuxInstalled,
  TMUX_MIN_HISTORY_LIMIT,
  type TmuxConfState,
} from './doctor-checks.terminal.js';

export interface Check {
  name: string;
  state: 'pass' | 'warn' | 'fail';
  detail?: string;
  fix?: string;
}

export async function checkAnthropicKey(): Promise<Check> {
  // Attempt a keychain OAuth refresh before checking — without this, an expired
  // Claude Code OAuth token (which expires hourly) causes a false negative.
  // The guard inside `preloadClaudeKeychainOAuth` skips the refresh when an env
  // credential already exists or the provider isn't anthropic.
  // Use the return value as a fallback: on a locked/read-only keychain the
  // refresh succeeds but write-back fails, so getApiKey() would read stale data.
  const freshToken = (await preloadClaudeKeychainOAuth('anthropic'))?.token;

  const key = freshToken ?? getApiKey();
  if (key) {
    return { name: 'Anthropic API Key', state: 'pass', detail: 'ANTHROPIC_API_KEY set' };
  }
  return {
    name: 'Anthropic API Key',
    state: 'fail',
    fix: 'Set ANTHROPIC_API_KEY or run `afk login`',
  };
}

export async function checkCodexKey(): Promise<Check> {
  // Use the full auth-resolution chain so that ~/.codex/auth.json (API-key
  // mode or ChatGPT-subscription OAuth) is recognised as valid auth, not just
  // the OPENAI_API_KEY / CODEX_API_KEY env vars.  Without this, users who
  // authenticate via `codex login` (either path) see a spurious warn even
  // though their OpenAI models work fine.
  const r = resolveOpenAIAuth(undefined);
  switch (r.source) {
    case 'config':
    case 'env':
    case 'codex-cli':
      return {
        name: 'Codex/OpenAI API Key',
        state: 'pass',
        detail:
          r.source === 'env'
            ? `${r.envVar ?? 'OPENAI_API_KEY'} set (…${r.last4 ?? '????'})`
            : r.source === 'codex-cli'
              ? `Codex CLI auth (…${r.last4 ?? '????'})`
              : `explicit config key (…${r.last4 ?? '????'})`,
      };
    case 'chatgpt-oauth':
      return {
        name: 'Codex/OpenAI API Key',
        state: 'pass',
        detail: `ChatGPT subscription OAuth (account …${
          r.accountId ? r.accountId.slice(-4) : '????'
        })`,
      };
    case 'chatgpt-oauth-expired':
      return {
        name: 'Codex/OpenAI API Key',
        state: 'warn',
        detail: 'ChatGPT subscription token is expired',
        fix: 'Re-run `codex` to refresh the token (AFK does not refresh it automatically)',
      };
    case 'no-usable-auth-codex-oauth':
      return {
        name: 'Codex/OpenAI API Key',
        state: 'warn',
        detail: 'ChatGPT login found in ~/.codex/auth.json but it has no access token',
        fix: 'Re-run `codex login` to use your ChatGPT subscription, or set OPENAI_API_KEY',
      };
    case 'no-usable-auth-forced-chatgpt-oauth':
      return {
        name: 'Codex/OpenAI API Key',
        state: 'warn',
        detail: "Forced ChatGPT OAuth mode (slot provider: 'chatgpt-oauth') but no usable OAuth token found",
        fix: "Run `codex` once to authenticate, or change the slot to provider: 'openai' and set OPENAI_API_KEY",
      };
    case 'no-usable-auth':
    default:
      return {
        name: 'Codex/OpenAI API Key',
        state: 'warn',
        fix: 'Set OPENAI_API_KEY or CODEX_API_KEY to use OpenAI/Codex models',
      };
  }
}

export async function checkXaiAuth(): Promise<Check> {
  // Lazy import keeps doctor load light when xAI is unused.
  const { resolveXaiAuth } = await import('../../agent/providers/xai/auth.js');
  const r = resolveXaiAuth(undefined, undefined);
  if (r.apiKey) {
    const mode = r.mode === 'oauth' ? 'SuperGrok OAuth' : 'XAI_API_KEY';
    return {
      name: 'xAI / Grok auth',
      state: 'pass',
      detail: `${mode} (…${r.last4 ?? '????'})`,
    };
  }
  if (r.source === 'ambiguous-auth') {
    return {
      name: 'xAI / Grok auth',
      state: 'warn',
      detail: 'both XAI_API_KEY and SuperGrok OAuth present',
      fix: 'Choose `--provider xai` or `--provider xai-oauth` explicitly',
    };
  }
  return {
    name: 'xAI / Grok auth',
    state: 'warn',
    fix: 'Set XAI_API_KEY or run `afk provider auth xai login` for SuperGrok / SuperGrok Heavy / X Premium+',
  };
}

/** Injectable deps — real defaults use the host platform; tests override for cross-platform coverage. */
export interface NpmBinOnPathDeps {
  platform?: NodeJS.Platform;
  pathDelimiter?: string;
  execSync?: typeof import('child_process').execSync;
}

export async function checkNpmBinOnPath(deps: NpmBinOnPathDeps = {}): Promise<Check> {
  const platform = deps.platform ?? process.platform;
  const pathDelimiter = deps.pathDelimiter ?? nodePath.delimiter;
  const _execSync = deps.execSync ?? execSync;
  try {
    const prefix = _execSync('npm config get prefix', {
      timeout: 2000,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .replace(/[/\\]$/, '');
    // On Windows, `npm config get prefix` already points to the directory that
    // holds global binaries (e.g. C:\Users\Alice\AppData\Roaming\npm).
    // On POSIX it returns the install prefix and binaries live in <prefix>/bin.
    const binDir = platform === 'win32' ? prefix : `${prefix}/bin`;
    const pathParts = (env.PATH ?? '').split(pathDelimiter).map((p) => p.replace(/[/\\]$/, ''));
    if (pathParts.includes(binDir)) {
      return { name: 'npm bin on PATH', state: 'pass', detail: binDir };
    }
    return {
      name: 'npm bin on PATH',
      state: 'fail',
      detail: binDir,
      fix: `Add ${binDir} to PATH: echo 'export PATH="${binDir}:$PATH"' >> ~/.zshrc`,
    };
  } catch {
    return { name: 'npm bin on PATH', state: 'warn', detail: 'could not query npm prefix' };
  }
}

export async function checkDirWritable(name: string, getDir: () => string): Promise<Check> {
  const dir = getDir();
  try {
    await access(dir, constants.W_OK);
    return { name, state: 'pass', detail: dir };
  } catch {
    try {
      await mkdir(dir, { recursive: true });
      return { name, state: 'pass', detail: `${dir} (created)` };
    } catch {
      return { name, state: 'fail', detail: dir, fix: `Unable to create or write to ${dir}` };
    }
  }
}

export async function checkConfigFile(): Promise<Check> {
  const path = getJsonConfigPath();
  try {
    const content = await readFile(path, 'utf-8');
    JSON.parse(content);
    return { name: 'Config File', state: 'pass', detail: `${path} (valid JSON)` };
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return { name: 'Config File', state: 'pass', detail: 'no config file (using defaults)' };
    }
    return {
      name: 'Config File',
      state: 'fail',
      detail: path,
      fix: `Unable to parse config file: ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }
}

/**
 * // Invariant: returns null (omits the check) when no env vars in the registry
 * are marked required — avoids a spurious "0 missing" row in the report.
 * The registry intentionally starts with no required: true entries; this
 * check is a forward-compatibility hook so future required vars surface
 * automatically.
 */
export async function checkRequiredEnvVars(): Promise<Check | null> {
  const missing = getMissingRequiredEnvVars();
  if (missing.length === 0) return null;
  return {
    name: 'Required env vars',
    state: 'fail',
    detail: `Missing: ${missing.map((m) => m.name).join(', ')}`,
    fix: 'Set these env vars before running. See docs/env-registry.md for descriptions.',
  };
}

export async function checkTelegram(): Promise<Check | null> {
  const token = env.AFK_TELEGRAM_BOT_TOKEN;
  if (!token) return null;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (response.ok) {
      const json = (await response.json()) as { result?: { username?: string } };
      const botUsername = json.result?.username;
      return {
        name: 'Telegram Bot',
        state: 'pass',
        detail: botUsername ? `@${botUsername}` : 'connected',
      };
    }
    return {
      name: 'Telegram Bot',
      state: 'fail',
      fix: `Telegram API returned ${response.status}. Check AFK_TELEGRAM_BOT_TOKEN.`,
    };
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      return { name: 'Telegram Bot', state: 'warn', detail: 'connection timeout' };
    }
    return {
      name: 'Telegram Bot',
      state: 'warn',
      detail: `network error: ${err instanceof Error ? err.message : 'unknown'}`,
    };
  }
}

/**
 * Surface importable assets from other agent CLIs (Claude Code, Codex) that
 * are present on disk but not yet trusted via `importFrom`. Returns `null`
 * when nothing new is available (so the check stays silent for the common
 * case), otherwise a `warn` nudging the user toward `afk migrate`.
 */
export async function checkImportAvailable(
  deps: { detected?: DetectedSource[]; trusted?: ImportFromConfig } = {},
): Promise<Check | null> {
  let detected: DetectedSource[];
  if (deps.detected !== undefined) {
    detected = deps.detected;
  } else {
    try {
      detected = detectSources();
    } catch {
      return null;
    }
  }
  const trusted: ImportFromConfig = deps.trusted ?? (loadImportFromConfig() ?? {});
  const untrusted = detected.filter(
    (s) =>
      s.present &&
      (s.plugins.length > 0 || s.skills.length > 0) &&
      trusted[s.binary] === undefined,
  );
  if (untrusted.length === 0) return null;
  const summary = untrusted
    .map((s) => `${s.label} (${s.plugins.length} plugins, ${s.skills.length} skills)`)
    .join('; ');
  return {
    name: 'Cross-tool import available',
    state: 'warn',
    detail: summary,
    fix: 'Run `afk migrate` to import them',
  };
}

export function checkConcurrencySettings(): Check[] {
  return getConcurrencyStatuses(false).map((status) => ({
    name: status.key,
    state: status.valid ? 'pass' : 'warn',
    detail: status.valid
      ? `effective value ${status.effectiveValue} (${status.source})`
      : `invalid value ${JSON.stringify(status.rawValue)}; effective value ${status.effectiveValue} (fallback)`,
    ...(status.valid
      ? {}
      : {
          fix: `Set ${status.key} to an integer in [1, ${status.maxValue}] or unset it to use the default.`,
        }),
  }));
}

/** Run all checks and return the full list (nulls filtered out). */
export async function runDoctorChecks(): Promise<Check[]> {
  const results: Check[] = [];

  results.push(await checkAnthropicKey());
  results.push(await checkCodexKey());
  results.push(await checkXaiAuth());
  results.push(await checkNpmBinOnPath());
  results.push(await checkDirWritable('Config Directory', getAfkConfigDir));
  results.push(await checkDirWritable('State Directory', getAfkStateDir));
  results.push(await checkDirWritable('Logs Directory', getLogsDir));
  results.push(await checkConfigFile());
  results.push(...checkConcurrencySettings());

  const envCheck = await checkRequiredEnvVars();
  if (envCheck !== null) results.push(envCheck);

  const telegramCheck = await checkTelegram();
  if (telegramCheck !== null) results.push(telegramCheck);

  const importCheck = await checkImportAvailable();
  if (importCheck !== null) results.push(importCheck);

  results.push(...(await checkSlotEndpoints()));

  results.push(await checkMemoryStore());
  results.push(await checkDaemonState());
  results.push(await checkNodeVersion());
  results.push(await checkHookConfig());
  results.push(await checkWitnessDir());

  const tmuxCheck = await checkTmuxTerminal();
  if (tmuxCheck !== null) results.push(tmuxCheck);
  const hyperCheck = await checkHyperCopyCount();
  if (hyperCheck !== null) results.push(hyperCheck);

  return results;
}
