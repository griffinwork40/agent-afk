import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'fs';
import { get as httpsGet } from 'https';
import { join } from 'path';
import { getAfkCacheDir } from '../paths.js';
import { getVersion } from './version.js';
import { palette } from './palette.js';
import { env } from '../config/env.js';
import { writeJsonFile } from '../utils/json-file.js';
import { resolveNpmCli } from '../utils/npm-cli.js';
// isNewerVersion is imported for internal use and re-exported so callers that
// already import it from this module do not need to change their import path.
export { isNewerVersion } from './update-version.js';
import { isNewerVersion } from './update-version.js';

/** Maximum response body size accepted from the registry (64 KB). */
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
}

interface UpdateCache {
  latestVersion: string;
  checkedAt: number;
}

interface PendingUpdate {
  targetVersion: string;
  triggeredAt: number;
}

/**
 * How long the cached "latest published version" is trusted before the next
 * launch spawns a background refresh. Kept deliberately short: agent-afk can
 * ship several releases in a single day, and a day-long TTL left the passive
 * banner blind to a fresh publish for up to 24h. 3h tracks that cadence while
 * still bounding background npm-registry hits to at most one per window.
 */
const CACHE_TTL_MS = 3 * 60 * 60 * 1000;
/**
 * Bounded timeout for the ONE inline registry fetch `coldStartUpdateCheck()`
 * performs when no cache exists yet. Short enough not to noticeably delay a
 * cold first launch; on timeout it falls back to the detached background path.
 */
const COLD_START_TIMEOUT_MS = 800;
/**
 * How long a pending-update marker is trusted to mean "an install is still in
 * flight." Within this window `triggerAutoUpdate()` refuses to spawn a second
 * `npm install`; past it the marker is treated as stale (the install crashed
 * or was killed) and cleared so a fresh attempt can run.
 */
const PENDING_TTL_MS = 60 * 60 * 1000;
const CACHE_FILE = 'update-check.json';
const PENDING_FILE = 'pending-update.json';

function cachePath(): string {
  return join(getAfkCacheDir(), CACHE_FILE);
}

function pendingPath(): string {
  return join(getAfkCacheDir(), PENDING_FILE);
}

