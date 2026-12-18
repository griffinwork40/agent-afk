/**
 * Install-and-retry backstop for a missing Playwright Chromium binary (#5878).
 *
 * Each `playwright` version pins one Chromium build. postinstall downloads it
 * for global installs, but `afk update --no-restart` (`--ignore-scripts`), a
 * local checkout, or a wiped browser cache still leave the binary absent. Both
 * launch sites (`BrowserLauncher.ensureBrowser` and `afk browser login`) route
 * through {@link launchWithAutoInstall}: a launch that fails with Playwright's
 * "Executable doesn't exist" runs the BUNDLED Playwright CLI's
 * `install chromium` once, then retries the launch once.
 *
 * Contract: only the missing-binary failure triggers an install. A missing
 * `playwright` package, missing Linux system libraries, OOM and every other
 * launch error propagate untouched, because a download cannot cure them.
 *
 * Contract: the install child is spawned with `process.execPath` and an argv
 * array (no shell, so it runs on Windows), with stdio detached from the
 * terminal: a raw write from the child would corrupt the REPL's TUI.
 *
 * Invariant (caller budgets): the install is a module-level singleton that no
 * caller's AbortSignal or deadline cancels. Concurrent launches, from any
 * launcher or `afk browser login` in this process, share one child. A caller
 * that stops waiting leaves the download running to completion; only this
 * module's own {@link INSTALL_TIMEOUT_MS} kills it, and Playwright's install is
 * restartable after a kill (it writes its completion marker last and holds a
 * cross-process lock that dies with the process).
 *
 * @module browser/playwright/auto-install
 */

import { spawn } from 'node:child_process';
import type { Browser, BrowserType } from 'playwright';
import { env } from '../../config/env.js';
import { debugLog } from '../../utils/debug.js';
import { errorMessage } from '../../utils/errors.js';
import { isChromiumBinaryMissing, resolveBundledPlaywrightCli } from '../playwright-missing.js';
import type { GuardedEgress } from './egress-launch.js';

/** Upper bound on one install. The full build plus headless shell is ~250 MB. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Keep only the tail of the child's stderr for the failure reason. */
const STDERR_TAIL_CHARS = 600;

