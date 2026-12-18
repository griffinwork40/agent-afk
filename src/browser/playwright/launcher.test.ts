/**
 * Unit tests for BrowserLauncher.
 *
 * Strategy: mock the `playwright` module via vitest's `vi.mock` so that
 * `chromium.launch` returns a stub Browser. No real Chromium process is
 * spawned. The stubs are minimal — they expose only the surface that
 * BrowserLauncher actually calls.
 *
 * vi.mock is hoisted to module scope by vitest, so the mock is in place
 * before launcher.ts is imported.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

// ---------------------------------------------------------------------------
// Stub types
// ---------------------------------------------------------------------------

interface StubPage {
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  mainFrame: ReturnType<typeof vi.fn>;
  url: ReturnType<typeof vi.fn>;
  goto: ReturnType<typeof vi.fn>;
  content: ReturnType<typeof vi.fn>;
  _consoleListeners: Array<(msg: { type: () => string }) => void>;
  _requestListeners: Array<(req: { isNavigationRequest: () => boolean; frame: () => object }) => void>;
  _responseListeners: Array<(resp: { frame: () => object; request: () => { isNavigationRequest: () => boolean }; status: () => number }) => void>;
  _dialogListeners: Array<(dialog: object) => void>;
}

interface StubContext {
  newPage: ReturnType<typeof vi.fn>;
  route: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  storageState: ReturnType<typeof vi.fn>;
  _pages: StubPage[];
}

interface StubBrowser {
  newContext: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  isConnected: ReturnType<typeof vi.fn>;
  process: ReturnType<typeof vi.fn>;
  _contexts: StubContext[];
}

// ---------------------------------------------------------------------------
// Factory helpers — create fresh stubs per-test
// ---------------------------------------------------------------------------

function makeStubPage(): StubPage {
  const page: StubPage = {
    close: vi.fn().mockResolvedValue(undefined),
    // `on` captures listeners so tests can fire them manually
    on: vi.fn(),
    mainFrame: vi.fn(),
    url: vi.fn().mockReturnValue('about:blank'),
    goto: vi.fn().mockResolvedValue({ status: () => 200 }),
    content: vi.fn().mockResolvedValue('<html><body>stub</body></html>'),
    _consoleListeners: [],
    _requestListeners: [],
    _responseListeners: [],
    _dialogListeners: [],
  };

  // Wire up mainFrame to return a sentinel object so frame() comparisons work.
  const mainFrameObj = {};
  page.mainFrame.mockReturnValue(mainFrameObj);

  page.on.mockImplementation((event: string, listener: (...args: unknown[]) => void) => {
    if (event === 'console') {
      page._consoleListeners.push(listener as StubPage['_consoleListeners'][number]);
    } else if (event === 'request') {
      page._requestListeners.push(listener as StubPage['_requestListeners'][number]);
    } else if (event === 'response') {
      page._responseListeners.push(listener as StubPage['_responseListeners'][number]);
    } else if (event === 'dialog') {
      page._dialogListeners.push(listener as StubPage['_dialogListeners'][number]);
    }
  });

  return page;
}

function makeStubContext(): StubContext {
  const ctx: StubContext = {
    close: vi.fn().mockResolvedValue(undefined),
    newPage: vi.fn(),
    route: vi.fn().mockResolvedValue(undefined),
    storageState: vi.fn().mockResolvedValue({ cookies: [{ name: 'sid', value: 'abc' }], origins: [] }),
    _pages: [],
  };
  ctx.newPage.mockImplementation(() => {
    const p = makeStubPage();
    ctx._pages.push(p);
    return Promise.resolve(p);
  });
  return ctx;
}

function makeStubBrowser(): StubBrowser {
  const stubProcess = { kill: vi.fn().mockReturnValue(true) };
  const b: StubBrowser = {
    close: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn().mockReturnValue(true),
    // Playwright's launched browsers expose browser.process() returning a
    // ChildProcess-like object with a .kill() method. CDP/remote browsers
    // return null. Default to returning the stub process so SIGKILL tests
    // can assert on kill() without extra setup.
    process: vi.fn().mockReturnValue(stubProcess),
    newContext: vi.fn(),
    _contexts: [],
  };
  b.newContext.mockImplementation(() => {
    const c = makeStubContext();
    b._contexts.push(c);
    return Promise.resolve(c);
  });
  return b;
}

// ---------------------------------------------------------------------------
// Mock playwright
//
// vi.mock is hoisted by vitest so the mock factory runs before any import.
// We store the "current" stub browser in a module-scope variable so individual
// tests can replace it (e.g. to simulate a disconnected browser).
// ---------------------------------------------------------------------------

let currentStubBrowser: StubBrowser = makeStubBrowser();

vi.mock('playwright', () => ({
  chromium: {
    launch: vi.fn(async () => currentStubBrowser),
  },
}));

// Chromium auto-install: the installer child is a fake, never a real download.
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

vi.mock('../../config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/env.js')>();
  return {
    ...actual,
    privateHostsAllowed: vi.fn(() => false),
  };
});

vi.mock('../../http-client/egress-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../http-client/egress-guard.js')>();
  return { ...actual, privateHostsAllowed: vi.fn(() => false) };
});

// Import AFTER the mock so the hoisted mock is in place.
import { BrowserLauncher } from './launcher.js';
import { GuardedEgress } from './egress-launch.js';
import { resetAutoInstallState } from './auto-install.js';
import { LauncherShutDownError } from './launcher.launch.js';
import { EventEmitter } from 'node:events';
import type { BrowserConfig } from '../types.js';
import { chromium } from 'playwright';
import { getBrowserProfileStateDir, getBrowserStorageStatePath } from '../../paths.js';
import { privateHostsAllowed } from '../../config/env.js';
import { privateHostsAllowed as guardPrivateHostsAllowed } from '../../http-client/egress-guard.js';

// ---------------------------------------------------------------------------
// Test config fixture
// ---------------------------------------------------------------------------

const TEST_CONFIG: BrowserConfig = {
  headless: true,
  allowedDomains: [],
  blockedDomains: [],
  domSnapshots: false,
  backend: 'playwright',
  configPath: null,
  defaultProfile: 'default',
};

// ---------------------------------------------------------------------------
// Helper: fire console-error event on a page
// ---------------------------------------------------------------------------

function fireConsoleError(page: StubPage): void {
  for (const l of page._consoleListeners) {
    l({ type: () => 'error' });
  }
}

function fireConsoleWarn(page: StubPage): void {
  for (const l of page._consoleListeners) {
    l({ type: () => 'warn' });
  }
}

// ---------------------------------------------------------------------------
// Helper: fire response event on a page with given status
// ---------------------------------------------------------------------------

function fireResponse(page: StubPage, status: number): void {
  const mainFrame = page.mainFrame();
  for (const l of page._responseListeners) {
    l({
      frame: () => mainFrame,
      request: () => ({ isNavigationRequest: () => true }),
      status: () => status,
    });
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BrowserLauncher', () => {
  beforeEach(() => {
    // Reset the stub browser to a fresh connected instance before each test.
    currentStubBrowser = makeStubBrowser();
    // Reset the mock call history on chromium.launch.
    vi.mocked(chromium.launch).mockClear();
    vi.mocked(chromium.launch).mockImplementation(async () => currentStubBrowser);
  });

  // -------------------------------------------------------------------------
  // ensureBrowser
  // -------------------------------------------------------------------------

  describe('ensureBrowser', () => {
    it('launches exactly once on the first call', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const browser = await launcher.ensureBrowser();
      expect(browser).toBe(currentStubBrowser);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it('returns the same Browser on repeated calls (idempotent)', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const b1 = await launcher.ensureBrowser();
      const b2 = await launcher.ensureBrowser();
      const b3 = await launcher.ensureBrowser();
      expect(b1).toBe(b2);
      expect(b2).toBe(b3);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it('re-launches after the browser disconnects (crash recovery)', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);

      // First launch — browser is connected.
      await launcher.ensureBrowser();
      expect(chromium.launch).toHaveBeenCalledTimes(1);

      // Simulate crash: make isConnected() return false.
      currentStubBrowser.isConnected.mockReturnValue(false);

      // Prepare a fresh browser for the re-launch.
      const freshBrowser = makeStubBrowser();
      vi.mocked(chromium.launch).mockResolvedValueOnce(freshBrowser as unknown as Awaited<ReturnType<typeof chromium.launch>>);

      const b2 = await launcher.ensureBrowser();
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      expect(b2).toBe(freshBrowser);
    });

    it('reflects the new browser in isBrowserActive after relaunch', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureBrowser();
      expect(launcher.isBrowserActive()).toBe(true);

      currentStubBrowser.isConnected.mockReturnValue(false);
      expect(launcher.isBrowserActive()).toBe(false);

      const freshBrowser = makeStubBrowser();
      vi.mocked(chromium.launch).mockResolvedValueOnce(freshBrowser as unknown as Awaited<ReturnType<typeof chromium.launch>>);
      await launcher.ensureBrowser();
      expect(launcher.isBrowserActive()).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // ensureBrowser — launch-failure latch (issue #722)
  //
  // The decorated-error assertions key on "install chromium", the same
  // substring `hasPlaywrightInstallHint` uses, so they fail if the latch ever
  // starts caching the raw Playwright error instead of the decorated one.
  // -------------------------------------------------------------------------

  describe('ensureBrowser — launch-failure latch', () => {
    // Matches PLAYWRIGHT_MISSING_HINTS, so decoratePlaywrightLaunchError
    // appends the install remediation to it.
    const MISSING_BINARY = "Executable doesn't exist at /path/to/chromium-1234/chrome";

    it('attempts chromium.launch exactly once across two sequential failed calls', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      vi.mocked(chromium.launch).mockRejectedValue(new Error(MISSING_BINARY));

      await expect(launcher.ensureBrowser()).rejects.toThrow(/Executable doesn't exist/);
      await expect(launcher.ensureBrowser()).rejects.toThrow(/Executable doesn't exist/);

      // The whole point of the latch: the second call never re-launches.
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it('fast-fails with the same decorated install-command message', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      vi.mocked(chromium.launch).mockRejectedValue(new Error(MISSING_BINARY));

      const first = await launcher.ensureBrowser().catch((e: unknown) => e);
      const second = await launcher.ensureBrowser().catch((e: unknown) => e);

      expect(first).toBeInstanceOf(Error);
      expect((first as Error).message).toContain('install chromium');
      // Identity, not just equality — the latch caches the decorated object.
      expect(second).toBe(first);
      expect((second as Error).message).toBe((first as Error).message);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it('preserves the original error as `cause` on the latched error', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const original = new Error(MISSING_BINARY);
      vi.mocked(chromium.launch).mockRejectedValue(original);

      await launcher.ensureBrowser().catch(() => undefined);
      const latched = await launcher.ensureBrowser().catch((e: unknown) => e);

      expect((latched as Error).cause).toBe(original);
    });

    it('latches non-Playwright failures too, by identity', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      // Not a missing-binary error, so decoration passes it through unchanged.
      const oom = new Error('spawn ENOMEM');
      vi.mocked(chromium.launch).mockRejectedValue(oom);

      const first = await launcher.ensureBrowser().catch((e: unknown) => e);
      const second = await launcher.ensureBrowser().catch((e: unknown) => e);

      expect(first).toBe(oom);
      expect(second).toBe(oom);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it('shutdown() clears the latch so a later call retries the launch', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));

      await expect(launcher.ensureBrowser()).rejects.toThrow(/install chromium/);
      expect(chromium.launch).toHaveBeenCalledTimes(1);

      // Operator installs chromium, then browser state is torn down.
      await launcher.shutdown();

      // Recovery: the next call launches for real rather than fast-failing.
      const browser = await launcher.ensureBrowser();
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      expect(browser).toBe(currentStubBrowser);
    });

    it('closeSession() — the browser_close path — clears the latch', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));

      await expect(launcher.ensureBrowser()).rejects.toThrow(/install chromium/);
      expect(chromium.launch).toHaveBeenCalledTimes(1);

      // `browser_close` → provider.close() → closeSession(). A failed launch
      // never created a SessionEntry, so this must clear the latch even though
      // the session is unknown.
      await launcher.closeSession('session-A');

      const browser = await launcher.ensureBrowser();
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      expect(browser).toBe(currentStubBrowser);
    });

    it('leaves no latch after a successful launch', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);

      await launcher.ensureBrowser();
      expect(chromium.launch).toHaveBeenCalledTimes(1);

      // Simulate a crash so ensureBrowser takes the cold path again. If a
      // successful launch had left a latch set, this would throw instead of
      // re-launching.
      currentStubBrowser.isConnected.mockReturnValue(false);
      const freshBrowser = makeStubBrowser();
      vi.mocked(chromium.launch).mockResolvedValueOnce(
        freshBrowser as unknown as Awaited<ReturnType<typeof chromium.launch>>,
      );

      await expect(launcher.ensureBrowser()).resolves.toBe(freshBrowser);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
    });

    it('recovers to a live browser after a failure, without a stale latch', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));

      await expect(launcher.ensureBrowser()).rejects.toThrow(/install chromium/);
      await launcher.closeSession('unknown-session');

      // Successful relaunch, then a third call must reuse it (fast path) —
      // proving the recovery did not leave a latch that fast-fails instead.
      const b1 = await launcher.ensureBrowser();
      const b2 = await launcher.ensureBrowser();
      expect(b1).toBe(b2);
      expect(launcher.isBrowserActive()).toBe(true);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
    });

    it('still coalesces concurrent callers onto one in-flight launch', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));

      // Both callers arrive before the rejection settles, so they must share the
      // single in-flight promise rather than each starting a launch.
      const [r1, r2] = await Promise.allSettled([
        launcher.ensureBrowser(),
        launcher.ensureBrowser(),
      ]);

      expect(r1.status).toBe('rejected');
      expect(r2.status).toBe('rejected');
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // ensureBrowser — Chromium auto-install backstop (#5878)
  // -------------------------------------------------------------------------

  describe('ensureBrowser — chromium auto-install', () => {
    const MISSING_BINARY = "Executable doesn't exist at /path/to/chromium-1234/chrome";

    /** Install a fake installer child that exits with `code` (now, or on `finish()`). */
    function fakeInstaller(code: number, auto = true): { finish: () => void } {
      const children: EventEmitter[] = [];
      spawnMock.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true), ref: vi.fn(), unref: vi.fn() });
        children.push(child);
        if (auto) queueMicrotask(() => child.emit('close', code, null));
        return child;
      });
      return { finish: () => children.forEach((c) => c.emit('close', code, null)) };
    }

    beforeEach(() => {
      vi.stubEnv('AFK_BROWSER_AUTO_INSTALL', '1');
      spawnMock.mockReset();
      resetAutoInstallState();
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('installs once, restarts the egress proxy, and retries the launch', async () => {
      const start = vi.spyOn(GuardedEgress.prototype, 'start');
      const stop = vi.spyOn(GuardedEgress.prototype, 'stop');
      fakeInstaller(0);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));
      const launcher = new BrowserLauncher(TEST_CONFIG);

      await expect(launcher.ensureBrowser()).resolves.toBe(currentStubBrowser);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      const [cmd, argv] = spawnMock.mock.calls[0] as [string, string[]];
      expect(cmd).toBe(process.execPath);
      expect(argv.slice(1)).toEqual(['install', 'chromium', '--no-progress']);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      // Proxy stopped after the failed attempt, then started again for the retry.
      expect(start).toHaveBeenCalledTimes(2);
      expect(stop.mock.invocationCallOrder.some((o) => o > start.mock.invocationCallOrder[0]! && o < start.mock.invocationCallOrder[1]!)).toBe(true);
      expect(launcher.isBrowserActive()).toBe(true);
      // A good install leaves no latch: the next call reuses the live browser.
      await expect(launcher.ensureBrowser()).resolves.toBe(currentStubBrowser);
      await launcher.shutdown();
    });

    it('latches only after the retry also failed', async () => {
      fakeInstaller(0);
      vi.mocked(chromium.launch).mockRejectedValue(new Error(MISSING_BINARY));
      const launcher = new BrowserLauncher(TEST_CONFIG);

      const first = await launcher.ensureBrowser().catch((e: unknown) => e);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      expect((first as Error).message).toContain('install chromium');
      // Latched: no further launch and no further install.
      await expect(launcher.ensureBrowser()).rejects.toBe(first);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it('a failed install latches the hint plus the attempt, without a retry', async () => {
      fakeInstaller(1);
      vi.mocked(chromium.launch).mockRejectedValue(new Error(MISSING_BINARY));
      const launcher = new BrowserLauncher(TEST_CONFIG);

      const err = (await launcher.ensureBrowser().catch((e: unknown) => e)) as Error;
      expect(err.message).toContain('An automatic Chromium install was attempted and failed');
      expect(err.message).toContain('install chromium');
      expect(chromium.launch).toHaveBeenCalledTimes(1);
      await expect(launcher.ensureBrowser()).rejects.toBe(err);
    });

    it('concurrent callers share one launch and one install', async () => {
      const inst = fakeInstaller(0, false);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));
      const launcher = new BrowserLauncher(TEST_CONFIG);

      const a = launcher.ensureBrowser();
      const b = launcher.ensureBrowser();
      await expect.poll(() => spawnMock.mock.calls.length).toBe(1);
      const c = launcher.ensureBrowser();
      inst.finish();
      const [ra, rb, rc] = await Promise.all([a, b, c]);
      expect(ra).toBe(currentStubBrowser);
      expect(rb).toBe(ra);
      expect(rc).toBe(ra);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      await launcher.shutdown();
    });

    it('does not install for a non-missing launch error', async () => {
      fakeInstaller(0);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error('spawn ENOMEM'));
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await expect(launcher.ensureBrowser()).rejects.toThrow('spawn ENOMEM');
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('AFK_BROWSER_AUTO_INSTALL=0 disables the install', async () => {
      vi.stubEnv('AFK_BROWSER_AUTO_INSTALL', '0');
      fakeInstaller(0);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await expect(launcher.ensureBrowser()).rejects.toThrow(/install chromium/);
      expect(spawnMock).not.toHaveBeenCalled();
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it('a render whose budget expires mid-install stops waiting; the install still lands', async () => {
      const inst = fakeInstaller(0, false);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ac = new AbortController();

      const render = launcher.renderHtml('https://example.com', { timeoutMs: 1000, waitUntil: 'load', signal: ac.signal });
      await expect.poll(() => spawnMock.mock.calls.length).toBe(1);
      ac.abort();
      await expect(render).rejects.toThrow(/aborted/);

      // The install finishes in the background and the next call gets a live
      // browser — no latch from the abandoned wait.
      inst.finish();
      await expect(launcher.ensureBrowser()).resolves.toBe(currentStubBrowser);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      await launcher.shutdown();
    });

    it('the launcher never holds the installer open; a waiting caller does, until shutdown', async () => {
      const inst = fakeInstaller(0, false);
      vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(MISSING_BINARY));
      const launcher = new BrowserLauncher(TEST_CONFIG);

      const waiting = launcher.ensureBrowser();
      await expect.poll(() => spawnMock.mock.calls.length).toBe(1);
      const child = spawnMock.mock.results[0]!.value as { ref: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> };
      const [, , options] = spawnMock.mock.calls[0] as [string, string[], { detached: boolean; stdio: unknown[] }];
      expect(options.detached).toBe(true);
      expect(options.stdio).not.toContain('pipe');
      // One caller is waiting → referenced.
      expect(child.ref).toHaveBeenCalledTimes(1);

      // Shutdown releases the waiter immediately (no wait for the install) and
      // with it the reference, so a one-shot surface can exit.
      await launcher.shutdown();
      await expect(waiting).rejects.toBeInstanceOf(LauncherShutDownError);
      expect(child.unref.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(child.ref.mock.invocationCallOrder.at(-1)!);

      // The install completing later starts no new launch attempt and stores nothing.
      inst.finish();
      await expect.poll(() => spawnMock.mock.results.length).toBe(1);
      await Promise.resolve();
      expect(chromium.launch).toHaveBeenCalledTimes(1);
      expect(launcher.isBrowserActive()).toBe(false);
    });

    it('a launch that lands after shutdown is closed, its proxy stopped, nothing stored, no latch', async () => {
      const stop = vi.spyOn(GuardedEgress.prototype, 'stop');
      let land!: (b: StubBrowser) => void;
      const late = makeStubBrowser();
      vi.mocked(chromium.launch).mockImplementationOnce(
        () => new Promise((resolve) => { land = resolve as (b: StubBrowser) => void; }) as never,
      );
      const launcher = new BrowserLauncher(TEST_CONFIG);

      const ac = new AbortController();
      const render = launcher.renderHtml('https://example.com', { timeoutMs: 1000, waitUntil: 'load', signal: ac.signal });
      await expect.poll(() => vi.mocked(chromium.launch).mock.calls.length).toBe(1);
      ac.abort();
      await expect(render).rejects.toThrow(/aborted/);

      // shutdown() runs with no browser yet and does not wait for the launch.
      await launcher.shutdown();
      const stopsBeforeLanding = stop.mock.calls.length;

      land(late);
      await expect.poll(() => late.close.mock.calls.length).toBe(1);
      await expect.poll(() => stop.mock.calls.length).toBeGreaterThan(stopsBeforeLanding);
      expect(launcher.isBrowserActive()).toBe(false);
      expect(launcher.egressLog()).toBeUndefined();

      // No latch: the launcher is still usable and launches for real.
      currentStubBrowser = makeStubBrowser();
      await expect(launcher.ensureBrowser()).resolves.toBe(currentStubBrowser);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      expect(late.newContext).not.toHaveBeenCalled();
      await launcher.shutdown();
      expect(currentStubBrowser.close).toHaveBeenCalledTimes(1);
    });

    it('a launch that fails after shutdown is not latched', async () => {
      let fail!: (e: Error) => void;
      vi.mocked(chromium.launch).mockImplementationOnce(
        () => new Promise((_resolve, reject) => { fail = reject; }) as never,
      );
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const waiting = launcher.ensureBrowser();
      await expect.poll(() => vi.mocked(chromium.launch).mock.calls.length).toBe(1);
      await launcher.shutdown();
      await expect(waiting).rejects.toBeInstanceOf(LauncherShutDownError);
      fail(new Error('spawn ENOMEM'));
      // Reuse after shutdown launches again instead of fast-failing on a latch.
      await expect(launcher.ensureBrowser()).resolves.toBe(currentStubBrowser);
      expect(chromium.launch).toHaveBeenCalledTimes(2);
      await launcher.shutdown();
    });
  });

  // -------------------------------------------------------------------------
  // ensureContext
  // -------------------------------------------------------------------------

  describe('ensureContext', () => {
    it('creates a context on first call for a session', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = await launcher.ensureContext('session-A');
      expect(ctx).toBeDefined();
      expect(currentStubBrowser.newContext).toHaveBeenCalledTimes(1);
    });

    it('preserves HTTP caching by not installing interactive request routes', async () => {
      vi.mocked(privateHostsAllowed).mockReturnValue(false);
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = await launcher.ensureContext('session-A') as unknown as StubContext;
      expect(ctx.route).not.toHaveBeenCalled();
      expect(launcher.egressLog()).toBeDefined();
    });

    it('returns the cached context on repeated calls for the same session', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx1 = await launcher.ensureContext('session-A');
      const ctx2 = await launcher.ensureContext('session-A');
      expect(ctx1).toBe(ctx2);
      expect(currentStubBrowser.newContext).toHaveBeenCalledTimes(1);
    });

    it('creates different contexts for different sessions', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctxA = await launcher.ensureContext('session-A');
      const ctxB = await launcher.ensureContext('session-B');
      expect(ctxA).not.toBe(ctxB);
      expect(currentStubBrowser.newContext).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // ensurePage / getPage
  // -------------------------------------------------------------------------

  describe('ensurePage', () => {
    it('creates a page and returns it', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const page = await launcher.ensurePage('session-A');
      expect(page).toBeDefined();
    });

    it('returns the same page on repeated calls (single-tab invariant)', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const p1 = await launcher.ensurePage('session-A');
      const p2 = await launcher.ensurePage('session-A');
      expect(p1).toBe(p2);
    });

    it('installs event listeners on the page', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const stub = currentStubBrowser._contexts[0]?._pages[0];
      expect(stub).toBeDefined();
      expect(stub!.on).toHaveBeenCalledWith('console', expect.any(Function));
      expect(stub!.on).toHaveBeenCalledWith('request', expect.any(Function));
      expect(stub!.on).toHaveBeenCalledWith('response', expect.any(Function));
      expect(stub!.on).toHaveBeenCalledWith('dialog', expect.any(Function));
    });
  });

  describe('renderHtml (one-shot ephemeral render)', () => {
    it('navigates, returns html/finalUrl/httpStatus, and tears down the context', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);
      ctx.newPage.mockImplementationOnce(async () => {
        const p = makeStubPage();
        p.goto.mockResolvedValueOnce({ status: () => 201 });
        p.content.mockResolvedValueOnce('<html><body>rendered</body></html>');
        p.url.mockReturnValue('https://example.com/final');
        ctx._pages.push(p);
        return p;
      });

      const out = await launcher.renderHtml('https://example.com/start', {
        timeoutMs: 5000,
        waitUntil: 'load',
      });

      expect(out.html).toBe('<html><body>rendered</body></html>');
      expect(out.finalUrl).toBe('https://example.com/final');
      expect(out.httpStatus).toBe(201);
      // Ephemeral context: closed, and NOT tracked as a session.
      expect(ctx.close).toHaveBeenCalledTimes(1);
      expect(launcher.activeSessions()).toBe(0);
    });

    it('closes the ephemeral context even when navigation throws', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);
      ctx.newPage.mockImplementationOnce(async () => {
        const p = makeStubPage();
        p.goto.mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED'));
        ctx._pages.push(p);
        return p;
      });

      await expect(
        launcher.renderHtml('https://nope.invalid', { timeoutMs: 5000, waitUntil: 'load' }),
      ).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
      expect(ctx.close).toHaveBeenCalledTimes(1);
    });

    it('checks every browser request before allowing it onto the network', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);
      const requestGuard = vi.fn(async (url: string) => {
        if (url.includes('169.254.169.254')) throw new Error('private request blocked');
      });

      await launcher.renderHtml('https://example.com', {
        timeoutMs: 5000,
        waitUntil: 'load',
        requestGuard,
      });

      const handler = ctx.route.mock.calls[0]?.[1] as (route: {
        request: () => { url: () => string };
        continue: () => Promise<void>;
        abort: (reason: string) => Promise<void>;
      }) => Promise<void>;
      const allowed = {
        request: () => ({ url: () => 'https://cdn.example/app.js' }),
        continue: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn().mockResolvedValue(undefined),
      };
      await handler(allowed);
      expect(allowed.continue).toHaveBeenCalledOnce();

      const blocked = {
        request: () => ({ url: () => 'http://169.254.169.254/latest' }),
        continue: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn().mockResolvedValue(undefined),
      };
      await handler(blocked);
      expect(blocked.continue).not.toHaveBeenCalled();
      expect(blocked.abort).toHaveBeenCalledWith('blockedbyclient');
    });

    it('short-circuits a pre-aborted signal without navigating', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);
      const ac = new AbortController();
      ac.abort(new Error('cancelled'));

      await expect(
        launcher.renderHtml('https://example.com', {
          timeoutMs: 5000,
          waitUntil: 'load',
          signal: ac.signal,
        }),
      ).rejects.toThrow(/render aborted/);
      // No page was created; context torn down.
      expect(ctx.newPage).not.toHaveBeenCalled();
      expect(ctx.close).toHaveBeenCalledTimes(1);
    });

    it('returns httpStatus:null when page.goto() resolves to null', async () => {
      // Branch: launcher.ts ~L342 — `resp !== null ? resp.status() : null`.
      // Playwright's goto() can return null when no HTTP response is produced
      // (e.g. about:blank, data: URIs, or certain navigation modes). We mock
      // goto to resolve to null and assert the result carries httpStatus:null.
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);
      ctx.newPage.mockImplementationOnce(async () => {
        const p = makeStubPage();
        // goto resolves to null — no HTTP response object.
        p.goto.mockResolvedValueOnce(null);
        p.content.mockResolvedValueOnce('<html><body>no-response page</body></html>');
        p.url.mockReturnValue('about:blank');
        ctx._pages.push(p);
        return p;
      });

      const out = await launcher.renderHtml('about:blank', {
        timeoutMs: 5000,
        waitUntil: 'load',
      });

      expect(out.httpStatus).toBeNull();
      expect(out.html).toBe('<html><body>no-response page</body></html>');
      expect(out.finalUrl).toBe('about:blank');
      // Context must still be torn down.
      expect(ctx.close).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // renderHtml — abort + hung-close safety (issue #2519)
  // -------------------------------------------------------------------------

  describe('renderHtml — abort and hung-close safety (issue #2519)', () => {
    beforeEach(() => {
      vi.useRealTimers();
    });

    // afterEach ensures fake timers don't leak into sibling tests even when a
    // test fails mid-run; afterAll alone would leave them active if an earlier
    // test in this suite had installed vi.useFakeTimers() and then thrown.
    afterEach(() => {
      vi.useRealTimers();
    });

    afterAll(() => {
      vi.useRealTimers();
    });

    it('context.close() is called when signal aborts before navigation resolves', async () => {
      // Simulate: goto() hangs, caller aborts → onAbort fires → close() called.
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);

      const ac = new AbortController();

      // close() resolves immediately so closeContextSafe settles fast.
      ctx.close.mockResolvedValue(undefined);

      ctx.newPage.mockImplementationOnce(async () => {
        const p = makeStubPage();
        // goto() resolves after abort fires, simulating a late-completing navigation.
        p.goto.mockImplementation(
          () =>
            new Promise<{ status: () => number }>((resolve) => {
              // Abort first, then resolve goto on the next tick.
              setImmediate(() => resolve({ status: () => 200 }));
            }),
        );
        p.content.mockResolvedValue('<html><body>ok</body></html>');
        p.url.mockReturnValue('https://example.com/');
        ctx._pages.push(p);
        return p;
      });

      // Abort synchronously so onAbort fires immediately.
      ac.abort(new Error('subagent timeout'));

      // renderHtml must still settle (pre-aborted short-circuit path).
      await launcher
        .renderHtml('https://example.com/', {
          timeoutMs: 5000,
          waitUntil: 'load',
          signal: ac.signal,
        })
        .catch(() => undefined);

      // context.close() must have been called (by closeContextSafe in pre-abort path).
      expect(ctx.close).toHaveBeenCalled();
    });

    it('falls back to browser.process().kill("SIGKILL") when close() hangs', async () => {
      // Simulate frozen Chromium: context.close() never resolves.
      // We use fake timers so the 3 s CONTEXT_CLOSE_TIMEOUT_MS fires instantly.
      vi.useFakeTimers();

      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);

      // close() never resolves — the frozen-browser scenario.
      ctx.close.mockReturnValue(new Promise<void>(() => { /* intentionally never resolves */ }));

      ctx.newPage.mockImplementationOnce(async () => {
        const p = makeStubPage();
        // goto() rejects immediately so we reach the finally block quickly.
        p.goto.mockRejectedValue(new Error('navigation failed'));
        ctx._pages.push(p);
        return p;
      });

      // Start the render. It will reach the finally block, call closeContextSafe,
      // which races context.close() (hung) vs setTimeout(3000).
      const renderPromise = launcher
        .renderHtml('https://example.com/', { timeoutMs: 5000, waitUntil: 'load' })
        .catch(() => undefined);

      // Advance all timers (fires the 3 s closeContextSafe timeout).
      await vi.runAllTimersAsync();
      vi.useRealTimers();

      await renderPromise;

      // The hung close() triggered the SIGKILL fallback.
      expect(ctx.close).toHaveBeenCalled();
      const stubProcess = currentStubBrowser.process() as { kill: ReturnType<typeof vi.fn> };
      expect(stubProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('does not kill the browser when close() resolves quickly', async () => {
      // Happy path: close() resolves in time — no SIGKILL needed.
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);
      ctx.close.mockResolvedValue(undefined);

      ctx.newPage.mockImplementationOnce(async () => {
        const p = makeStubPage();
        p.goto.mockResolvedValue({ status: () => 200 });
        p.content.mockResolvedValue('<html><body>ok</body></html>');
        p.url.mockReturnValue('https://example.com/');
        ctx._pages.push(p);
        return p;
      });

      await launcher.renderHtml('https://example.com/', { timeoutMs: 5000, waitUntil: 'load' });

      expect(ctx.close).toHaveBeenCalledTimes(1);
      const stubProcess = currentStubBrowser.process() as { kill: ReturnType<typeof vi.fn> };
      expect(stubProcess.kill).not.toHaveBeenCalled();
    });

    it('falls back gracefully when browser.process() returns null (CDP/remote browser)', async () => {
      // CDP / remote browsers expose null from browser.process() — the fallback
      // must not throw when it cannot SIGKILL.
      vi.useFakeTimers();

      currentStubBrowser.process.mockReturnValue(null);
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const ctx = makeStubContext();
      currentStubBrowser.newContext.mockResolvedValueOnce(ctx);

      // close() hangs — triggers the timeout path.
      ctx.close.mockReturnValue(new Promise<void>(() => { /* never resolves */ }));

      ctx.newPage.mockImplementationOnce(async () => {
        const p = makeStubPage();
        p.goto.mockRejectedValue(new Error('navigation failed'));
        ctx._pages.push(p);
        return p;
      });

      const renderPromise = launcher
        .renderHtml('https://example.com/', { timeoutMs: 5000, waitUntil: 'load' })
        .catch(() => undefined);

      await vi.runAllTimersAsync();
      vi.useRealTimers();

      // Must resolve cleanly — no unhandled rejection when process() is null.
      await renderPromise;

      expect(ctx.close).toHaveBeenCalled();
    });
  });

  describe('getPage', () => {
    it('returns undefined before ensurePage is called', () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      expect(launcher.getPage('session-A')).toBeUndefined();
    });

    it('returns the page after ensurePage is called', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const created = await launcher.ensurePage('session-A');
      expect(launcher.getPage('session-A')).toBe(created);
    });
  });

  // -------------------------------------------------------------------------
  // Session isolation
  // -------------------------------------------------------------------------

  describe('session isolation', () => {
    it('closing sessionA does not affect sessionB context', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureContext('session-A');
      const ctxB = await launcher.ensureContext('session-B');

      await launcher.closeSession('session-A');

      // sessionB context should still be retrievable and the same object
      const ctxB2 = await launcher.ensureContext('session-B');
      expect(ctxB2).toBe(ctxB);
    });

    it('closing sessionA does not affect sessionB page', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      const pageB = await launcher.ensurePage('session-B');
      await launcher.ensurePage('session-A');

      await launcher.closeSession('session-A');

      expect(launcher.getPage('session-B')).toBe(pageB);
    });

    it('activeSessions reflects the open session count', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      expect(launcher.activeSessions()).toBe(0);

      await launcher.ensureContext('session-A');
      expect(launcher.activeSessions()).toBe(1);

      await launcher.ensureContext('session-B');
      expect(launcher.activeSessions()).toBe(2);

      await launcher.closeSession('session-A');
      expect(launcher.activeSessions()).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // closeSession
  // -------------------------------------------------------------------------

  describe('closeSession', () => {
    it('is idempotent — no throw on double close', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureContext('session-A');
      await expect(launcher.closeSession('session-A')).resolves.toBeUndefined();
      await expect(launcher.closeSession('session-A')).resolves.toBeUndefined();
    });

    it('is idempotent — no throw when session never existed', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await expect(launcher.closeSession('does-not-exist')).resolves.toBeUndefined();
    });

    it('closes the page before the context', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');

      const ctx = currentStubBrowser._contexts[0]!;
      const page = ctx._pages[0]!;

      const order: string[] = [];
      page.close.mockImplementation(async () => { order.push('page'); });
      ctx.close.mockImplementation(async () => { order.push('ctx'); });

      await launcher.closeSession('session-A');
      expect(order).toEqual(['page', 'ctx']);
    });

    it('removes the session from the map after close', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureContext('session-A');
      await launcher.closeSession('session-A');
      expect(launcher.activeSessions()).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // shutdown
  // -------------------------------------------------------------------------

  describe('shutdown', () => {
    it('closes all sessions and the browser', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureContext('session-A');
      await launcher.ensureContext('session-B');

      await launcher.shutdown();

      expect(currentStubBrowser.close).toHaveBeenCalledTimes(1);
      expect(launcher.activeSessions()).toBe(0);
    });

    it('is idempotent — second call no-ops', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureBrowser();

      await launcher.shutdown();
      await launcher.shutdown();

      // browser.close should only have been called once
      expect(currentStubBrowser.close).toHaveBeenCalledTimes(1);
    });

    it('sets isBrowserActive to false after shutdown', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureBrowser();
      expect(launcher.isBrowserActive()).toBe(true);

      await launcher.shutdown();
      // After shutdown, browser reference is cleared
      expect(launcher.isBrowserActive()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // isBrowserActive
  // -------------------------------------------------------------------------

  describe('isBrowserActive', () => {
    it('returns false before ensureBrowser is called', () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      expect(launcher.isBrowserActive()).toBe(false);
    });

    it('returns true after ensureBrowser succeeds', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureBrowser();
      expect(launcher.isBrowserActive()).toBe(true);
    });

    it('returns false when isConnected() returns false', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureBrowser();
      currentStubBrowser.isConnected.mockReturnValue(false);
      expect(launcher.isBrowserActive()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // getConsoleErrorCount
  // -------------------------------------------------------------------------

  describe('getConsoleErrorCount', () => {
    it('returns 0 before any page is created', () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      expect(launcher.getConsoleErrorCount('session-A')).toBe(0);
    });

    it('returns 0 when no console errors have fired', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      expect(launcher.getConsoleErrorCount('session-A')).toBe(0);
    });

    it('increments when a console error event fires', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      fireConsoleError(page);
      expect(launcher.getConsoleErrorCount('session-A')).toBe(1);

      fireConsoleError(page);
      fireConsoleError(page);
      expect(launcher.getConsoleErrorCount('session-A')).toBe(3);
    });

    it('does not increment for non-error console events', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      fireConsoleWarn(page);
      expect(launcher.getConsoleErrorCount('session-A')).toBe(0);
    });

    it('counts are isolated per session', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      await launcher.ensurePage('session-B');

      const pageA = currentStubBrowser._contexts[0]!._pages[0]!;
      fireConsoleError(pageA);
      fireConsoleError(pageA);

      expect(launcher.getConsoleErrorCount('session-A')).toBe(2);
      expect(launcher.getConsoleErrorCount('session-B')).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // getLastHttpStatus
  // -------------------------------------------------------------------------

  describe('getLastHttpStatus', () => {
    it('returns null before any page is created', () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      expect(launcher.getLastHttpStatus('session-A')).toBeNull();
    });

    it('returns null after page creation (no navigation yet)', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      expect(launcher.getLastHttpStatus('session-A')).toBeNull();
    });

    it('reflects the status from the response listener', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      fireResponse(page, 200);
      expect(launcher.getLastHttpStatus('session-A')).toBe(200);
    });

    it('updates to the latest status on each navigation', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      fireResponse(page, 200);
      expect(launcher.getLastHttpStatus('session-A')).toBe(200);

      fireResponse(page, 404);
      expect(launcher.getLastHttpStatus('session-A')).toBe(404);
    });

    it('resets to null when a navigation request starts', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      // First navigation gives status 200
      fireResponse(page, 200);
      expect(launcher.getLastHttpStatus('session-A')).toBe(200);

      // New navigation starts — should reset
      const mainFrame = page.mainFrame();
      for (const listener of page._requestListeners) {
        listener({
          isNavigationRequest: () => true,
          frame: () => mainFrame,
        });
      }
      expect(launcher.getLastHttpStatus('session-A')).toBeNull();
    });

    it('does not reset on non-navigation requests', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      fireResponse(page, 200);

      // Fire a non-navigation request (e.g. an XHR)
      const mainFrame = page.mainFrame();
      for (const listener of page._requestListeners) {
        listener({
          isNavigationRequest: () => false,
          frame: () => mainFrame,
        });
      }
      // Status should be unchanged
      expect(launcher.getLastHttpStatus('session-A')).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // hasOpenDialog / dismissDialog
  // -------------------------------------------------------------------------

  describe('hasOpenDialog / dismissDialog', () => {
    it('returns false when no dialog has fired', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      expect(launcher.hasOpenDialog('session-A')).toBe(false);
    });

    it('returns true after a dialog event fires', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      const fakeDialog = { accept: vi.fn().mockResolvedValue(undefined), dismiss: vi.fn().mockResolvedValue(undefined) };
      for (const l of page._dialogListeners) {
        l(fakeDialog);
      }

      expect(launcher.hasOpenDialog('session-A')).toBe(true);
    });

    it('dismissDialog with accept=true calls dialog.accept', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      const fakeDialog = { accept: vi.fn().mockResolvedValue(undefined), dismiss: vi.fn().mockResolvedValue(undefined) };
      for (const l of page._dialogListeners) l(fakeDialog);

      await launcher.dismissDialog('session-A', true);
      expect(fakeDialog.accept).toHaveBeenCalledTimes(1);
      expect(fakeDialog.dismiss).not.toHaveBeenCalled();
      expect(launcher.hasOpenDialog('session-A')).toBe(false);
    });

    it('dismissDialog with accept=false calls dialog.dismiss', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      const page = currentStubBrowser._contexts[0]!._pages[0]!;

      const fakeDialog = { accept: vi.fn().mockResolvedValue(undefined), dismiss: vi.fn().mockResolvedValue(undefined) };
      for (const l of page._dialogListeners) l(fakeDialog);

      await launcher.dismissDialog('session-A', false);
      expect(fakeDialog.dismiss).toHaveBeenCalledTimes(1);
      expect(fakeDialog.accept).not.toHaveBeenCalled();
      expect(launcher.hasOpenDialog('session-A')).toBe(false);
    });

    it('dismissDialog is a no-op when no dialog is open', async () => {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensurePage('session-A');
      await expect(launcher.dismissDialog('session-A', true)).resolves.toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Session vault (storageState restore-on-open / save-on-close)
// ---------------------------------------------------------------------------

describe('BrowserLauncher — session vault', () => {
  let tmpStateDir: string;
  let prevStateDir: string | undefined;

  // The vault profile for these tests. TEST_CONFIG uses 'default'; here we use a
  // named profile so "established" semantics are unambiguous.
  const VAULT_CONFIG: BrowserConfig = { ...TEST_CONFIG, defaultProfile: 'work' };

  beforeEach(() => {
    currentStubBrowser = makeStubBrowser();
    vi.mocked(chromium.launch).mockClear();
    vi.mocked(chromium.launch).mockImplementation(async () => currentStubBrowser);

    // Point the state tier at a temp dir so the vault path resolves there.
    tmpStateDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'afk-vault-test-'));
    prevStateDir = process.env['AFK_STATE_DIR'];
    process.env['AFK_STATE_DIR'] = tmpStateDir;
  });

  afterEach(() => {
    if (prevStateDir === undefined) delete process.env['AFK_STATE_DIR'];
    else process.env['AFK_STATE_DIR'] = prevStateDir;
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  });

  function establishProfile(profile: string, state: unknown = { cookies: [], origins: [] }): string {
    const file = getBrowserStorageStatePath(profile);
    fs.mkdirSync(getBrowserProfileStateDir(profile), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
    return file;
  }

  function firstNewContextOpts(): Record<string, unknown> | undefined {
    return vi.mocked(currentStubBrowser.newContext).mock.calls[0]?.[0] as
      | Record<string, unknown>
      | undefined;
  }

  it('restores storageState into newContext when a vault file exists', async () => {
    establishProfile('work', { cookies: [{ name: 'sid', value: 'abc' }], origins: [] });
    const launcher = new BrowserLauncher(VAULT_CONFIG);
    await launcher.ensureContext('s1');
    expect(firstNewContextOpts()?.['storageState']).toBeDefined();
  });

  it('does NOT pass storageState when no vault file exists (fresh context)', async () => {
    const launcher = new BrowserLauncher(VAULT_CONFIG);
    await launcher.ensureContext('s1');
    expect(firstNewContextOpts()?.['storageState']).toBeUndefined();
  });

  it('degrades to a fresh context when the vault file is corrupt', async () => {
    fs.mkdirSync(getBrowserProfileStateDir('work'), { recursive: true });
    fs.writeFileSync(getBrowserStorageStatePath('work'), '{ not valid json');
    const launcher = new BrowserLauncher(VAULT_CONFIG);
    await expect(launcher.ensureContext('s1')).resolves.toBeDefined();
    expect(firstNewContextOpts()?.['storageState']).toBeUndefined();
  });

  it('saves storageState back on close when the profile is already established', async () => {
    const file = establishProfile('work');
    const launcher = new BrowserLauncher(VAULT_CONFIG);
    await launcher.ensureContext('s1');
    const ctx = currentStubBrowser._contexts[0];
    await launcher.closeSession('s1');

    expect(ctx?.storageState).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(saved).toHaveProperty('cookies');
  });

  it('saves the vault file at 0600 after refreshing an established profile on close', async () => {
    const file = establishProfile('work');
    // Loosen perms first so the assertion proves the atomic save re-tightens to
    // 0600 (the named observable: "saves storageState mode 0600").
    fs.chmodSync(file, 0o644);
    const launcher = new BrowserLauncher(VAULT_CONFIG);
    await launcher.ensureContext('s1');
    await launcher.closeSession('s1');
    // NTFS does not expose POSIX permission bits — skip on Windows.
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('renderHtml bypasses the vault even when the default profile IS established', async () => {
    // A session context WOULD restore this vault; a one-shot render must not —
    // renderHtml builds an ephemeral context that never loads storageState.
    establishProfile('work', { cookies: [{ name: 'sid', value: 'abc' }], origins: [] });
    const launcher = new BrowserLauncher(VAULT_CONFIG);
    const ctx = makeStubContext();
    currentStubBrowser.newContext.mockResolvedValueOnce(ctx);
    ctx.newPage.mockImplementationOnce(async () => {
      const p = makeStubPage();
      p.goto.mockResolvedValueOnce({ status: () => 200 });
      p.content.mockResolvedValueOnce('<html><body>ok</body></html>');
      p.url.mockReturnValue('https://example.com/final');
      ctx._pages.push(p);
      return p;
    });

    await launcher.renderHtml('https://example.com/start', { timeoutMs: 5000, waitUntil: 'load' });

    expect(firstNewContextOpts()?.['storageState']).toBeUndefined();
    expect(launcher.activeSessions()).toBe(0); // ephemeral — not tracked as a session
  });

  it('does NOT create a vault file on close for an unestablished/ephemeral profile', async () => {
    const launcher = new BrowserLauncher(VAULT_CONFIG);
    await launcher.ensureContext('s1');
    const ctx = currentStubBrowser._contexts[0];
    await launcher.closeSession('s1');

    expect(ctx?.storageState).not.toHaveBeenCalled();
    expect(fs.existsSync(getBrowserStorageStatePath('work'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Playwright-missing launch decoration (issue #721)
// ---------------------------------------------------------------------------

describe('BrowserLauncher — chromium-missing launch decoration', () => {
  const EXEC_MISSING =
    "browserType.launch: Executable doesn't exist at " +
    '/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/x';

  beforeEach(() => {
    currentStubBrowser = makeStubBrowser();
    vi.mocked(chromium.launch).mockClear();
    vi.mocked(chromium.launch).mockImplementation(async () => currentStubBrowser);
  });

  async function failedLaunch(config: BrowserConfig, err: unknown): Promise<unknown> {
    vi.mocked(chromium.launch).mockRejectedValueOnce(err);
    const launcher = new BrowserLauncher(config);
    return launcher.ensureBrowser().then(
      () => undefined,
      (e: unknown) => e,
    );
  }

  it('attaches a runnable install command, naming the headed build', async () => {
    const err = await failedLaunch({ ...TEST_CONFIG, headless: false }, new Error(EXEC_MISSING));

    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    // Original diagnostic is preserved …
    expect(msg).toContain("Executable doesn't exist");
    // … and the remediation the user could not previously see is appended.
    expect(msg).toMatch(/install chromium/);
    expect(msg).toMatch(/chromium-\*/);
    expect((err as Error & { cause?: unknown }).cause).toBeInstanceOf(Error);
  });

  it('names the headless shell when the failed launch was headless', async () => {
    const err = await failedLaunch({ ...TEST_CONFIG, headless: true }, new Error(EXEC_MISSING));
    expect((err as Error).message).toMatch(/chromium_headless_shell-\*/);
  });

  it('decorates a wrapped (cause-chain) launch failure too', async () => {
    const wrapped = new Error('launch failed', { cause: new Error(EXEC_MISSING) });
    const err = await failedLaunch({ ...TEST_CONFIG, headless: false }, wrapped);
    expect((err as Error).message).toMatch(/install chromium/);
  });

  it('rethrows a non-Playwright failure BY IDENTITY so timeout classification is unaffected', async () => {
    const timeout = new Error('page.goto: Timeout 30000ms exceeded.');
    timeout.name = 'TimeoutError';
    const err = await failedLaunch(TEST_CONFIG, timeout);

    // Same object, same message, same name — nothing downstream can observe a change.
    expect(err).toBe(timeout);
    expect((err as Error).message).toBe('page.goto: Timeout 30000ms exceeded.');
    expect((err as Error).name).toBe('TimeoutError');
  });

  it('still clears the in-flight launch promise, so a later launch can succeed', async () => {
    const launcher = new BrowserLauncher({ ...TEST_CONFIG, headless: false });
    vi.mocked(chromium.launch).mockRejectedValueOnce(new Error(EXEC_MISSING));

    await expect(launcher.ensureBrowser()).rejects.toThrow(/install chromium/);

    // History: this test originally retried immediately and expected a
    // successful launch. Issue #722 made the retry fast-fail on the latched
    // error by design, so the retry now runs after a reset. The assertion this
    // test exists for is unchanged — decoration must not strand the rejected
    // `launchPromise` — it is just no longer observable without clearing the
    // latch first.
    await launcher.closeSession('unused-session');
    await expect(launcher.ensureBrowser()).resolves.toBe(currentStubBrowser);
  });

  it('names the browser_close reset, so the fast-failed message is self-sufficient', async () => {
    const launcher = new BrowserLauncher({ ...TEST_CONFIG, headless: false });
    vi.mocked(chromium.launch).mockRejectedValue(new Error(EXEC_MISSING));

    const first = await launcher.ensureBrowser().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    // The latched fast-fail rethrows the STORED error verbatim, so the advice has
    // to be baked in at decoration time — this asserts it survives that path.
    const fastFailed = await launcher.ensureBrowser().then(
      () => undefined,
      (e: unknown) => e as Error,
    );

    expect(first?.message).toMatch(/install chromium/);
    expect(first?.message).toMatch(/call browser_close once to retry/);
    // Identical by design: the fast-fail must not degrade the remediation.
    expect(fastFailed?.message).toBe(first?.message);
    // Only one real launch attempt was paid for — the point of issue #722.
    expect(vi.mocked(chromium.launch)).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Guarded egress proxy wiring (#2301, ADR 20261014 PATH_B)
// ---------------------------------------------------------------------------

describe('BrowserLauncher — guarded egress proxy launch wiring', () => {
  beforeEach(() => {
    currentStubBrowser = makeStubBrowser();
    vi.mocked(chromium.launch).mockClear();
    vi.mocked(chromium.launch).mockImplementation(async () => currentStubBrowser as never);
  });

  it('launches Chromium through a listening 127.0.0.1 proxy with QUIC/WebRTC-UDP egress disabled', async () => {
    const launcher = new BrowserLauncher(TEST_CONFIG);
    await launcher.ensureBrowser();
    const opts = vi.mocked(chromium.launch).mock.calls[0]?.[0];
    expect(opts?.proxy?.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(opts?.proxy?.bypass).toBe('<-loopback>');
    expect(opts?.args).toEqual(['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']);
    expect(launcher.egressLog()).toBeDefined();
    await launcher.shutdown();
    expect(launcher.egressLog()).toBeUndefined();
  });

  it('a failed launch stops the proxy', async () => {
    vi.mocked(chromium.launch).mockRejectedValueOnce(new Error('boom'));
    const launcher = new BrowserLauncher(TEST_CONFIG);
    await expect(launcher.ensureBrowser()).rejects.toThrow();
    expect(launcher.egressLog()).toBeUndefined();
  });

  it('installs no proxy when AFK_WEB_ALLOW_PRIVATE_HOSTS opts out', async () => {
    vi.mocked(guardPrivateHostsAllowed).mockReturnValue(true);
    try {
      const launcher = new BrowserLauncher(TEST_CONFIG);
      await launcher.ensureBrowser();
      expect(vi.mocked(chromium.launch).mock.calls[0]?.[0]).toEqual({ headless: true });
      expect(launcher.egressLog()).toBeUndefined();
      await launcher.shutdown();
    } finally {
      vi.mocked(guardPrivateHostsAllowed).mockReturnValue(false);
    }
  });
});
