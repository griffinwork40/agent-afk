#!/usr/bin/env node
/**
 * postinstall.mjs — Runs after `npm install` to check whether the npm bin
 * directory is on PATH and prints a remediation hint if not.
 *
 * Named export `detectPathGap` is a pure function for unit testing.
 * The main block is guarded by an import.meta.url check so this file can be
 * imported in tests without triggering the subprocess/print side-effects.
 *
 * Always exits 0 — never fails an install.
 */

import { execSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromiumInstallNotice, maybeInstallChromium } from './postinstall-chromium.mjs';

// ─── Module-scope derived paths ────────────────────────────────────────────
// Computed once so restartLaunchdServices and the main block share the same
// decoded, symlink-resolved package root rather than each re-deriving it.
// fileURLToPath decodes percent-encoded characters (e.g. spaces → %20) that
// new URL().pathname leaves encoded and that path.join then mis-handles.
const _pkgRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');

// ─── Exported helpers ───────────────────────────────────────────────────────

/**
 * Pure function. Returns true when this module is the Node.js entry-point
 * (i.e. run directly, not imported). Accepts the two pieces of identity as
 * parameters so it can be unit-tested with arbitrary values.
 *
 * Comparison uses fileURLToPath (not a raw `file://` string) so that
 * percent-encoded characters in the install path — e.g. `/my%20dir/` — do not
 * cause a false negative. realpathSync resolves symlinks in argv[1] so that
 * globally-installed bins (typically symlinked into /usr/local/bin) compare
 * equal to the real file recorded in import.meta.url.
 *
 * @param {string} metaUrl  - import.meta.url of the calling module.
 * @param {string} [argv1]  - process.argv[1]; may be absent or non-existent.
 * @returns {boolean}
 */
export function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return fileURLToPath(metaUrl) === realpathSync(argv1);
  } catch {
    // argv[1] does not exist on disk (e.g. a piped script, a test runner
    // that synthesises a path). Fall back to a plain string comparison so
    // the guard never throws at module evaluation time.
    return fileURLToPath(metaUrl) === argv1;
  }
}

/**
 * Pure function. Determines whether the npm bin directory is on PATH.
 *
 * @param {string} prefix   - Result of `npm config get prefix` (may have trailing slash)
 * @param {string} pathEnv  - The PATH string to check against (e.g. process.env.PATH)
 * @returns {{ onPath: boolean, binDir: string }}
 */
export function detectPathGap(prefix, pathEnv) {
  const normalizedPrefix = prefix.trim().replace(/\/$/, '');
  const binDir = `${normalizedPrefix}/bin`;
  const pathParts = (pathEnv ?? '').split(':').map((p) => p.replace(/\/$/, ''));
  const onPath = pathParts.includes(binDir);
  return { onPath, binDir };
}

/**
 * Pure function. Determines whether this postinstall run is part of a global
 * package install (`npm install -g` / `pnpm add -g`) as opposed to a local
 * dev-checkout `pnpm install` or a worktree install.
 *
 * Detection uses two independent signals and fails CLOSED toward NOT-global
 * (i.e. no restart) whenever either signal is uncertain:
 *
 *   1. npm_config_global env var — npm and pnpm both set this to the string
 *      "true" for every global install. A local `pnpm install` inside a repo
 *      never sets it. This is the primary, cheapest signal.
 *
 *   2. git-worktree presence check — if the package root contains a .git
 *      entry (file or directory) it is a source checkout or managed worktree,
 *      never a globally-installed package. A global install lands under
 *      node_modules inside the global npm prefix, never inside a git tree.
 *      This is a belt-and-suspenders guard: even if npm_config_global were
 *      wrong or missing, a .git marker unambiguously rules out a global install.
 *
 * History: Daemon was unconditionally restarted on every postinstall.
 * A cron job that ran `pnpm install` inside a repo worktree triggered this
 * path and restarted the running daemon mid-session, orphaning 438 subagents
 * and leaving the daemon stopped. The guard introduced here ensures restarts
 * occur ONLY for genuine global upgrades. See PR #2195.
 *
 * @param {string}   pkgRoot   - Absolute path to the package root.
 * @param {object}   [env]     - Environment variable bag; defaults to process.env.
 * @param {function} [existsFn] - Injectable fs.existsSync for testing.
 * @returns {boolean} true only when both signals confirm a global install.
 */
