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
 * array (no shell, so it runs on Windows), with stdout and stderr going to a
 * temp log file, never the terminal: a raw write from the child would corrupt
 * the REPL's TUI. On failure the log's tail is the reported reason.
 *
 * Contract (process lifetime): the child is `detached` and holds no pipe to
 * this process, so when afk exits mid-install the download runs to completion
 * on its own instead of dying on a closed pipe (otherwise a one-shot run whose
 * budget is shorter than the download would restart it on every run and never
 * finish). The child's handle is referenced only while somebody is WAITING
 * for it ({@link holdInstall}): `afk browser login` and a tool call blocked on
 * the launch keep the process alive, but once every waiter has gone (abort,
 * launcher shutdown) the handle is unref'd and a one-shot `afk chat` exits by
 * draining its event loop. While afk is alive the {@link INSTALL_TIMEOUT_MS}
 * bound still kills it.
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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, BrowserType } from 'playwright';
import { env } from '../../config/env.js';
import { debugLog } from '../../utils/debug.js';
import { errorMessage } from '../../utils/errors.js';
import { isChromiumBinaryMissing, resolveBundledPlaywrightCli } from '../playwright-missing.js';
import type { GuardedEgress } from './egress-launch.js';

/** Upper bound on one install. The full build plus headless shell is ~250 MB. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Keep only the tail of the installer's log for the failure reason. */
const LOG_TAIL_CHARS = 600;

/** Where the installer's stdout/stderr go: a file, or nowhere if it cannot be opened. */
type InstallOutput = number | 'ignore';

