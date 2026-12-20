/**
 * Playwright-backed browser launcher.
 *
 * Wraps a single Playwright `Browser` instance and a `Map` of session-scoped
 * `BrowserContext`s. The design enforces the lifecycle contract from
 * `src/browser/provider.ts`:
 *
 *   – ONE Browser per AFK process (created lazily on first `ensureBrowser`).
 *   – N BrowserContexts, one per `AgentSession`, keyed by `sessionId`.
 *   – ONE Page per context (the "single-tab" invariant of Phase 1).
 *
 * @module browser/playwright/launcher
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileAsync } from '../../utils/atomic-write.js';
import type { Browser, BrowserContext, Dialog, Page, Request, Response } from 'playwright';
import type { BrowserConfig } from '../types.js';
import { decoratePlaywrightLaunchError } from '../playwright-missing.js';
import { getBrowserStorageStatePath } from '../../paths.js';
import { debugLog } from '../../utils/debug.js';
import { registerCleanup } from '../../utils/cleanupRegistry.js';
import { installRenderRouteGuard, renderRefusalError, watchEgressRefusals } from './egress-gate.js';
import type { GuardedEgress, RefusalLog } from './egress-launch.js';
import { untilAborted, type WaitStop } from './auto-install.js';
import { LauncherShutDownError, launchUnlessShutDown } from './launcher.launch.js';

// ---------------------------------------------------------------------------
// Close-with-fallback timeout
// ---------------------------------------------------------------------------

/**
 * How long (ms) to wait for `context.close()` to resolve before assuming
 * Chromium has frozen and sending SIGKILL to the browser process.
 *
 * 3 s is long enough for a normal teardown but short enough that a hung
 * render doesn't block the parent process for more than a few seconds when
 * a subagent times out.
 */
const CONTEXT_CLOSE_TIMEOUT_MS = 3_000;

// Playwright's serialized cookies + localStorage. `newContext({ storageState })`
// accepts exactly this shape, so reusing the method's return type keeps the
// vault save/restore round-trip type-safe without importing a named symbol.
type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

// ---------------------------------------------------------------------------
// Version resolution
// ---------------------------------------------------------------------------

// In bundled (esbuild) builds, `__AFK_VERSION__` is replaced at compile time
// via esbuild's `define` option (see scripts/build-dist.mjs). Declared here so
// tsc accepts the reference; it is undefined in dev/tsx/vitest runs.
declare const __AFK_VERSION__: string | undefined;

