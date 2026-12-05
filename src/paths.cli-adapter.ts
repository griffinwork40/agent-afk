/**
 * CLI-adapter path helpers — extracted from paths.ts for the 350-line ceiling.
 *
 * Re-exported from paths.ts so callers import from the primary module.
 *
 * @module paths.cli-adapter
 */

import { env } from './config/env.js';

/**
 * Returns the absolute path to the `gog` CLI binary.
 *
 * Resolution order:
 *   1. `env.AFK_GOG_BIN` — explicit override via env var.
 *   2. `/opt/homebrew/bin/gog` — Homebrew default on Apple Silicon / macOS.
 */
export function getGogBinPath(): string {
  const override = env.AFK_GOG_BIN;
  if (override !== undefined && override !== '') {
    return override;
  }
  return '/opt/homebrew/bin/gog';
}