export function isGlobalInstall(pkgRoot, env = process.env, existsFn = existsSync) {
  // Signal 1: npm/pnpm lifecycle env var. Absent or non-"true" → not global.
  if (env['npm_config_global'] !== 'true') return false;

  // Signal 2: .git marker. Present → source checkout / worktree → not global.
  const gitMarker = join(pkgRoot, '.git');
  if (existsFn(gitMarker)) return false;

  return true;
}

/**
 * Pure function. Attempts to SIGTERM a daemon whose PID is written in the
 * given file. All errors are silently discarded — this is best-effort cleanup
 * that must never fail an install.
 *
 * NOTE: the install flow no longer calls this. SIGTERM'ing a manually-started
 * bot left it dead with nothing to relaunch it (postinstall cannot reliably
 * spawn a detached long-lived process). The main block now NOTIFIES instead
 * (see isManualBotRunning). Retained as a tested, reusable utility.
 *
 * @param {string} pidFilePath   - Full path to the PID file to read.
 * @param {function} [killFn]    - Injectable kill function; defaults to process.kill.
 *                                 Pass a stub in tests to avoid needing process.kill.
 */
export function killStaleDaemon(pidFilePath, killFn = process.kill) {
  try {
    const raw = readFileSync(pidFilePath, 'utf8').trim();
    const pid = parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 0) return;
    killFn(pid, 'SIGTERM');
  } catch {
    // File missing, non-numeric PID, ESRCH, EPERM, any other error — discard.
  }
}

/**
 * Read-only probe: is a *manually-started* telegram bot still alive? Only the
 * `afk telegram start` path records a child PID in bot.pid; a launchd-supervised
 * bot does NOT (launchd owns its PID — see src/service/launchd/paths.ts), so a
 * non-null result here always means a manual bot — exactly the instance the
 * launchd kickstart below cannot reach.
 *
 * Unlike the manager's isRunning(), this does NOT unlink a stale PID file:
 * postinstall must not mutate runtime state. Returns the live PID, or null when
 * the file is missing/malformed or the process is gone.
 *
 * @param {string} pidFilePath
 * @param {function} [probeFn]   - Injectable existence probe; defaults to process.kill.
 * @returns {number|null}
 */
export function isManualBotRunning(pidFilePath, probeFn = process.kill) {
  try {
    const raw = readFileSync(pidFilePath, 'utf8').trim();
    const pid = parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    probeFn(pid, 0); // signal 0 = existence check; delivers no signal
    return pid;
  } catch {
    // File missing, non-numeric PID, ESRCH, EPERM — treat as not-running.
    return null;
  }
}

/**
 * Pure function. Encapsulates the platform + isGlobalInstall gate that guards
 * daemon restarts in the main block. Extracted so unit tests can exercise the
 * decision logic without running the `isMain` block.
 *
 * The function returns the array of labels that were restarted (empty when the
 * guard fires and the restart is skipped), mirroring restartLaunchdServices.
 *
 * @param {object}   [opts]
 * @param {string}   [opts.platform]    - Platform string; defaults to process.platform.
 * @param {object}   [opts.env]         - Environment variable bag; defaults to process.env.
 * @param {string}   [opts.pkgRoot]     - Absolute path to the package root.
 * @param {function} [opts.existsFn]    - Injectable fs.existsSync for isGlobalInstall.
 * @param {function} [opts.restartFn]   - Injectable restartLaunchdServices; defaults to the module export.
 * @returns {string[]} Labels that were restarted, or [] when the guard fires.
 */