/** Minimal spawn surface, injectable for tests. */
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ['ignore', InstallOutput, InstallOutput]; detached: true; windowsHide: true },
) => {
  on(event: 'error', cb: (err: Error) => void): unknown;
  on(event: 'close', cb: (code: number | null, signal: string | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
  ref(): void;
  unref(): void;
};

export interface AutoInstallDeps {
  spawnFn?: SpawnFn;
  resolveCli?: () => string | undefined;
  /** Opt-out check; defaults to {@link autoInstallEnabled}. */
  enabled?: () => boolean;
  timeoutMs?: number;
  /** Directory for the installer's log file; defaults to `os.tmpdir()`. */
  logDir?: string;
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
/** The running installer, while one runs; its ref state follows {@link holds}. */
let activeChild: ReturnType<SpawnFn> | undefined;
/** Number of callers currently waiting for an install (or a launch running one). */
let holds = 0;

/** Test-only: forget a settled or abandoned in-flight install. */
export function resetAutoInstallState(): void {
  inflight = undefined;
  activeChild = undefined;
  holds = 0;
}

function applyHolds(): void {
  if (holds > 0) activeChild?.ref();
  else activeChild?.unref();
}

/**
 * Declare that the caller is waiting for any install this process runs, so
 * the installer keeps the event loop alive meanwhile. Returns an idempotent
 * release. With no holds left, the installer never keeps afk alive.
 */
export function holdInstall(): () => void {
  holds += 1;
  applyHolds();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    applyHolds();
  };
}

/** Open a fresh log file for one install; `'ignore'` if that is impossible. */
function openInstallLog(logDir: string): { file: string | undefined; fd: InstallOutput } {
  // History: use 'wx' (O_CREAT | O_EXCL) so a pre-existing path or planted
  // symlink causes EEXIST rather than silently truncating the target file.
  // On collision the install continues with output discarded (fd: 'ignore').
  const file = path.join(logDir, `afk-chromium-install-${process.pid}-${Date.now()}.log`);
  try {
    return { file, fd: fs.openSync(file, 'wx') };
  } catch (err: unknown) {
    debugLog('[browser] could not open the chromium install log', err);
    return { file: undefined, fd: 'ignore' };
  }
}

/** Last lines of the install log (the failure reason), then delete the log. */
function takeLogTail(file: string | undefined): string {
  if (file === undefined) return '';
  try {
    const tail = fs.readFileSync(file, 'utf8').slice(-LOG_TAIL_CHARS);
    return tail.trim().split('\n').slice(-3).join(' ').trim();
  } catch {
    return '';
  } finally {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Best-effort: a leftover log in the temp dir is harmless.
    }
  }
}

function runInstall(cli: string, spawnFn: SpawnFn, timeoutMs: number, logDir: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timedOut = false;
    const log = openInstallLog(logDir);
    let child: ReturnType<SpawnFn>;
    try {
      child = spawnFn(process.execPath, [cli, 'install', 'chromium', '--no-progress'], {
        stdio: ['ignore', log.fd, log.fd],
        detached: true,
        windowsHide: true,
      });
    } catch (err: unknown) {
      takeLogTail(log.file);
      reject(new Error(`could not start the Playwright installer: ${errorMessage(err)}`));
      return;
    } finally {
      // The child holds its own copy of the descriptor; ours is not needed.
      if (typeof log.fd === 'number') fs.closeSync(log.fd);
    }
    // Referenced only while somebody waits (holdInstall); detached, so the
    // download outlives afk if afk exits first.
    activeChild = child;
    applyHolds();
    const done = (): void => {
      if (activeChild === child) activeChild = undefined;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      done();
      takeLogTail(log.file);
      reject(new Error(`could not start the Playwright installer: ${err.message}`));
    });
    child.on('close', (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      done();
      const tail = takeLogTail(log.file);
      if (code === 0) return resolve();
      if (timedOut) return reject(new Error(`the download did not finish within ${Math.round(timeoutMs / 1000)}s`));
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
  const spawnFn = deps.spawnFn ?? (spawn as unknown as SpawnFn);
  const p = runInstall(cli, spawnFn, deps.timeoutMs ?? INSTALL_TIMEOUT_MS, deps.logDir ?? os.tmpdir());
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
  /**
   * Hold the process open while this call waits for the install (default
   * true: a foreground caller such as `afk browser login`). The launcher
   * passes false and holds per waiter instead ({@link untilAborted}), so an
   * abandoned launch never keeps afk alive.
   */
  holdProcess?: boolean;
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
    const isEnabled = opts.enabled ?? autoInstallEnabled;
    if (!isChromiumBinaryMissing(err) || !isEnabled()) throw err;
    debugLog('[browser] chromium binary missing; running bundled playwright install chromium');
    opts.onInstallStart?.();
    const release = opts.holdProcess === false ? undefined : holdInstall();
    try {
      await installChromium(opts);
    } catch (installErr: unknown) {
      debugLog('[browser] automatic chromium install failed', installErr);
      throw new Error(
        `${errorMessage(err)}\n\nAn automatic Chromium install was attempted and failed: ${errorMessage(installErr)}`,
        { cause: err },
      );
    } finally {
      release?.();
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

/** A reason to stop waiting: the signal, and the error the wait rejects with. */
export type WaitStop = readonly [signal: AbortSignal | undefined, error: () => Error];

/**
 * Wait for `launch` (an `ensureBrowser()` launch) but give up as soon as any
 * `stops` signal aborts, rejecting with that stop's error. Only the WAIT is
 * abandoned: the launch, and any Chromium install it is running, keeps going
 * in the background and leaves a live browser behind for the next call, so a
 * caller's short budget (web_scrape's render fallback) never cancels a
 * download half-way or latches on a timeout.
 *
 * While waiting, the caller holds the installer's event-loop reference
 * ({@link holdInstall}); giving up or settling releases it, so an abandoned
 * install never keeps afk alive.
 */
export function untilAborted<T>(launch: Promise<T>, ...stops: WaitStop[]): Promise<T> {
  // Already aborted: keep the caller's own pre-abort short-circuit (it tears
  // down what it built); only an abort that lands DURING the wait races here.
  // Such a caller is not waiting on our account, so it takes no hold.
  if (stops.some(([signal]) => signal?.aborted === true)) return launch;
  const release = holdInstall();
  return new Promise<T>((resolve, reject) => {
    const listeners: Array<() => void> = [];
    const finish = (): void => {
      release();
      listeners.forEach((off) => off());
    };
    for (const [signal, error] of stops) {
      if (signal === undefined) continue;
      const onAbort = (): void => {
        finish();
        launch.catch(() => undefined); // settles later with nobody awaiting it
        reject(error());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      listeners.push(() => signal.removeEventListener('abort', onAbort));
    }
    launch.then(
      (v) => { finish(); resolve(v); },
      (e: unknown) => { finish(); reject(e); },
    );
  });
}
