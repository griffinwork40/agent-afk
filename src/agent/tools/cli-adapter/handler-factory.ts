/**
 * Creates `ToolHandler` functions from CLI-adapter bindings.
 *
 * Each handler:
 *   1. Validates that all required manifest args are present in `input`
 *      (driver-owned args are the driver's job).
 *   2. Delegates to `executeCliTool` with the binding's driver, which
 *      re-checks the driver's enabled gate before anything else.
 *
 * @module agent/tools/cli-adapter/handler-factory
 */

import type { ToolHandler } from '../types.js';
import type { CliDriver, CliToolBinding, CliToolManifestEntry, CliToolArgDef } from './types.js';
import { executeCliTool } from './executor.js';
import { CLI_TOOL_REGISTRY } from './registry.js';

/**
 * Validate that all required arguments declared in a manifest entry are
 * present in the model's input. Returns an error message string when
 * validation fails, or `null` when the input is valid.
 */
function validateRequiredArgs(
  entry: CliToolManifestEntry,
  input: Record<string, unknown>,
  driverArgs: readonly string[],
): string | null {
  for (const [key, def] of Object.entries(entry.args) as [string, CliToolArgDef][]) {
    if (!def.required) continue;
    // Driver-owned args (e.g. gog's `account`) may be resolved from defaults.
    if (driverArgs.includes(key)) continue;

    const val = input[key];
    if (val === undefined || val === null || val === '') {
      return `Required argument '${key}' is missing or empty.`;
    }
  }
  return null;
}

/** Build a `ToolHandler` for one manifest entry run by `driver`. */
function createHandlerForEntry(driver: CliDriver, entry: CliToolManifestEntry): ToolHandler {
  return async (input, signal) => {
    const rec =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};

    const validationError = validateRequiredArgs(entry, rec, driver.driverArgs);
    if (validationError !== null) {
      return { content: validationError, isError: true };
    }

    return executeCliTool(driver, entry, rec, signal);
  };
}

/** Create a `Map<string, ToolHandler>` for one binding, keyed by tool name. */
export function createCliToolHandlers(binding: CliToolBinding): Map<string, ToolHandler> {
  const map = new Map<string, ToolHandler>();
  for (const entry of binding.manifest.entries) {
    map.set(entry.name, createHandlerForEntry(binding.driver, entry));
  }
  return map;
}

/**
 * Create handlers for every binding in the registry. Registered regardless of
 * the enabled gate (see registry.ts); disabled drivers refuse at call time.
 * Throws on a duplicate tool name so two bindings can never shadow each other.
 */
export function createCliAdapterHandlers(
  registry: readonly CliToolBinding[] = CLI_TOOL_REGISTRY,
): Map<string, ToolHandler> {
  const map = new Map<string, ToolHandler>();
  for (const binding of registry) {
    for (const [name, handler] of createCliToolHandlers(binding)) {
      if (map.has(name)) throw new Error(`Duplicate CLI-adapter tool name: ${name}`);
      map.set(name, handler);
    }
  }
  return map;
}