export function maybeRestartServices(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const pkgRoot =
    opts.pkgRoot ?? fileURLToPath(new URL('..', import.meta.url));
  const existsFn = opts.existsFn ?? existsSync;
  const restartFn = opts.restartFn ?? restartLaunchdServices;

  if (platform !== 'darwin') return [];
  if (!isGlobalInstall(pkgRoot, env, existsFn)) return [];

  try {
    return restartFn({ labels: ['com.afk.daemon'] });
  } catch {
    // restartLaunchdServices is already fail-open; belt-and-suspenders.
    return [];
  }
}

/**
 * Restart installed AFK launchd services so they pick up the just-installed
 * code. A long-running Node process keeps the OLD module graph in memory after
 * `npm install -g` overwrites the files on disk; only a restart swaps it.
 * `launchctl kickstart -k` kills and relaunches the job against the (now
 * updated) on-disk entrypoint.
 *
 * When dist/cli.mjs is available, this function delegates to
 * `node <dist>/cli.mjs service restart <name>` which internally upgrades
 * the plist (if stale) and uses the correct launchctl reload strategy
 * (bootout+bootstrap for an upgraded plist, kickstart for unchanged).
 * Without the CLI, falls back to raw `launchctl kickstart -k`.
 * The restart is best-effort — a failure is swallowed so the install never fails.
 *
 * Fail-open and best-effort: a service whose plist is absent is skipped (never
 * installed as a service); a launchctl error (job not loaded, launchctl wedged)
 * is swallowed so the install never fails. macOS only — the caller gates on
 * platform; elsewhere ~/Library/LaunchAgents won't exist so nothing restarts.
 *
 * Invariant: the daemon is NOT stateless. It may be mid-run on one or more
 * scheduled agent sessions. This function MUST only be called from a global
 * package upgrade path (verified by isGlobalInstall()) — never from a local
 * `pnpm install` inside a source checkout or worktree. The caller in the main
 * block enforces this via isGlobalInstall(); callers in tests must pass stubs
 * for execFn/restartFn so real launchctl is never invoked.
 *
 * Label / path / domain conventions mirror src/service/launchd/paths.ts
 * (labelFor → `com.afk.<name>`, plist under ~/Library/LaunchAgents, guiDomain →
 * `gui/<uid>`). Kept in sync by hand — this plain .mjs cannot import the
 * compiled TS helpers.
 *
 * @param {object}   [opts]
 * @param {string}   [opts.home]      - Home dir; defaults to os.homedir().
 * @param {number}   [opts.uid]       - Numeric uid; defaults to process.getuid().
 * @param {string[]} [opts.labels]    - launchd labels to consider.
 * @param {function} [opts.existsFn]  - Injectable plist existence check.
 * @param {function} [opts.execFn]    - Injectable launchctl runner; receives the argv array.
 * @param {function} [opts.restartFn] - Injectable CLI restart runner; receives (node, cliMjs, name).
 *                                      Defaults to execFileSync. Pass a no-op stub in tests.
 * @returns {string[]} labels that were successfully restarted.
 */