/** Minimal spawn surface, injectable for tests. */
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ['ignore', 'ignore', 'pipe']; windowsHide: boolean },
) => {
  stderr: { on(event: 'data', cb: (chunk: unknown) => void): unknown } | null;
  on(event: 'error', cb: (err: Error) => void): unknown;
  on(event: 'close', cb: (code: number | null, signal: string | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
};

export interface AutoInstallDeps {
  spawnFn?: SpawnFn;
  resolveCli?: () => string | undefined;
  /** Opt-out check; defaults to {@link autoInstallEnabled}. */
  enabled?: () => boolean;
  timeoutMs?: number;
}

/** `AFK_BROWSER_AUTO_INSTALL`: on unless set to `0`/`false`/`no`/`off`. */
export function autoInstallEnabled(): boolean {
  return parseAutoInstallFlag(env.AFK_BROWSER_AUTO_INSTALL);
}

/** Pure parser behind {@link autoInstallEnabled}: unset means on. */
export function parseAutoInstallFlag(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  return !['0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase());
}

let inflight: Promise<void> | undefined;

/** Test-only: forget a settled or abandoned in-flight install. */
export function resetAutoInstallState(): void {
  inflight = undefined;
}

function runInstall(cli: string, spawnFn: SpawnFn, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stderr = '';
    let timedOut = false;
    const child = spawnFn(process.execPath, [cli, 'install', 'chromium', '--no-progress'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.on('data', (chunk: unknown) => {
      stderr = (stderr + String(chunk)).slice(-STDERR_TAIL_CHARS);
    });
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      reject(new Error(`could not start the Playwright installer: ${err.message}`));
    });
    child.on('close', (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      if (timedOut) return reject(new Error(`the download did not finish within ${Math.round(timeoutMs / 1000)}s`));
      const tail = stderr.trim().split('\n').slice(-3).join(' ').trim();
      const status = code !== null ? `exit code ${code}` : `signal ${signal ?? 'unknown'}`;
      reject(new Error(`the installer failed (${status})${tail !== '' ? `: ${tail}` : ''}`));
    });
  });
}

/**
 * Run the bundled `playwright install chromium`, coalescing concurrent callers
 * onto one child. Resolves only after the installer exited 0.
 */
export function installChromium(deps: AutoInstallDeps = {}): Promise<void> {
  if (inflight !== undefined) return inflight;
  const cli = (deps.resolveCli ?? resolveBundledPlaywrightCli)();
  if (cli === undefined) {
    return Promise.reject(new Error('the bundled Playwright CLI could not be resolved'));
  }
  const p = runInstall(cli, deps.spawnFn ?? (spawn as unknown as SpawnFn), deps.timeoutMs ?? INSTALL_TIMEOUT_MS);
  inflight = p;
  const clear = (): void => {
    if (inflight === p) inflight = undefined;
  };
  p.then(clear, clear);
  return p;
}

export interface LaunchWithAutoInstallOptions extends AutoInstallDeps {
  /** Called once, just before the install starts (CLI status line). */
  onInstallStart?: () => void;
  /** Called once, after the install exited successfully. */
  onInstallDone?: () => void;
}

/**
 * Run `attempt`; if it fails because the Chromium binary is missing and
 * auto-install is enabled, install once and run `attempt` exactly once more.
 *
 * `attempt` must be self-contained and restartable: it owns any per-launch
 * setup and teardown (the launcher's egress proxy is started inside it and
 * stopped in its own catch, so the retry starts a fresh one).
 *
 * When the install fails the ORIGINAL launch error is rethrown with a note
 * naming the attempt and its reason, and it still carries Playwright's
 * "Executable doesn't exist" text, so `decoratePlaywrightLaunchError` appends
 * the manual install hint exactly as before.
 */
export async function launchWithAutoInstall<T>(
  attempt: () => Promise<T>,
  opts: LaunchWithAutoInstallOptions = {},
): Promise<T> {
  try {
    return await attempt();
  } catch (err: unknown) {
    if (!isChromiumBinaryMissing(err) || !(opts.enabled ?? autoInstallEnabled)()) throw err;
    debugLog('[browser] chromium binary missing; running bundled playwright install chromium');
    opts.onInstallStart?.();
    try {
      await installChromium(opts);
    } catch (installErr: unknown) {
      debugLog('[browser] automatic chromium install failed', installErr);
      throw new Error(
        `${errorMessage(err)}\n\nAn automatic Chromium install was attempted and failed: ${errorMessage(installErr)}`,
        { cause: err },
      );
    }
    opts.onInstallDone?.();
    return await attempt();
  }
}

/**
 * One guarded launch attempt, restartable by construction: start the egress
 * proxy, launch, and stop the proxy again if either step throws, so a failed
 * attempt never leaks it and the retry starts a fresh one. Shared by both
 * launch sites as the `attempt` passed to {@link launchWithAutoInstall}.
 */
export async function launchGuardedChromium(
  chromium: Pick<BrowserType, 'launch'>,
  egress: Pick<GuardedEgress, 'start' | 'stop'>,
  headless: boolean,
): Promise<Browser> {
  try {
    return await chromium.launch(await egress.start(headless));
  } catch (err: unknown) {
    await egress.stop(); // a failed launch must not leak the proxy
    throw err;
  }
}

/**
 * Wait for `launch` (an `ensureBrowser()` promise) but give up when `signal`
 * aborts. Only the WAIT is abandoned: the launch, and any Chromium install it
 * is running, keeps going in the background and leaves a live browser behind
 * for the next call, so a caller's short budget (web_scrape's render
 * fallback) never cancels a download half-way or latches on a timeout.
 */
export function untilAborted<T>(launch: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  // Already aborted: keep the caller's own pre-abort short-circuit (it tears
  // down what it built); only an abort that lands DURING the wait races here.
  if (signal === undefined || signal.aborted) return launch;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      launch.catch(() => undefined); // settles later with nobody awaiting it
      reject(new Error('render aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    launch.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
