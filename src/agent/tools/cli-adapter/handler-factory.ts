/**
 * Creates `ToolHandler` functions from a `CliToolManifest`.
 *
 * Each handler:
 *   1. Validates that all required args are present in `input`.
 *   2. Delegates to `executeCliTool` from the executor module.
 *
 * Account resolution (input param → AFK_GMAIL_DEFAULT_ACCOUNT → omit) is
 * performed inside the executor so the logic stays in one place.
 *
 * @module agent/tools/cli-adapter/handler-factory
 */

import type { ToolHandler } from '../types.js';
import type { CliToolManifest, CliToolManifestEntry, CliToolArgDef } from './types.js';
import { executeCliTool } from './executor.js';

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
 * Build a `ToolHandler` for one manifest entry.
 */
function createHandlerForEntry(entry: CliToolManifestEntry): ToolHandler {
  return async (input, signal) => {
    const rec =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};

    const validationError = validateRequiredArgs(entry, rec);
    if (validationError !== null) {
      return { content: validationError, isError: true };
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
 * const gmailHandlers = createCliToolHandlers(GMAIL_MANIFEST);
 * for (const [name, handler] of gmailHandlers) {
 *   handlers.set(name, handler);
 * }
 * ```
 */
export function createCliToolHandlers(
  manifest: CliToolManifest,
): Map<string, ToolHandler> {
  const map = new Map<string, ToolHandler>();
  for (const entry of manifest.entries) {
    map.set(entry.name, createHandlerForEntry(entry));
  }
  return map;
}