function ensureCacheDir(): void {
  const dir = getAfkCacheDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/** Leading numeric segment of a semver string (`6.0.0-beta.1` → 6), or NaN. */
function majorOf(version: string): number {
  return Number(version.split('.', 1)[0]);
}

/**
 * True when `latest` lives on a different major line than `current`.
 *
 * Invariant: a major version is where breaking changes ship, so the silent
 * `auto` policy must never cross one — `triggerAutoUpdate()` refuses, and the
 * banner tells the user to upgrade by hand. An unparseable major counts as a
 * crossing (NaN !== anything), which fails closed toward "do not install".
 *
 * @precondition Callers MUST establish that `latest` is newer than `current`
 * (e.g. via `isNewerVersion(current, latest)`) before calling this function.
 * The comparison is symmetric — it returns `true` for a downgrade too — so
 * skipping that guard would misclassify a downgrade as a major-upgrade block.
 */
export function isMajorUpgrade(current: string, latest: string): boolean {
  return majorOf(current) !== majorOf(latest);
}

function readCache(): UpdateCache | null {
  try {
    const raw = readFileSync(cachePath(), 'utf-8');
    const parsed = JSON.parse(raw) as UpdateCache;
    if (typeof parsed.latestVersion === 'string' && typeof parsed.checkedAt === 'number') {
      return parsed;
    }
  } catch {
    // missing or corrupt — treat as no cache
  }
  return null;
}

function spawnBackgroundCheck(): void {
  try {
    ensureCacheDir();
    const script = `
      const https = require('https');
      const fs = require('fs');
      const url = 'https://registry.npmjs.org/agent-afk/latest';
      https.get(url, { headers: { 'Accept': 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => {
          try {
            const pkg = JSON.parse(data);
            if (typeof pkg.version === 'string') {
              fs.writeFileSync(${JSON.stringify(cachePath())}, JSON.stringify({
                latestVersion: pkg.version,
                checkedAt: Date.now()
              }));
            }
          } catch {}
        });
      }).on('error', () => {});
    `;
    // I3: windowsHide suppresses the console window flash on Windows when the
    // background Node process starts. Harmless on macOS/Linux.
    const child = spawn(process.execPath, ['-e', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    // never crash the CLI for update checking
  }
}

export function checkForUpdates(updatePolicy: 'notify' | 'auto' | 'off'): UpdateInfo | null {
  if (updatePolicy === 'off') return null;
  if (env.NO_UPDATE_NOTIFIER) return null;
  if (env.CI) return null;

  const cache = readCache();
  const now = Date.now();

  if (!cache || now - cache.checkedAt > CACHE_TTL_MS) {
    spawnBackgroundCheck();
  }

  if (!cache) return null;

  const currentVersion = getVersion();
  if (isNewerVersion(currentVersion, cache.latestVersion)) {
    return { currentVersion, latestVersion: cache.latestVersion };
  }

  return null;
}

/** True when a parseable update-check cache exists on disk. */
export function hasUpdateCache(): boolean {
  return readCache() !== null;
}

/**
 * Cold-cache path for the very first launch after install (or a cache clear),
 * where `checkForUpdates()` can only spawn a detached background fetch and
 * return null — so a banner would never appear until a *second* run. Here we
 * instead await one short bounded registry fetch, persist the result to the
 * cache, and render the banner on this run. Applies the same off/CI/
 * NO_UPDATE_NOTIFIER guards as `checkForUpdates()`.
 */
export async function coldStartUpdateCheck(
  updatePolicy: 'notify' | 'auto' | 'off',
): Promise<UpdateInfo | null> {
  if (updatePolicy === 'off') return null;
  if (env.NO_UPDATE_NOTIFIER) return null;
  if (env.CI) return null;

  const latest = await fetchLatestVersion(COLD_START_TIMEOUT_MS);
  if (latest === undefined) {
    // Inline fetch failed or timed out — fall back to the detached background
    // refresh so the NEXT launch at least has a warm cache to render from.
    spawnBackgroundCheck();
    return null;
  }

  writeUpdateCache(latest);

  const currentVersion = getVersion();
  if (isNewerVersion(currentVersion, latest)) {
    return { currentVersion, latestVersion: latest };
  }
  return null;
}

export function printUpdateBanner(info: UpdateInfo): void {
  // Invariant: style through the palette, never hand-rolled SGR literals. Raw
  // escapes bypass chalk's level gate, so they printed color even under
  // NO_COLOR / CI / a piped stderr, and they were invisible to `applyTheme()`.
  // I1: Show `afk update` rather than the raw npm command so a first-time user
  // sees a command they can type, not an npm incantation they cannot recognise.
  const hint = isMajorUpgrade(info.currentVersion, info.latestVersion)
    ? `Major release (may include breaking changes), not installed automatically.\n` +
      `See https://github.com/griffinwork40/agent-afk/releases/tag/v${info.latestVersion} ` +
      `then run \`afk update\` to install it`
    : 'Run `afk update` to install it';
  process.stderr.write(
    `\n${palette.warning(palette.bold('Update available:'))} ` +
    `${palette.dim(info.currentVersion)} → ${palette.bold(info.latestVersion)}\n` +
    `${palette.dim(hint)}\n`,
  );
}

const SEMVER_RE = /^\d+\.\d+\.\d+(-[\da-z.]+)?$/i;

/**
 * Write the pending-update marker that `checkPendingUpdate()` consumes on
 * the next launch to print a "Updated to vX.Y.Z" confirmation line.
 *
 * Exported so the foreground `afk update` command can drop the marker after
 * a successful install — without going through the silent auto-update path.
 */
export function writePendingUpdateMarker(targetVersion: string): void {
  if (!SEMVER_RE.test(targetVersion)) return;
  try {
    writeJsonFile(pendingPath(), {
      targetVersion,
      triggeredAt: Date.now(),
    }, { mode: 0o644, indent: 0 });
  } catch {
    // best-effort — confirmation is a nicety
  }
}

/**
 * Overwrite the update-check cache with a version learned directly from the
 * registry — used by `afk update` / `afk update --check`, which fetch the
 * latest version out-of-band (bypassing the cache). Without this, a manual
 * update leaves the passive notifier's cache frozen at its previous value
 * until the next TTL-driven background refresh, so the banner logic keeps
 * comparing against a stale `latestVersion`. Keeping the cache in sync here
 * makes the notifier honest immediately after a manual update.
 */
export function writeUpdateCache(latestVersion: string): void {
  if (!SEMVER_RE.test(latestVersion)) return;
  try {
    writeJsonFile(cachePath(), {
      latestVersion,
      checkedAt: Date.now(),
    }, { mode: 0o644, indent: 0 });
  } catch {
    // best-effort — a stale cache only affects notifier freshness
  }
}

/**
 * Synchronously-ish fetch the latest published version from npm. Returns
 * `undefined` on any network/parse failure so callers can degrade gracefully.
 *
 * Distinct from the background `spawnBackgroundCheck` path: this is awaited
 * inline by `afk update --check` and `afk update` when the user explicitly
 * asked for a current-version probe.
 */
export function fetchLatestVersion(
  timeoutMs: number = 5000,
  url: string = 'https://registry.npmjs.org/agent-afk/latest',
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (v: string | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    const doGet = (targetUrl: string, redirectsLeft: number): void => {
      try {
        const req = httpsGet(
          targetUrl,
          { headers: { Accept: 'application/json' } },
          (res) => {
            // Follow HTTP 301/302 redirects (up to 3 hops).
            if (
              (res.statusCode === 301 || res.statusCode === 302) &&
              typeof res.headers.location === 'string' &&
              redirectsLeft > 0
            ) {
              res.resume(); // drain and discard body
              doGet(res.headers.location, redirectsLeft - 1);
              return;
            }
            // Reject non-200 responses.
            if (res.statusCode !== 200) {
              res.resume();
              settle(undefined);
              return;
            }
            let data = '';
            let byteCount = 0;
            let truncated = false;
            res.on('data', (chunk: Buffer) => {
              if (truncated) return;
              byteCount += chunk.byteLength;
              if (byteCount > MAX_RESPONSE_BYTES) {
                truncated = true;
                req.destroy();
                settle(undefined);
                return;
              }
              data += chunk.toString('utf-8');
            });
            res.on('end', () => {
              if (truncated) return;
              try {
                const pkg = JSON.parse(data) as { version?: unknown };
                if (typeof pkg.version === 'string' && SEMVER_RE.test(pkg.version)) {
                  settle(pkg.version);
                  return;
                }
              } catch {
                // fall through
              }
              settle(undefined);
            });
          },
        );
        req.on('error', () => settle(undefined));
        req.setTimeout(timeoutMs, () => {
          req.destroy();
          settle(undefined);
        });
      } catch {
        settle(undefined);
      }
    };

    doGet(url, 3);
  });
}

export function triggerAutoUpdate(latestVersion: string): void {
  if (!SEMVER_RE.test(latestVersion)) return;
  // Never silently cross a major line (see isMajorUpgrade). Enforced here, at
  // the only function that spawns the background install, so no caller can
  // bypass it. The banner already told the user how to upgrade by hand.
  if (isMajorUpgrade(getVersion(), latestVersion)) return;
  // Debounce: a marker on disk means a prior install is still in flight (or
  // finished but not yet announced). Spawning a second `npm install -g` over
  // it races two installs against the same global package. checkPendingUpdate()
  // owns clearing the marker — on success, or once it is older than
  // PENDING_TTL_MS — at which point a fresh trigger is allowed through.
  if (existsSync(pendingPath())) return;
  // Resolve npm's JS entrypoint before writing the pending marker so that a
  // missing CLI causes a clean early-return rather than leaving a marker on
  // disk that debounces all future triggerAutoUpdate calls for PENDING_TTL_MS
  // with no install ever attempted.
  const npmCli = resolveNpmCli();
  if (npmCli === undefined) return;
  try {
    writePendingUpdateMarker(latestVersion);
    // I2: Use resolveNpmCli() so the install runs under the same Node that
    // launched afk, avoiding the bare `npm` name that hits npm.ps1 on Windows
    // and fails without shell:true (blocked since CVE-2024-27980). Fall back
    // to process.execPath with the script inline when the CLI cannot be found
    // so the auto-update degrades gracefully rather than crashing.
    // --allow-scripts=agent-afk is required on npm >=11.19, which began
    // silently skipping postinstall for packages not in allow-scripts.
    // The flag is safe on all npm versions agent-afk supports (npm >=10).
    // Run via `node <npm-cli.js>` — not bare `npm` — so Windows never needs
    // shell:true (which CVE-2024-27980 blocks) to resolve npm.ps1.
    // I3: windowsHide suppresses the console flash on Windows.
    const child = spawn(
      process.execPath,
      [npmCli, 'install', '-g', '--allow-scripts=agent-afk', `agent-afk@${latestVersion}`],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
  } catch {
    // silent — auto-update is best-effort
  }
}

export function checkPendingUpdate(): void {
  try {
    const raw = readFileSync(pendingPath(), 'utf-8');
    const pending = JSON.parse(raw) as PendingUpdate;
    if (typeof pending.targetVersion !== 'string') return;

    const current = getVersion();
    if (current === pending.targetVersion) {
      // Install landed: announce once, then clear the marker.
      unlinkSync(pendingPath());
      process.stderr.write(
        `${palette.success(palette.bold(`Updated to agent-afk v${current}`))}\n`,
      );
      return;
    }

    // Version still doesn't match the target. Either the background install is
    // genuinely in flight — keep the marker so triggerAutoUpdate() debounces —
    // or it never completed and the marker is stale, in which case clear it so
    // a fresh auto-update can be triggered.
    const triggeredAt = typeof pending.triggeredAt === 'number' ? pending.triggeredAt : 0;
    if (Date.now() - triggeredAt > PENDING_TTL_MS) {
      unlinkSync(pendingPath());
    }
  } catch {
    // no pending update or corrupt file — ignore
  }
}
