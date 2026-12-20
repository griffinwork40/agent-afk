/**
 * postinstall-chromium.mjs — downloads the Playwright Chromium build that the
 * bundled `playwright` version pins, during a GLOBAL install (#5878).
 *
 * Imported by scripts/postinstall.mjs, so it ships with the package (listed in
 * package.json "files"). Plain Node, no dependencies, no compiled TS.
 *
 * Contract: fail-open. Every failure (unresolvable CLI, non-zero exit, spawn
 * error, timeout) is swallowed; this must never fail or hang `npm install`.
 * The launch-time backstop in src/browser/playwright/auto-install.ts retries
 * the install the first time a browser tool needs Chromium.
 *
 * Contract: runs the BUNDLED Playwright CLI (`node <playwright>/cli.js install
 * chromium`), never `npx playwright`, which resolves a different Playwright
 * version and downloads the wrong Chromium build. Spawned with
 * `process.execPath` and an argv array: no shell, so it works on Windows.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** Bound on the synchronous download so a stalled network cannot hang npm. */
export const CHROMIUM_INSTALL_TIMEOUT_MS = 5 * 60_000;

/**
 * Pure. True when the user opted out: `AFK_BROWSER_AUTO_INSTALL=0|false|no|off`
 * (same parser as src/browser/playwright/auto-install.ts) or Playwright's own
 * `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD` set to anything but empty/`0`/`false`.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {boolean}
 */
export function chromiumInstallSkipped(env) {
  const auto = env['AFK_BROWSER_AUTO_INSTALL'];
  if (auto !== undefined && ['0', 'false', 'no', 'off'].includes(auto.trim().toLowerCase())) return true;
  const skip = (env['PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD'] ?? '').trim().toLowerCase();
  return skip !== '' && skip !== '0' && skip !== 'false';
}

/**
 * Resolve the bundled Playwright CLI through `playwright/package.json` + its
 * `bin` field (`playwright/cli.js` is not in the package's exports map).
 *
 * @param {string} fromUrl - import.meta.url of a module inside the package.
 * @returns {string | undefined}
 */
export function resolvePlaywrightCli(fromUrl = import.meta.url) {
  try {
    const pkgJsonPath = createRequire(fromUrl).resolve('playwright/package.json');
    const bin = JSON.parse(readFileSync(pkgJsonPath, 'utf8')).bin;
    const rel = typeof bin === 'string' ? bin : bin?.playwright;
    if (typeof rel !== 'string' || rel.length === 0) return undefined;
    const cli = join(dirname(pkgJsonPath), rel);
    return existsSync(cli) ? cli : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Install Chromium when this is a global install and the user has not opted
 * out. Returns what happened so the caller can print one short line.
 *
 * @param {object}   opts
 * @param {boolean}  opts.global        - Result of isGlobalInstall().
 * @param {object}   [opts.env]         - Env bag; defaults to process.env.
 * @param {function} [opts.resolveCli]  - Injectable CLI resolver.
 * @param {function} [opts.spawnSyncFn] - Injectable spawnSync.
 * @param {number}   [opts.timeoutMs]
 * @returns {'not-global' | 'skipped' | 'no-cli' | 'installed' | 'failed'}
 */
export function maybeInstallChromium(opts) {
  try {
    if (!opts.global) return 'not-global';
    if (chromiumInstallSkipped(opts.env ?? process.env)) return 'skipped';
    const cli = (opts.resolveCli ?? resolvePlaywrightCli)();
    if (cli === undefined) return 'no-cli';
    const run = opts.spawnSyncFn ?? spawnSync;
    const res = run(process.execPath, [cli, 'install', 'chromium', '--no-progress'], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: opts.timeoutMs ?? CHROMIUM_INSTALL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    return res !== undefined && res.status === 0 && res.error === undefined ? 'installed' : 'failed';
  } catch {
    return 'failed';
  }
}

/** One-line notice per outcome; empty when nothing worth saying happened. */
export function chromiumInstallNotice(outcome) {
  if (outcome === 'installed') return '\n✓ Installed the Playwright Chromium browser for afk browser tools.\n';
  if (outcome === 'failed') {
    return '\n⚠ Could not download the Playwright Chromium browser now; afk retries on first browser use.\n';
  }
  return '';
}
