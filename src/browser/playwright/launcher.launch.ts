/**
 * One shutdown-aware Chromium launch for {@link BrowserLauncher} (#5878).
 * Kept out of `launcher.ts` so that file stays under the 350-code-line ceiling.
 *
 * Contract (launch outlives its caller): a launch may run a multi-minute
 * Chromium install that no caller's AbortSignal cancels, so it can still be
 * running when the launcher shuts down. `signal` is the launcher's shutdown
 * signal for the lifecycle this launch belongs to. Once it has aborted:
 *   - no further launch attempt starts (the retry after an install included);
 *   - a browser that lands anyway is closed and its egress proxy stopped
 *     rather than handed back;
 *   - the launch rejects with {@link LauncherShutDownError}, which callers
 *     must NOT latch (shutdown is not a launch failure).
 * Each launch owns its own {@link GuardedEgress}, so a late launch stopping
 * its proxy can never stop the proxy of a newer launch on a reused launcher.
 *
 * @module browser/playwright/launcher.launch
 */

import type { Browser, BrowserType } from 'playwright';
import { launchGuardedChromium, launchWithAutoInstall } from './auto-install.js';
import { GuardedEgress } from './egress-launch.js';

/** Rejection of a launch, or of a wait for one, after the launcher shut down. */
export class LauncherShutDownError extends Error {
  constructor() {
    super('the browser was shut down before its launch finished');
    this.name = 'LauncherShutDownError';
  }
}

export interface LaunchedBrowser {
  browser: Browser;
  egress: GuardedEgress;
}

/**
 * Launch Chromium (auto-installing it once if missing) unless `signal` aborts
 * first. `store` runs in the same tick as the final shutdown check, so no
 * `shutdown()` can slip between "still live" and "stored".
 */
export async function launchUnlessShutDown(
  headless: boolean,
  signal: AbortSignal,
  store: (launched: LaunchedBrowser) => void,
): Promise<Browser> {
  // Invariant: load playwright LAZILY, not at module top-level. The package
  // loads `browsers.json` via a dynamic filesystem read at init time, which
  // Next.js standalone file tracers (@vercel/nft) miss — producing an
  // incomplete copy that throws MODULE_NOT_FOUND on import (issue #1428). A
  // top-level `import { chromium } from 'playwright'` would force every
  // `import('agent-afk')` consumer to pay that init cost even when browser
  // tools are never used. Importing here confines the resolution to the
  // first browser launch and lets a missing package flow through the same
  // decoratePlaywrightLaunchError + latch path as a missing binary.
  const { chromium }: { chromium: BrowserType } = await import('playwright');
  const egress = new GuardedEgress();
  const attempt = (): Promise<Browser> => {
    if (signal.aborted) return Promise.reject(new LauncherShutDownError());
    return launchGuardedChromium(chromium, egress, headless);
  };
  // holdProcess: false — the launcher holds the installer per WAITER instead,
  // so a launch nobody waits for any more never keeps afk alive.
  const browser = await launchWithAutoInstall(attempt, { holdProcess: false });
  if (signal.aborted) {
    await browser.close().catch(() => undefined);
    await egress.stop();
    throw new LauncherShutDownError();
  }
  store({ browser, egress });
  return browser;
}