export function restartLaunchdServices(opts = {}) {
  const home = opts.home ?? homedir();
  const uid =
    opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501);
  const labels = opts.labels ?? ['com.afk.telegram', 'com.afk.daemon'];
  const existsFn = opts.existsFn ?? existsSync;
  const execFn =
    opts.execFn ??
    ((argv) =>
      execFileSync('launchctl', argv, {
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 8000,
      }));

  // Resolve the path to dist/cli.mjs relative to this script so we can invoke
  // `afk service upgrade <name>` via the just-installed compiled CLI. This is
  // the only way a plain .mjs postinstall script can reach the compiled TS
  // helpers — it cannot import them directly.
  //
  // __dirname equivalent for ESM: derive from import.meta.url.
  // scripts/postinstall.mjs → dist/cli.mjs (package root / dist/).
  // fileURLToPath is used (not .pathname) so percent-encoded characters in the
  // path are decoded correctly — e.g. a space-containing install dir on macOS.
  const pkgRoot = _pkgRoot;
  const cliMjs = join(pkgRoot, 'dist', 'cli.mjs');

  // Invariant: `afk service restart` is the correct single command — it
  // internally runs upgradeService() and then chooses bootout+bootstrap
  // (when the plist was rewritten) or kickstart -k (when unchanged).
  // Calling upgrade then kickstart separately would leave the old launchd
  // in-memory definition active even after the plist file was rewritten.
  const restartFn =
    opts.restartFn ??
    ((node, cli, name) =>
      execFileSync(node, [cli, 'service', 'restart', name], {
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 15000,
      }));

  const restarted = [];
  for (const label of labels) {
    const plist = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    if (!existsFn(plist)) continue; // not installed as a service

    // Derive the short service name from the reverse-DNS label (mirrors labelFor()).
    const name = label.replace(/^com\.afk\./, '');

    // Best-effort restart via the compiled CLI. `afk service restart`
    // handles plist upgrade + the correct launchctl reload strategy
    // (bootout+bootstrap when upgraded, kickstart when unchanged).
    // Falls back to raw kickstart when dist/cli.mjs is unavailable
    // (e.g. source checkout without a build).
    let restarted_via_cli = false;
    if (existsFn(cliMjs)) {
      try {
        restartFn(process.execPath, cliMjs, name);
        restarted_via_cli = true;
        restarted.push(label);
      } catch {
        // CLI restart failed — fall through to raw kickstart.
      }
    }

    if (!restarted_via_cli) {
      try {
        execFn(['kickstart', '-k', `gui/${uid}/${label}`]);
        restarted.push(label);
      } catch {
        // Job not loaded, or launchctl errored — skip; install must not fail.
      }
    }
  }
  return restarted;
}

// ─── Main block ─────────────────────────────────────────────────────────────
// Guard: only run when executed directly (not when imported by tests).
// isMainModule() handles percent-encoded paths and symlinked global bins
// correctly; the raw `file://${process.argv[1]}` comparison it replaces
// would return false when the install path contains spaces or other chars
// that import.meta.url encodes as percent-sequences.
const isMain =
  typeof process !== 'undefined' &&
  typeof process.argv !== 'undefined' &&
  isMainModule(import.meta.url, process.argv[1]);

if (isMain) {
  // The PATH hint and service steps are only meaningful on macOS/Linux; the
  // Chromium download at the end runs on every platform.
  if (process.platform !== 'win32') runPosixSteps();

  // LAST step, so the service restarts above are not delayed by a download.
  runChromiumStep();

  process.exit(0);
}

/**
 * The postinstall Chromium step (#5878). Global installs only (the same
 * isGlobalInstall() guard as the service restarts: a worktree `pnpm install`
 * must not pull ~250 MB). Synchronous, bounded and fail-open; see
 * scripts/postinstall-chromium.mjs. Dependencies are injectable for tests.
 *
 * @param {object}   [deps]
 * @param {boolean}  [deps.global]  - Defaults to isGlobalInstall(package root).
 * @param {function} [deps.install] - Defaults to maybeInstallChromium.
 * @param {function} [deps.write]   - Defaults to process.stdout.write.
 * @returns {string} The install outcome ('failed' if anything threw).
 */
export function runChromiumStep(deps = {}) {
  try {
    const global = deps.global ?? isGlobalInstall(_pkgRoot);
    const outcome = (deps.install ?? maybeInstallChromium)({ global });
    const notice = chromiumInstallNotice(outcome);
    if (notice !== '') (deps.write ?? ((s) => process.stdout.write(s)))(notice);
    return outcome;
  } catch {
    return 'failed'; // Never fail the install.
  }
}