// Contract: resolve once at module load time. Falls back to 'unknown' without
// crashing the process.
function resolveAFKVersion(): string {
  // Build-time injected literal — the source of truth in the published binary,
  // where this module is bundled into dist/cli.mjs and import.meta.dirname
  // points at dist/, so the relative package.json walk below would miss.
  try {
    if (typeof __AFK_VERSION__ === 'string' && __AFK_VERSION__.length > 0) {
      return __AFK_VERSION__;
    }
  } catch {
    // ReferenceError where the define wasn't applied (dev/tsx) — fall through.
  }

  // Dev fallback (tsx / vitest): import.meta.dirname is the real source dir,
  // and the package.json is three directories above src/browser/playwright/.
  try {
    const pkgPath = path.resolve(import.meta.dirname, '../../../package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed['version'] === 'string' ? parsed['version'] : 'unknown';
  } catch {
    return 'unknown';
  }
}

const AFK_VERSION: string = resolveAFKVersion();

// ---------------------------------------------------------------------------
// Internal per-session state
// ---------------------------------------------------------------------------

interface SessionEntry {
  context: BrowserContext;
  page: Page | undefined;
  consoleErrors: number;
  lastHttpStatus: number | null;
  openDialog: Dialog | undefined;
}

// ---------------------------------------------------------------------------
// BrowserLauncher
// ---------------------------------------------------------------------------

/**
 * Wraps a Playwright Browser + a map of session-scoped BrowserContexts.
 * One instance per AFK process — created lazily by `registry.ts`.
 *
 * Invariant: `this.browser` is either undefined (not yet launched / after
 * shutdown) or a connected `Browser` object. Any code path that reads
 * `this.browser` without going through `ensureBrowser()` MUST check
 * `isBrowserActive()` first.
 */
export class BrowserLauncher {
  private readonly config: BrowserConfig;

  // Undefined until first `ensureBrowser()` call, or after `shutdown()`.
  private browser: Browser | undefined;

  // Per-session state. Map.get() returns `SessionEntry | undefined` under
  // noUncheckedIndexedAccess — all callsites guard the return value.
  private readonly sessions = new Map<string, SessionEntry>();

  // Guards against concurrent `ensureBrowser` calls racing to launch a
  // second browser process.
  private launchPromise: Promise<Browser> | undefined;

  // Latched launch failure — see the "Launch-failure latch" section below.
  // Wrapped in an object rather than stored bare so "no latch" is distinct from
  // "latched an undefined throw"; `unknown` alone conflates the two.
  private launchFailure: { error: unknown } | undefined;

  // Set to true by `shutdown()` so a second call no-ops cleanly; a launch
  // started after it (legitimate reuse) re-arms it.
  private shutdownComplete = false;

  // Invariant: aborted by `shutdown()` and then replaced, so each launch
  // carries the signal of the lifecycle it started in. A launch outliving its
  // lifecycle (abandoned mid-install) never stores a browser (launcher.launch.ts).
  private lifecycle = new AbortController();

  // Guarded egress proxy (#2301) of the live browser: started before, and
  // stopped with, Chromium. Owned per launch, so undefined until one succeeds.
  private egress: GuardedEgress | undefined;

  constructor(config: BrowserConfig) {
    this.config = config;
  }

  // -------------------------------------------------------------------------
  // Launch-failure latch
  // -------------------------------------------------------------------------

  /*
   * Invariant: the latch holds the DECORATED launch error — the one carrying
   * the install command built by `decoratePlaywrightLaunchError` — never the
   * raw Playwright error. That remediation is the only actionable half of the
   * message, so fast-failing with the undecorated error would trade a slow
   * useful failure for a fast useless one and lose the point of issue #721.
   *
   * Invariant: the latch is set ONLY on an `ensureBrowser()` rejection, and is
   * dropped on launch success, on `closeSession()`, and on `shutdown()`. A live
   * browser and a set latch are therefore mutually exclusive states.
   *
   * Invariant (clear-before-set ordering): the reset is defined and invoked
   * ahead of the setter because the constraint governing this pair is EXTERNAL
   * to the process — chromium's launchability is a property of the host
   * filesystem, not of this object. An operator who runs the advertised install
   * command changes that host state with no signal reaching us, so every
   * explicit teardown entry point must drop the latch. An orphaned clear does
   * not degrade gracefully here: it converts one missing binary into a
   * permanently browser-less session recoverable only by restarting AFK.
   */

  /** Drop the latched failure so the next `ensureBrowser()` retries for real. */
  private clearLaunchFailure(): void {
    this.launchFailure = undefined;
  }

  /** Latch an already-decorated launch failure so later calls fast-fail. */
  private latchLaunchFailure(error: unknown): void {
    this.launchFailure = { error };
  }

  // -------------------------------------------------------------------------
  // Browser lifecycle
  // -------------------------------------------------------------------------

  /**
   * Launch the browser if not already launched. Idempotent.
   *
   * Invariant: concurrent callers share a single in-flight launch promise so
   * at most one `chromium.launch` call is active at any time.
   *
   * Crash recovery: if `browser.isConnected()` returns false (the browser
   * process died since last launch), the stale reference is cleared and the
   * browser is re-launched. Existing sessions are NOT automatically
   * reconnected — callers must call `closeSession(sid)` before the next
   * `ensureContext(sid)` to get a fresh context on the new browser process.
   *
   * Throws on launch failure (e.g. Playwright not installed, out of memory) so
   * callers can surface it as a `ToolResult { isError: true }`.
   *
   * Invariant: a Playwright-missing failure (and ONLY that) is decorated here
   * with an install hint before being rethrown; every other error propagates by
   * identity, message untouched. This is the single choke point every browser
   * consumer funnels through — the five `browser_*` tool handlers via
   * `getBrowserProvider()`, and `web_scrape`'s render escalation via the same
   * cached provider — so decorating here reaches all of them, including future
   * ones. Do NOT move this check up into the handlers' catch blocks: provider
   * construction never launches chromium, which is precisely why the hint was
   * unreachable before issue #721.
   *
   * Invariant: once a launch has failed, the decorated error is latched and
   * every later call rethrows it WITHOUT touching `chromium.launch` (issue
   * #722). A genuinely missing binary otherwise costs one full launch timeout
   * per `browser_*` tool call. `closeSession()` / `shutdown()` drop the latch,
   * so installing chromium mid-session recovers without restarting AFK.
   */
  async ensureBrowser(): Promise<Browser> {
    return this.awaitLaunch();
  }

  /**
   * `ensureBrowser()` body. A caller waiting on an in-flight launch gives up
   * when `stop` aborts, and every waiter gives up when the launcher shuts
   * down (rejecting with {@link LauncherShutDownError}); the launch itself is
   * never cancelled mid-install (auto-install.ts), only discarded on landing.
   */
  private async awaitLaunch(stop?: WaitStop): Promise<Browser> {
    // Fast path: already connected.
    if (this.browser !== undefined && this.browser.isConnected()) {
      return this.browser;
    }

    // Latched-failure path: a previous launch failed and nothing has reset the
    // latch since. Rethrow the decorated error instead of paying another cold
    // launch. Checked BEFORE the launchPromise coalesce because the two are
    // never both set — the rejection handler clears the promise as it latches.
    if (this.launchFailure !== undefined) {
      throw this.launchFailure.error;
    }

    // Crash-recovery path: reference exists but the process is gone. Clear it
    // (and its proxy) so the launch below starts with a clean slate. Existing
    // SessionEntry objects in `this.sessions` are now dangling — callers must
    // close them before creating new pages on the fresh browser.
    if (this.browser !== undefined && !this.browser.isConnected()) {
      this.browser = undefined;
      this.launchPromise = undefined;
      void this.egress?.stop();
      this.egress = undefined;
    }

    // Coalesce concurrent callers onto a single promise.
    const launch = this.launchPromise ?? this.startLaunch();
    const shutDown: WaitStop = [this.lifecycle.signal, () => new LauncherShutDownError()];
    return untilAborted(launch, ...(stop !== undefined ? [stop, shutDown] : [shutDown]));
  }

  private startLaunch(): Promise<Browser> {
    const signal = this.lifecycle.signal;
    this.shutdownComplete = false; // a launcher reused after shutdown must close again
    const launch: Promise<Browser> = (async (): Promise<Browser> => {
      try {
        // Missing chromium binary → one bundled install, then one retry; the
        // latch below is reached only once the retry has failed too.
        return await launchUnlessShutDown(this.config.headless, signal, ({ browser, egress }) => {
          this.browser = browser;
          this.egress = egress;
          // A success must never leave a latch behind. Nothing can set one while
          // this launch is in flight (the latch short-circuits before we get
          // here), but clearing unconditionally keeps "browser live ⇒ no latch"
          // true by construction rather than by argument.
          this.clearLaunchFailure();
        });
      } catch (err: unknown) {
        // Shutdown is not a launch failure: a launch that ended after its
        // lifecycle was shut down never latches (it would poison a reuse).
        if (signal.aborted) throw err;
        // Headed and headless need DIFFERENT chromium downloads, and only this
        // frame knows which one was requested — a handler catch sees just a
        // string. Passing it through lets the hint name the missing artifact.
        // `latched: true` — this frame is the only caller that latches, so it is
        // the only one where the hint may tell the caller to reset via
        // browser_close. A missing `playwright` package (import failure) takes
        // this same path. Latch the DECORATED error, not `err`: the fast-failed
        // retry must carry the same install remediation as this first failure.
        const decorated = decoratePlaywrightLaunchError(err, this.config.headless, true);
        this.latchLaunchFailure(decorated);
        throw decorated;
      }
    })();
    this.launchPromise = launch;
    // Clear only our own slot (shutdown may have handed it to a newer launch).
    // Also the handler that keeps a launch every waiter abandoned from
    // surfacing as an unhandled rejection; waiters see it via untilAborted.
    const clear = (): void => {
      if (this.launchPromise === launch) this.launchPromise = undefined;
    };
    launch.then(clear, clear);
    return launch;
  }

  /**
   * True iff `ensureBrowser` has run and the underlying process is still
   * alive.
   */
  isBrowserActive(): boolean {
    return this.browser !== undefined && this.browser.isConnected();
  }

  // -------------------------------------------------------------------------
  // Context / Page lifecycle
  // -------------------------------------------------------------------------

  /**
   * Get (or lazily create) the BrowserContext for a session.
   *
   * Contract: returns the cached context for `sessionId` if one exists and
   * the browser is still connected. Creates a fresh context via
   * `browser.newContext()` on the first call for a session. The context is
   * configured with a 1280×800 viewport and a `userAgent` string that
   * includes `agent-afk/<version>` for observability.
   */
  async ensureContext(sessionId: string): Promise<BrowserContext> {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) {
      return existing.context;
    }

    const browser = await this.ensureBrowser();

    // Session vault: restore a human-authorized login from the configured
    // profile so the agent reuses it across unattended runs. Missing/corrupt
    // vault → fresh context (loadStorageState returns undefined), preserving
    // pre-vault behavior. `renderHtml()` builds ephemeral contexts that never
    // reach this path, so one-shot renders stay vault-free by design.
    const storageState = this.loadStorageState(this.config.defaultProfile);
    const context = await browser.newContext({
      ...this.contextOptions(),
      ...(storageState !== undefined ? { storageState } : {}),
    });

    const entry: SessionEntry = {
      context,
      page: undefined,
      consoleErrors: 0,
      lastHttpStatus: null,
      openDialog: undefined,
    };

    this.sessions.set(sessionId, entry);
    return context;
  }

  /**
   * Get (or lazily create) the single Page for a session.
   *
   * Contract: at most one Page exists per session (Phase 1 single-tab
   * invariant). On creation the following event listeners are installed:
   *
   *   • `console` — increments `consoleErrors` counter on `type() === 'error'`.
   *
   *   • `response` — tracks the HTTP status of the most recent main-frame
   *     navigation response. Heuristic: we match
   *     `resp.frame() === page.mainFrame()` AND
   *     `resp.request().isNavigationRequest()`. This is accurate for standard
   *     HTTP redirects; meta-refresh and history-push navigations that do not
   *     issue a network response will not update the status.
   *
   *   • `request` — resets `lastHttpStatus` to null whenever a new navigation
   *     request begins on the main frame, preventing stale codes from the
   *     previous page from being reported after a fresh navigation starts.
   *
   *   • `dialog` — captures the Dialog object so `hasOpenDialog` and
   *     `dismissDialog` can operate on it.
   */
  async ensurePage(sessionId: string): Promise<Page> {
    const existingEntry = this.sessions.get(sessionId);
    if (existingEntry !== undefined && existingEntry.page !== undefined) {
      return existingEntry.page;
    }

    // ensureContext creates the SessionEntry if absent.
    await this.ensureContext(sessionId);

    const liveEntry = this.sessions.get(sessionId);
    if (liveEntry === undefined) {
      throw new Error(
        `[BrowserLauncher] session entry disappeared for sessionId=${sessionId}`,
      );
    }

    // Another concurrent call may have already created the page.
    if (liveEntry.page !== undefined) {
      return liveEntry.page;
    }

    const page = await liveEntry.context.newPage();
    liveEntry.page = page;

    // Install console-error counter.
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        liveEntry.consoleErrors += 1;
      }
    });

    // Install navigation-request reset listener.
    // Invariant: reset lastHttpStatus to null at the start of each main-frame
    // navigation so callers never see a status code from a prior page.
    page.on('request', (req: Request) => {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        liveEntry.lastHttpStatus = null;
      }
    });

    // Install HTTP-status tracker.
    page.on('response', (resp: Response) => {
      if (
        resp.frame() === page.mainFrame() &&
        resp.request().isNavigationRequest()
      ) {
        liveEntry.lastHttpStatus = resp.status();
      }
    });

    // Install dialog tracker.
    page.on('dialog', (dialog: Dialog) => {
      liveEntry.openDialog = dialog;
    });

    return page;
  }

  /**
   * Returns the existing Page for a session if one has been created,
   * `undefined` otherwise. Does NOT create a new Page.
   */
  getPage(sessionId: string): Page | undefined {
    return this.sessions.get(sessionId)?.page;
  }

  /** Refusal log of the guarded egress proxy, or undefined when the guard is off. */
  egressLog(): RefusalLog | undefined {
    return this.egress?.isActive() === true ? this.egress : undefined;
  }

  // -------------------------------------------------------------------------
  // One-shot render (stateless content fetch)
  // -------------------------------------------------------------------------

  /**
   * Navigate an EPHEMERAL context to `url`, return the serialized post-load
   * DOM, and always tear the context down.
   *
   * Invariant: the context created here is NOT stored in `this.sessions`. It
   * has no sessionId, never collides with an interactive tab, and each call
   * owns its own context — so concurrent `web_scrape` renders are safe.
   *
   * Ordered teardown: the `finally` block closes the context unconditionally
   * (page closes with it). An abort closes the context early via
   * `closeContextSafe`, which races `context.close()` against a 3-second
   * timeout and falls back to SIGKILL on the browser process so a frozen
   * Chromium never holds the Node event loop open after a subagent timeout.
   *
   * The abort listener is removed before the close so we never leak a
   * reference to the caller's signal.
   */
  async renderHtml(
    url: string,
    opts: {
      timeoutMs: number;
      waitUntil: 'load' | 'domcontentloaded' | 'networkidle';
      signal?: AbortSignal;
      requestGuard?: (url: string) => Promise<void>;
    },
  ): Promise<{ html: string; finalUrl: string; httpStatus: number | null }> {
    // The launch may be a multi-minute first-time Chromium install: stop
    // WAITING when the caller's budget expires, but let it finish (auto-install.ts).
    const browser = await this.awaitLaunch([opts.signal, () => new Error('render aborted')]);
    const context = await browser.newContext(this.contextOptions());
    let guardError: unknown;

    if (opts.requestGuard !== undefined) await installRenderRouteGuard(context, opts.requestGuard, (e) => { guardError = e; });

    // Register the ephemeral context with the process-wide cleanup registry so
    // that a SIGINT/SIGTERM-triggered shutdown also closes it even when it was
    // never stored in `this.sessions`.
    const unregisterCleanup = registerCleanup(async () => {
      await this.closeContextSafe(context, browser);
    });

    const onAbort = (): void => {
      // Use closeContextSafe: if Chromium is frozen, context.close() will hang
      // indefinitely and keep the Node event loop open. After 3 s we fall back
      // to SIGKILL on the browser process so the parent remains responsive.
      void this.closeContextSafe(context, browser).catch(() => {
        // Errors already swallowed inside closeContextSafe; catch here to
        // prevent an unhandled-rejection warning on the void path.
      });
    };

    // Pre-aborted short-circuit: tear down and reject before any navigation.
    if (opts.signal?.aborted === true) {
      unregisterCleanup();
      await this.closeContextSafe(context, browser);
      throw new Error('render aborted');
    }
    if (opts.signal !== undefined) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const page = await context.newPage();
      // Proxy refusals for THIS render page surface as EgressBlockedError,
      // which web_scrape already treats as a terminal block (#2301).
      const watch = watchEgressRefusals(page, this.egressLog());
      const refusal = (): unknown => guardError ?? renderRefusalError(watch.check());
      let resp;
      try {
        resp = await page.goto(url, {
          timeout: opts.timeoutMs,
          waitUntil: opts.waitUntil,
        });
      } catch (err) {
        throw refusal() ?? err;
      }
      if (refusal() !== undefined) throw refusal();
      const html = await page.content();
      // A script can start a request immediately after the load event. Do not
      // return successful content if the route guard rejected such a late
      // subresource while the DOM was being serialized.
      if (refusal() !== undefined) throw refusal();
      const finalUrl = page.url();
      const httpStatus = resp !== null ? resp.status() : null;
      return { html, finalUrl, httpStatus };
    } finally {
      unregisterCleanup();
      if (opts.signal !== undefined) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      // Use closeContextSafe so a frozen Chromium doesn't block indefinitely.
      await this.closeContextSafe(context, browser);
    }
  }

  // -------------------------------------------------------------------------
  // Instrumentation accessors
  // -------------------------------------------------------------------------

  /**
   * Console-error count for a session since its Page was created.
   * Returns 0 when no page exists for the session.
   */
  getConsoleErrorCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.consoleErrors ?? 0;
  }

  /**
   * Last navigation HTTP status for the session's page, or `null`.
   *
   * Updated by the `response` listener installed in `ensurePage`. Resets to
   * null on each new main-frame navigation request. Returns `null` when no
   * page exists, or when the navigation did not produce an HTTP response
   * (e.g. `javascript:` URIs, `about:blank`, history.pushState).
   */
  getLastHttpStatus(sessionId: string): number | null {
    return this.sessions.get(sessionId)?.lastHttpStatus ?? null;
  }

  /**
   * True iff the page currently has an open alert / confirm / prompt dialog.
   * Cleared when the dialog is dismissed via `dismissDialog`.
   */
  hasOpenDialog(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.openDialog !== undefined;
  }

  /**
   * Dismiss or accept the open dialog for a session.
   *
   * Contract:
   *   - `accept = true` (default) → calls `dialog.accept()`.
   *   - `accept = false` → calls `dialog.dismiss()`.
   *   - Clears the tracked dialog before the async call so re-entrant checks
   *     see no dialog immediately.
   *   - No-op when no dialog is open for the session.
   *
   * Throws if the underlying Playwright accept/dismiss call throws (e.g.
   * dialog already auto-dismissed by page navigation).
   */
  async dismissDialog(sessionId: string, accept = true): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined || entry.openDialog === undefined) {
      return;
    }

    const dialog = entry.openDialog;
    // Clear before the async call: ordered write-before-side-effect so that
    // any re-entrant `hasOpenDialog` check (e.g. from a response listener)
    // sees the dialog as gone before we yield.
    entry.openDialog = undefined;

    if (accept) {
      await dialog.accept();
    } else {
      await dialog.dismiss();
    }
  }

  // -------------------------------------------------------------------------
  // Session teardown
  // -------------------------------------------------------------------------

  /**
   * Close one session's context (and its page). Idempotent — does not throw
   * if the session is not found.
   *
   * Invariant: the browser process itself is left alive so other sessions
   * remain unaffected.
   *
   * Ordered teardown (page close → context close) ensures Playwright
   * finalizes page-level event listeners before freeing the context.
   *
   * Invariant: the launch-failure latch is dropped BEFORE the not-found guard
   * below. This is the path `browser_close` actually reaches — the handler
   * calls `provider.close()`, which calls this method, NOT `shutdown()` — and a
   * failed launch never created a SessionEntry, so a reset placed after the
   * guard would be unreachable in exactly the case it exists for.
   */
  async closeSession(sessionId: string): Promise<void> {
    this.clearLaunchFailure();

    const entry = this.sessions.get(sessionId);
    if (entry === undefined) {
      return;
    }

    // Remove from map first so concurrent callers see the session as gone
    // before we start tearing it down.
    this.sessions.delete(sessionId);

    // Invariant: persist the vault BEFORE teardown — storageState() requires a
    // live context. Save-back only refreshes an already-established profile
    // (see saveStorageState); it never implicitly creates one.
    await this.saveStorageState(this.config.defaultProfile, entry.context);

    if (entry.page !== undefined) {
      await entry.page.close().catch(() => {
        // Swallow — page may already be closed if the browser crashed.
      });
    }

    await entry.context.close().catch(() => {
      // Swallow — context may already be closed.
    });
  }

  /**
   * Close all sessions and the browser process. Idempotent — second call
   * no-ops.
   *
   * Invariant: sessions are closed before `browser.close()`. The reverse
   * order would leave dangling context handles and trigger Playwright
   * "context closed" errors inside the close calls.
   *
   * Invariant: the launch-failure latch is dropped BEFORE the
   * already-shutdown guard, so a second `shutdown()` after a failed launch
   * still resets it rather than no-opping past the reset.
   */
  async shutdown(): Promise<void> {
    this.clearLaunchFailure();

    if (this.shutdownComplete) {
      return;
    }
    // Mark complete before async teardown so concurrent shutdown() calls
    // return immediately rather than racing.
    this.shutdownComplete = true;
    // Synchronously, before any await: an in-flight launch must start no new
    // attempt and must discard (not store) a browser that lands later, and its
    // waiters stop waiting. Never awaited: it may be a multi-minute install.
    // A fresh lifecycle keeps the launcher usable after shutdown.
    this.lifecycle.abort();
    this.lifecycle = new AbortController();
    this.launchPromise = undefined;

    // Close all sessions in parallel.
    const sessionIds = [...this.sessions.keys()];
    await Promise.all(sessionIds.map((id) => this.closeSession(id)));

    // Copy to locals before the first await so reads after any suspend point
    // see the values that were live at shutdown entry, not a later mutation.
    const browser = this.browser;
    const egress = this.egress;
    this.browser = undefined;
    this.egress = undefined;
    if (browser !== undefined) {
      await browser.close().catch(() => {
        // Swallow — browser may already be closed (e.g. crash).
      });
    }
    await egress?.stop();
  }

  /**
   * Number of currently-open sessions.
   */
  activeSessions(): number {
    return this.sessions.size;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Shared `newContext()` options for both session contexts and one-shot
   * renders. Single source of truth for viewport + user-agent so the two
   * paths can't drift.
   */
  private contextOptions(): { viewport: { width: number; height: number }; userAgent: string } {
    return {
      viewport: { width: 1280, height: 800 },
      userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 agent-afk/${AFK_VERSION}`,
    };
  }

  /**
   * Close a BrowserContext with a bounded timeout fallback.
   *
   * Races `context.close()` against `CONTEXT_CLOSE_TIMEOUT_MS`. If
   * `close()` does not resolve within that window (Chromium is frozen), sends
   * SIGKILL to the browser process via `browser.process()?.kill('SIGKILL')`.
   * Playwright's launched browsers expose `browser.process()` at runtime for
   * exactly this purpose; `null` is returned for remote/CDP connections where
   * we have no child PID, so the fallback silently no-ops in those cases.
   * The method is not in Playwright's public TypeScript types, so we access
   * it through a typed interface cast.
   *
   * Always resolves — never throws. Used for ephemeral render contexts where
   * a frozen context must not hold the Node event loop open after a subagent
   * times out (issue #2519).
   *
   * Idempotent by design: `onAbort`, the `finally` block of `renderHtml`, and
   * the process-wide cleanup-registry callback can all invoke this method on
   * the same `(context, browser)` pair. Playwright's `context.close()` is a
   * no-op when called on an already-closed context, and `browser.process()`
   * returns `null` after the browser exits — so re-entrant calls resolve
   * quickly without side-effects.
   */
  private async closeContextSafe(
    context: BrowserContext,
    browser: Browser,
  ): Promise<void> {
    // `process()` is exposed at runtime by Playwright's launched-browser
    // implementation but is absent from the public TypeScript types (it is
    // an internal API). We access it via a narrow structural cast so tsc does
    // not complain while keeping the fallback reachable.
    const browserWithProcess = browser as unknown as {
      process?: () => { kill: (signal: NodeJS.Signals) => boolean } | null;
    };

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        context.close(),
        new Promise<void>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error('context.close() timed out'));
          }, CONTEXT_CLOSE_TIMEOUT_MS);
        }),
      ]);
    } catch {
      // context.close() timed out or threw — fall back to killing the process.
      // Wrap kill() in its own try/catch so a throw here cannot escape and
      // violate the "always resolves, never throws" contract.
      debugLog('[browser/launcher] context.close() timed out; sending SIGKILL to browser process');
      try {
        browserWithProcess.process?.()?.kill('SIGKILL');
      } catch (killErr) {
        debugLog('[browser/launcher] SIGKILL failed (process already exited?)', killErr);
      }
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  }

  /**
   * Read a profile's persisted `storageState` for restore-on-open. Returns
   * undefined when the vault file is absent OR unreadable/corrupt — the caller
   * then builds a fresh context, so a bad vault file degrades to pre-vault
   * behavior instead of breaking the browser.
   */
  private loadStorageState(profile: string): StorageState | undefined {
    const file = getBrowserStorageStatePath(profile);
    try {
      if (!fs.existsSync(file)) return undefined;
      const state = JSON.parse(fs.readFileSync(file, 'utf8')) as StorageState;
      debugLog('[browser/vault] restored session', { profile, file });
      return state;
    } catch (err) {
      // Corrupt/unreadable vault degrades to a fresh context (pre-vault
      // behavior). Surface under AFK_DEBUG so an unexpected "logged-out"
      // unattended session is diagnosable rather than silent.
      debugLog('[browser/vault] ignoring unreadable vault', { profile, file, err });
      return undefined;
    }
  }

  /**
   * Persist a session's `storageState` back to its profile on close so a
   * human-authorized login stays fresh across runs (e.g. rotated tokens).
   *
   * Invariant: only an ALREADY-ESTABLISHED profile (its file exists, created by
   * `afk browser login`) is refreshed — runtime never implicitly creates a
   * vault for an unconfigured/ephemeral profile, so default sessions stay
   * cookie-free. Best-effort: a write failure must never break teardown. The
   * file is written 0600 (secrets-at-rest: cookies + tokens).
   */
  private async saveStorageState(profile: string, context: BrowserContext): Promise<void> {
    try {
      const file = getBrowserStorageStatePath(profile);
      if (!fs.existsSync(file)) return;
      const state = await context.storageState();
      // Atomic 0600 write via shared helper: sibling temp (random suffix) →
      // rename. exactMode: true enforces 0o600 verbatim regardless of umask,
      // preserving the security contract (credentials must never be briefly
      // world-readable). The temp lives in the same dir so rename never hits EXDEV.
      await atomicWriteFileAsync(file, JSON.stringify(state), {
        mode: 0o600,
        exactMode: true,
        mkdirp: false,
      });
      debugLog('[browser/vault] saved session', { profile, file });
    } catch (err) {
      // Swallow — vault maintenance is best-effort and must not break close().
      debugLog('[browser/vault] save failed', { profile, err });
    }
  }
}
