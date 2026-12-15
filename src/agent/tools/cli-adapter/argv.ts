/**
 * Manifest-driven argv construction for CLI-adapter tools.
 *
 * Converts the model's input into flags and positionals using only the
 * manifest's `CliToolArgDef` metadata. Keys the driver resolves itself
 * (`driverArgs`) and `executorOnly` args are skipped here.
 *
 * @module agent/tools/cli-adapter/argv
 */

import type { CliToolManifestEntry, CliToolArgDef } from './types.js';

/**
 * Build the manifest-derived argv for an entry given the model's input.
 *
 * Returns `{ argv }` on success or `{ error }` when a required arg is missing
 * or the manifest declares an arg with neither a flag nor `positional`.
 */
export function buildArgv(
  entry: CliToolManifestEntry,
  input: Record<string, unknown>,
  driverArgs: readonly string[],
): { argv: string[] } | { error: string } {
  const flags: string[] = [];
  const positionals: string[] = [];

  for (const [key, def] of Object.entries(entry.args) as [string, CliToolArgDef][]) {
    if (driverArgs.includes(key)) continue;
    if (def.executorOnly) continue;

    const raw = input[key];
    if (raw === undefined || raw === null) {
      if (def.required) return { error: `Required argument '${key}' was not provided.` };
      continue;
    }

    const value = String(raw);
    if (def.positional === true) {
      positionals.push(value);
      continue;
    }
    if (!def.flag) {
      return { error: `Argument '${key}' has no flag and is not positional — manifest error.` };
    }
    if (def.type === 'boolean') {
      if (raw === true || raw === 'true') flags.push(def.flag);
    } else {
      flags.push(def.flag, value);
    }
  }

  return { argv: [...flags, ...(positionals.length > 0 ? ['--', ...positionals] : [])] };
}