function runPosixSteps() {
  try {
    const prefix = execSync('npm config get prefix', {
      timeout: 2000,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const { onPath, binDir } = detectPathGap(prefix, process.env['PATH'] ?? '');

    if (!onPath) {
      const shell = process.env['SHELL'] ?? '';
      const rcFile = shell.includes('zsh')
        ? '~/.zshrc'
        : shell.includes('fish')
          ? '~/.config/fish/config.fish'
          : '~/.bashrc';

      const exportLine =
        shell.includes('fish')
          ? `fish_add_path ${binDir}`
          : `export PATH="${binDir}:$PATH"`;

      process.stdout.write(
        [
          '',
          '┌─────────────────────────────────────────────────────────────┐',
          '│  agent-afk: npm bin directory is not on your PATH          │',
          '│                                                             │',
          `│  Run this to fix it:                                        │`,
          `│    echo '${exportLine}' >> ${rcFile}`,
          '│    source ' + rcFile + '                                              │',
          '│                                                             │',
          '│  Or add this line to your shell profile manually:          │',
          `│    ${exportLine}`,
          '└─────────────────────────────────────────────────────────────┘',
          '',
        ].join('\n'),
      );
    }
  } catch {
    // execSync failed (npm not found, timeout, etc.) — silently ignore.
  }

  // Bring already-running AFK services onto the just-installed code. A long
  // running process keeps the old module graph in memory after npm overwrites
  // the files on disk — only a restart swaps it.
  //
  // Invariant: the telegram service is EXCLUDED from postinstall restart.
  // `launchctl kickstart -k` sends SIGTERM which kills all active sessions
  // mid-turn — the relaunched binary starts cold and cannot resume them. The
  // telegram bot has its own version-drift watchdog (stats-ticker.ts) that
  // detects the on-disk version mismatch within 5 minutes and exits ONLY when
  // no session is mid-turn (or after a bounded deferral window). Restarting it
  // here bypasses that session-safety logic and is the root cause of "sessions
  // that work but never respond" — see telegram-stuck-diagnosis.md.
  //
  // Invariant: the daemon may be mid-run on scheduled agent sessions and is
  // NOT safe to restart unconditionally. Service restart is only correct for a
  // global package upgrade (`npm install -g`). A local `pnpm install` inside a
  // source checkout or managed worktree must NEVER trigger a restart — doing so
  // kills any in-flight sessions owned by that daemon. The isGlobalInstall()
  // guard inside maybeRestartServices enforces this; it fails closed toward NOT
  // restarting whenever either detection signal is absent or ambiguous.
  try {
    const restarted = maybeRestartServices({ pkgRoot: _pkgRoot });
    if (restarted.length > 0) {
      const names = restarted.map((l) => l.replace(/^com\.afk\./, '')).join(', ');
      process.stdout.write(
        `\n↻ Restarted AFK service(s) onto the new version: ${names}\n`,
      );
    }
  } catch {
    // maybeRestartServices is already fail-open; belt-and-suspenders.
  }
  // 2. A manually-started telegram bot (`afk telegram start`) is not supervised
  //    by launchd, so we cannot relaunch it safely from an npm lifecycle script.
  //    Earlier versions SIGTERM'd it here, which left it dead with nothing to
  //    bring it back. Notify instead so the user can restart it deliberately.
  try {
    const afkHome = process.env['AFK_HOME'] ?? join(homedir(), '.afk');
    const botPidPath = join(afkHome, 'state', 'telegram', 'bot.pid');
    const manualPid = isManualBotRunning(botPidPath);
    if (manualPid !== null) {
      process.stdout.write(
        `\n⚠ A manually-started telegram bot (PID ${manualPid}) is still running the previous version.\n` +
          `  Restart it to apply the update:  afk telegram restart\n`,
      );
    }
  } catch {
    // Best-effort notice — never block the install.
  }
}
