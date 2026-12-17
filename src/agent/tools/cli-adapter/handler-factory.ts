/**
 * Creates `ToolHandler` functions from a `CliToolManifest`.
 *
 * Each handler:
 *   1. Validates that all required args are present in `input`.
 *   2. Delegates to `driver.execute()` when the driver is an OrchestratingDriver,
 *      or to `executeCliTool` from the executor module otherwise.
 *
 * Account resolution (input param → AFK_GMAIL_DEFAULT_ACCOUNT → omit) is
 * performed inside the executor so the logic stays in one place.
 *
 * @module agent/tools/cli-adapter/handler-factory
 */

import { access } from 'node:fs/promises';
import { execFileAsync } from '../../../utils/exec-file.js';
import type { ToolHandler } from '../types.js';
import type { CliDriver, CliInvoke, CliToolManifest, CliToolManifestEntry, CliToolArgDef } from './types.js';
import { executeCliTool } from './executor.js';

/** Timeout for orchestrating driver subprocess calls (30 s). */
const CLI_TIMEOUT_MS = 30_000;

/**
 * Validate that all required arguments declared in a manifest entry are
 * present in the model's input. Returns an error message string when
 * validation fails, or `null` when the input is valid.
 */
function validateRequiredArgs(
  entry: CliToolManifestEntry,
  input: Record<string, unknown>,
): string | null {
  for (const [key, def] of Object.entries(entry.args) as [string, CliToolArgDef][]) {
    if (!def.required) continue;
    // 'account' is optional in every tool even when declared required at the
    // manifest level, because it falls back to AFK_GMAIL_DEFAULT_ACCOUNT.
    if (key === 'account') continue;

    const val = input[key];
    if (val === undefined || val === null || val === '') {
      return `Required argument '${key}' is missing or empty.`;
    }
  }
  return null;
}

/**
 * Build a bounded CliInvoke for an OrchestratingDriver that uses the driver's
 * own binary resolution and child environment.
 */
function buildInvoke(driver: CliDriver, entry: CliToolManifestEntry, signal: AbortSignal): CliInvoke {
  return async (argv, authorize) => {
    signal.throwIfAborted();
    const binary = driver.resolveBinary();
    if (!binary) throw Object.assign(new Error('Missing binary'), { code: 'ENOENT' });
    await access(binary);
    signal.throwIfAborted();
    if (!driver.isEnabled() || driver.isVisible?.(entry) === false || authorize?.() === false) {
      throw new Error('CLI tool is disabled.');
    }
    const { stdout } = await execFileAsync(binary, argv, {
      shell: false,
      env: driver.childEnv?.(),
      signal,
      timeout: CLI_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 10 * 1024 * 1024,
    } as Parameters<typeof execFileAsync>[2]);
    signal.throwIfAborted();
    return stdout;
  };
}

/**
 * Build a `ToolHandler` for one manifest entry.
 */
function createHandlerForEntry(entry: CliToolManifestEntry, driver?: CliDriver): ToolHandler {
  return async (input, signal) => {
    const rec =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};

    const validationError = validateRequiredArgs(entry, rec);
    if (validationError !== null) {
      return { content: validationError, isError: true };
    }

    // Orchestrating drivers (e.g. gogDriver) handle their own execution,
    // including multi-mailbox fan-out, alias resolution and policy enforcement.
    if (driver && 'execute' in driver) {
      const invoke = buildInvoke(driver, entry, signal);
      return driver.execute(entry, rec, invoke, signal);
    }

    return executeCliTool(entry, rec, signal);
  };
}

/**
 * Create a `Map<string, ToolHandler>` from a `CliToolManifest`.
 *
 * The map keys are the tool names declared in each manifest entry. The
 * returned map can be merged directly into the built-in handlers map inside
 * `createBuiltinHandlers()`.
 *
 * @example
 * ```ts
 * const gmailHandlers = createCliToolHandlers(GMAIL_MANIFEST, gogDriver);
 * for (const [name, handler] of gmailHandlers) {
 *   handlers.set(name, handler);
 * }
 * ```
 */
export function createCliToolHandlers(
  manifest: CliToolManifest,
  driver?: CliDriver,
): Map<string, ToolHandler> {
  const map = new Map<string, ToolHandler>();
  for (const entry of manifest.entries) {
    map.set(entry.name, createHandlerForEntry(entry, driver));
  }
  return map;
}
