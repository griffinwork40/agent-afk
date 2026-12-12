import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { join } from 'path';

const FAKE_CACHE_DIR = '/tmp/afk-test-cache';

vi.mock('../paths.js', () => ({
  getAfkCacheDir: () => FAKE_CACHE_DIR,
}));

vi.mock('./version.js', () => ({
  getVersion: vi.fn(() => '1.10.1'),
}));

vi.mock('child_process', () => ({
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    writeFileSync: vi.fn(),
    existsSync: vi.fn(() => true),
    mkdirSync: vi.fn(),
    unlinkSync: vi.fn(),
  };
});

// writeJsonFile (and its atomic-write backing) uses node:fs, not fs, so the
// fs mock above does not intercept it.  Mock the helper at the module boundary
// so write-path tests stay fast and side-effect-free.
const FAKE_NPM_CLI = '/usr/local/lib/node_modules/npm/bin/npm-cli.js';

vi.mock('../utils/npm-cli.js', () => ({
  resolveNpmCli: vi.fn(() => FAKE_NPM_CLI),
}));

vi.mock('../utils/json-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/json-file.js')>();
  return { ...actual, writeJsonFile: vi.fn() };
});

// Mock resolveNpmCli so triggerAutoUpdate tests are hermetic and
// deterministic: return a predictable fake path that SEMVER_RE cannot
// trip over, and that lets the spawn assertion use a stable string.
const FAKE_NPM_CLI = '/fake/node/lib/node_modules/npm/bin/npm-cli.js';
vi.mock('../utils/npm-cli.js', () => ({
  resolveNpmCli: vi.fn(() => FAKE_NPM_CLI),
}));

// ---------------------------------------------------------------------------
// https mock — used by fetchLatestVersion tests
// vi.hoisted() is required so the variable is available inside the vi.mock()
// factory, which is hoisted to the top of the file by Vitest's transformer.
// ---------------------------------------------------------------------------

type FakeResponse = EventEmitter & { statusCode?: number; headers?: Record<string, string>; resume?: () => void };
type FakeRequest = EventEmitter & { setTimeout: (ms: number, cb: () => void) => FakeRequest; destroy: () => void };

const { mockHttpsGet } = vi.hoisted(() => ({
  mockHttpsGet: vi.fn<[string, { headers: Record<string, string> }, (res: FakeResponse) => void], FakeRequest>(),
}));

vi.mock('https', () => ({
  get: mockHttpsGet,
}));

// Helper: build a fake (req, res) pair and wire up the mock for a single call.
function buildFakeHttp(
  statusCode: number,
  body: string | null,
  headers: Record<string, string> = {},
): { req: FakeRequest; res: FakeResponse } {
  const res: FakeResponse = new EventEmitter();
  res.statusCode = statusCode;
  res.headers = headers;
  res.resume = vi.fn();

  const req: FakeRequest = Object.assign(new EventEmitter(), {
    setTimeout: vi.fn((_ms: number, _cb: () => void) => req),
    destroy: vi.fn(),
  });

  mockHttpsGet.mockImplementationOnce(
    (_url: string, _opts: unknown, cb: (r: FakeResponse) => void) => {
      // Schedule callback asynchronously so test setup can attach listeners first.
      Promise.resolve().then(() => {
        cb(res);
        if (body !== null) {
          res.emit('data', Buffer.from(body, 'utf-8'));
          res.emit('end');
        }
      });
      return req;
    },
  );

  return { req, res };
}

import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'fs';
import { spawn } from 'child_process';
import { getVersion } from './version.js';
import { resolveNpmCli } from '../utils/npm-cli.js';
import { writeJsonFile } from '../utils/json-file.js';
import {
  checkForUpdates,
  coldStartUpdateCheck,
  hasUpdateCache,
  printUpdateBanner,
  triggerAutoUpdate,
  isMajorUpgrade,
  checkPendingUpdate,
  writePendingUpdateMarker,
  writeUpdateCache,
  fetchLatestVersion,
} from './update-checker.js';

const mockReadFileSync = vi.mocked(readFileSync);
const mockWriteFileSync = vi.mocked(writeFileSync);
const mockWriteJsonFile = vi.mocked(writeJsonFile);
const mockExistsSync = vi.mocked(existsSync);
const mockUnlinkSync = vi.mocked(unlinkSync);
const mockSpawn = vi.mocked(spawn);
const mockGetVersion = vi.mocked(getVersion);
const mockResolveNpmCli = vi.mocked(resolveNpmCli);
const pendingFile = join(FAKE_CACHE_DIR, 'pending-update.json');
const cacheFile = join(FAKE_CACHE_DIR, 'update-check.json');
const ONE_HOUR_MS = 60 * 60 * 1000;

describe('update-checker', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    mockExistsSync.mockReturnValue(true);
    // clearAllMocks() does not reset implementations set via mockReturnValue,
    // so re-pin the default here to stop per-test prerelease overrides leaking.
    mockGetVersion.mockReturnValue('1.10.1');
    mockResolveNpmCli.mockReturnValue(FAKE_NPM_CLI);
    delete process.env['NO_UPDATE_NOTIFIER'];
    delete process.env['CI'];
  });

  afterEach(() => {
    stderrSpy.mockRestore();
  });

  describe('checkForUpdates', () => {
    it('returns null when policy is off', () => {
      expect(checkForUpdates('off')).toBeNull();
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('returns null when NO_UPDATE_NOTIFIER is set', () => {
      process.env['NO_UPDATE_NOTIFIER'] = '1';
      expect(checkForUpdates('notify')).toBeNull();
    });

    it('returns null when CI is set', () => {
      process.env['CI'] = 'true';
      expect(checkForUpdates('notify')).toBeNull();
    });

    it('spawns background check and returns null on cache miss', () => {
      mockReadFileSync.mockImplementation(() => {
        throw new Error('ENOENT');
      });

      expect(checkForUpdates('notify')).toBeNull();
      expect(mockSpawn).toHaveBeenCalled();
    });

    it('returns UpdateInfo when cache has newer version', () => {
      const cache = JSON.stringify({ latestVersion: '1.11.0', checkedAt: Date.now() });
      mockReadFileSync.mockReturnValue(cache);

      const result = checkForUpdates('notify');
      expect(result).toEqual({
        currentVersion: '1.10.1',
        latestVersion: '1.11.0',
      });
    });

    it('returns null when cache version is same as current', () => {
      const cache = JSON.stringify({ latestVersion: '1.10.1', checkedAt: Date.now() });
      mockReadFileSync.mockReturnValue(cache);

      expect(checkForUpdates('notify')).toBeNull();
    });

    it('returns null when cache version is older', () => {
      const cache = JSON.stringify({ latestVersion: '1.9.0', checkedAt: Date.now() });
      mockReadFileSync.mockReturnValue(cache);

      expect(checkForUpdates('notify')).toBeNull();
    });

    it('spawns background check when cache is stale', () => {
      const staleCache = JSON.stringify({
        latestVersion: '1.11.0',
        checkedAt: Date.now() - 25 * 60 * 60 * 1000,
      });
      mockReadFileSync.mockReturnValue(staleCache);

      checkForUpdates('notify');
      expect(mockSpawn).toHaveBeenCalled();
    });

    it('does not spawn background check when cache is fresh', () => {
      const freshCache = JSON.stringify({ latestVersion: '1.11.0', checkedAt: Date.now() });
      mockReadFileSync.mockReturnValue(freshCache);

      checkForUpdates('notify');
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    // --- cache TTL (A) --------------------------------------------------------
    // The TTL was shortened from 24h → 3h so the passive banner tracks a
    // several-releases-per-day cadence instead of going blind for up to a day.

    it('spawns background check when cache is older than the 3h TTL', () => {
      const staleCache = JSON.stringify({
        latestVersion: '1.11.0',
        checkedAt: Date.now() - 4 * 60 * 60 * 1000, // 4h: past 3h TTL, within old 24h
      });
      mockReadFileSync.mockReturnValue(staleCache);

      checkForUpdates('notify');
      expect(mockSpawn).toHaveBeenCalled();
    });

    it('does not spawn background check for a cache younger than the 3h TTL', () => {
      const freshCache = JSON.stringify({
        latestVersion: '1.11.0',
        checkedAt: Date.now() - 2 * 60 * 60 * 1000, // 2h: within the 3h TTL
      });
      mockReadFileSync.mockReturnValue(freshCache);

      checkForUpdates('notify');
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    // --- prerelease ordering (exercises the private isNewerVersion) ---------
    // Before the fix, Number() on a "-beta"/"-rc" suffix produced NaN segments
    // whose comparisons are always false, so these two cases returned the wrong
    // boolean (a running prerelease never saw its release; a release wrongly
    // "updated" to a prerelease).

    it('treats the final release as newer than a running prerelease', () => {
      mockGetVersion.mockReturnValue('1.10.1-beta.1');
      mockReadFileSync.mockReturnValue(
        JSON.stringify({ latestVersion: '1.10.1', checkedAt: Date.now() }),
      );

      expect(checkForUpdates('notify')).toEqual({
        currentVersion: '1.10.1-beta.1',
        latestVersion: '1.10.1',
      });
    });

    it('does not offer a prerelease as an update over the running release', () => {
      mockGetVersion.mockReturnValue('1.10.1');
      mockReadFileSync.mockReturnValue(
        JSON.stringify({ latestVersion: '1.10.1-beta.5', checkedAt: Date.now() }),
      );

      expect(checkForUpdates('notify')).toBeNull();
    });

    it('compares numeric cores when a prerelease suffix is present', () => {
      mockGetVersion.mockReturnValue('1.10.1-rc.1');
      mockReadFileSync.mockReturnValue(
        JSON.stringify({ latestVersion: '1.11.0', checkedAt: Date.now() }),
      );

      expect(checkForUpdates('notify')).toEqual({
        currentVersion: '1.10.1-rc.1',
        latestVersion: '1.11.0',
      });
    });
  });

  describe('printUpdateBanner', () => {
    it('writes version info to stderr', () => {
      printUpdateBanner({ currentVersion: '1.10.1', latestVersion: '1.11.0' });
      const output = stderrSpy.mock.calls.map((c) => c[0]).join('');
      expect(output).toContain('1.10.1');
      expect(output).toContain('1.11.0');
      expect(output).toContain('afk update');
      expect(output).not.toContain('Major release');
    });

    it('flags a major upgrade and gives the exact manual install command', () => {
      printUpdateBanner({ currentVersion: '5.259.1', latestVersion: '6.0.0' });
      const output = stderrSpy.mock.calls.map((c) => c[0]).join('');
      expect(output).toContain('Major release');
      expect(output).toContain('not installed automatically');
      expect(output).toContain('releases/tag/v6.0.0');
      expect(output).toContain('afk update');
    });
  });

  describe('isMajorUpgrade', () => {
    it('is false within the same major line', () => {
      expect(isMajorUpgrade('5.259.1', '5.260.0')).toBe(false);
      expect(isMajorUpgrade('5.0.0', '5.0.1-beta.1')).toBe(false);
    });

    it('is true across a major line, in either direction', () => {
      expect(isMajorUpgrade('5.259.1', '6.0.0')).toBe(true);
      expect(isMajorUpgrade('5.259.1', '6.0.0-beta.1')).toBe(true);
      expect(isMajorUpgrade('6.0.0', '5.259.1')).toBe(true);
    });

    it('fails closed (true) on an unparseable version', () => {
      expect(isMajorUpgrade('5.259.1', 'garbage')).toBe(true);
    });
  });

  describe('triggerAutoUpdate', () => {
    it('spawns npm install and writes pending marker', () => {
      mockExistsSync.mockReturnValue(false); // no in-flight marker
      triggerAutoUpdate('1.11.0');

      expect(mockWriteJsonFile).toHaveBeenCalledWith(
        pendingFile,
        expect.objectContaining({ targetVersion: '1.11.0' }),
        expect.objectContaining({ indent: 0 }),
      );
      expect(mockSpawn).toHaveBeenCalledWith(
        process.execPath,
        [FAKE_NPM_CLI, 'install', '-g', '--allow-scripts=agent-afk', 'agent-afk@1.11.0'],
        expect.objectContaining({ detached: true, stdio: 'ignore', windowsHide: true }),
      );
    });

    it('does not write pending marker when resolveNpmCli returns undefined', () => {
      mockExistsSync.mockReturnValue(false); // no in-flight marker
      mockResolveNpmCli.mockReturnValue(undefined);
      triggerAutoUpdate('1.11.0');

      // The marker must NOT be written — it would debounce all future
      // triggerAutoUpdate calls for PENDING_TTL_MS with no install attempted.
      expect(mockWriteJsonFile).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('rejects malicious version strings', () => {
      triggerAutoUpdate('1.0.0; rm -rf /');
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockWriteJsonFile).not.toHaveBeenCalled();
    });

    it('accepts same-major pre-release versions', () => {
      mockExistsSync.mockReturnValue(false); // no in-flight marker
      triggerAutoUpdate('1.11.0-beta.1');
      expect(mockSpawn).toHaveBeenCalled();
    });

    it('never auto-installs across a major version', () => {
      mockExistsSync.mockReturnValue(false); // no in-flight marker
      mockGetVersion.mockReturnValue('5.259.1');
      triggerAutoUpdate('6.0.0');
      triggerAutoUpdate('6.0.0-beta.1');
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockWriteJsonFile).not.toHaveBeenCalled();
    });

    it('does not re-trigger when a pending marker already exists (install in flight)', () => {
      mockExistsSync.mockReturnValue(true); // marker on disk → install in flight
      triggerAutoUpdate('1.11.0');
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockWriteJsonFile).not.toHaveBeenCalled();
    });
  });

  describe('writePendingUpdateMarker', () => {
    it('writes the pending marker for a valid semver', () => {
      writePendingUpdateMarker('1.11.0');
      expect(mockWriteJsonFile).toHaveBeenCalledWith(
        pendingFile,
        expect.objectContaining({ targetVersion: '1.11.0' }),
        expect.objectContaining({ indent: 0 }),
      );
    });

    it('rejects malicious version strings', () => {
      writePendingUpdateMarker('1.0.0; rm -rf /');
      expect(mockWriteJsonFile).not.toHaveBeenCalled();
    });

    it('silently swallows writeJsonFile errors (best-effort)', () => {
      mockWriteJsonFile.mockImplementation(() => {
        throw new Error('EACCES: permission denied');
      });
      // Must not throw even when writeJsonFile fails.
      expect(() => writePendingUpdateMarker('1.11.0')).not.toThrow();
    });
  });

  describe('checkPendingUpdate', () => {
    it('prints success and clears marker when version matches', () => {
      mockReadFileSync.mockReturnValue(
        JSON.stringify({ targetVersion: '1.10.1', triggeredAt: Date.now() }),
      );

      checkPendingUpdate();

      expect(mockUnlinkSync).toHaveBeenCalledWith(pendingFile);
      const output = stderrSpy.mock.calls.map((c) => c[0]).join('');
      expect(output).toContain('Updated to agent-afk v1.10.1');
    });

    it('keeps a fresh non-matching marker (install still in flight)', () => {
      mockReadFileSync.mockReturnValue(
        JSON.stringify({ targetVersion: '1.11.0', triggeredAt: Date.now() }),
      );

      checkPendingUpdate();

      // The install hasn't landed yet; the marker must survive so that
      // triggerAutoUpdate() debounces and does not spawn a second install.
      expect(mockUnlinkSync).not.toHaveBeenCalled();
      const output = stderrSpy.mock.calls.map((c) => c[0]).join('');
      expect(output).not.toContain('Updated');
    });

    it('clears a stale non-matching marker (install never completed)', () => {
      mockReadFileSync.mockReturnValue(
        JSON.stringify({
          targetVersion: '1.11.0',
          triggeredAt: Date.now() - ONE_HOUR_MS - 60_000, // older than PENDING_TTL_MS
        }),
      );

      checkPendingUpdate();

      expect(mockUnlinkSync).toHaveBeenCalledWith(pendingFile);
      const output = stderrSpy.mock.calls.map((c) => c[0]).join('');
      expect(output).not.toContain('Updated');
    });

    it('silently handles missing pending file', () => {
      mockReadFileSync.mockImplementation(() => {
        throw new Error('ENOENT');
      });

      expect(() => checkPendingUpdate()).not.toThrow();
    });
  });

  describe('fetchLatestVersion', () => {
    beforeEach(() => {
      mockHttpsGet.mockReset();
    });

    it('returns the version string on a successful 200 response', async () => {
      buildFakeHttp(200, JSON.stringify({ version: '1.12.0' }));
      const result = await fetchLatestVersion();
      expect(result).toBe('1.12.0');
    });

    it('returns undefined when the response is non-200', async () => {
      buildFakeHttp(404, null);
      const result = await fetchLatestVersion();
      expect(result).toBeUndefined();
    });

    it('returns undefined when the JSON body has no version field', async () => {
      buildFakeHttp(200, JSON.stringify({ name: 'agent-afk' }));
      const result = await fetchLatestVersion();
      expect(result).toBeUndefined();
    });

    it('returns undefined when the body is malformed JSON', async () => {
      buildFakeHttp(200, 'not-json{{{');
      const result = await fetchLatestVersion();
      expect(result).toBeUndefined();
    });

    it('returns undefined on a network error', async () => {
      const req: FakeRequest = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn((_ms: number, _cb: () => void) => req),
        destroy: vi.fn(),
      });
      mockHttpsGet.mockImplementationOnce(
        (_url: string, _opts: unknown, _cb: (r: FakeResponse) => void) => {
          Promise.resolve().then(() => { req.emit('error', new Error('ECONNREFUSED')); });
          return req;
        },
      );
      const result = await fetchLatestVersion();
      expect(result).toBeUndefined();
    });

    it('returns undefined on timeout and destroys the request', async () => {
      const req: FakeRequest = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn((ms: number, cb: () => void) => {
          // Fire the timeout callback synchronously to simulate expiry.
          void ms;
          Promise.resolve().then(cb);
          return req;
        }),
        destroy: vi.fn(),
      });
      mockHttpsGet.mockImplementationOnce(
        (_url: string, _opts: unknown, _cb: (r: FakeResponse) => void) => req,
      );
      const result = await fetchLatestVersion(1);
      expect(result).toBeUndefined();
      expect(req.destroy).toHaveBeenCalled();
    });

    it('follows a single 302 redirect and returns the version', async () => {
      const redirectTarget = 'https://redirected.example.com/agent-afk/latest';
      // First call: 302 redirect
      buildFakeHttp(302, null, { location: redirectTarget });
      // Second call: 200 success
      buildFakeHttp(200, JSON.stringify({ version: '1.12.0' }));

      const result = await fetchLatestVersion();
      expect(result).toBe('1.12.0');
    });

    it('returns undefined when response body exceeds 64 KB cap', async () => {
      const bigBody = 'x'.repeat(64 * 1024 + 1);
      const res: FakeResponse = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};

      const req: FakeRequest = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn((_ms: number, _cb: () => void) => req),
        destroy: vi.fn(),
      });

      mockHttpsGet.mockImplementationOnce(
        (_url: string, _opts: unknown, cb: (r: FakeResponse) => void) => {
          Promise.resolve().then(() => {
            cb(res);
            // Emit in two chunks: first sends enough to cross the cap.
            res.emit('data', Buffer.from(bigBody.slice(0, 32 * 1024), 'utf-8'));
            res.emit('data', Buffer.from(bigBody.slice(32 * 1024), 'utf-8'));
            res.emit('end');
          });
          return req;
        },
      );

      const result = await fetchLatestVersion();
      expect(result).toBeUndefined();
    });

    it('rejects a version field that does not match SEMVER_RE', async () => {
      buildFakeHttp(200, JSON.stringify({ version: 'not-a-semver' }));
      const result = await fetchLatestVersion();
      expect(result).toBeUndefined();
    });
  });

  // --- writeUpdateCache (B) ---------------------------------------------------

  describe('writeUpdateCache', () => {
    it('writes the update-check cache for a valid semver', () => {
      writeUpdateCache('1.12.0');
      expect(mockWriteJsonFile).toHaveBeenCalledWith(
        cacheFile,
        expect.objectContaining({ latestVersion: '1.12.0' }),
        expect.objectContaining({ indent: 0 }),
      );
    });

    it('rejects a non-semver version without writing', () => {
      writeUpdateCache('1.0.0; rm -rf /');
      expect(mockWriteJsonFile).not.toHaveBeenCalled();
    });

    it('silently swallows writeJsonFile errors (best-effort)', () => {
      mockWriteJsonFile.mockImplementation(() => {
        throw new Error('EACCES: permission denied');
      });
      expect(() => writeUpdateCache('1.12.0')).not.toThrow();
      // Reset so the throwing impl does not leak into later tests.
      mockWriteJsonFile.mockReset();
    });
  });

  // --- hasUpdateCache (C) -----------------------------------------------------

  describe('hasUpdateCache', () => {
    it('returns true when a parseable cache exists', () => {
      mockReadFileSync.mockReturnValue(
        JSON.stringify({ latestVersion: '1.11.0', checkedAt: Date.now() }),
      );
      expect(hasUpdateCache()).toBe(true);
    });

    it('returns false when the cache is missing', () => {
      mockReadFileSync.mockImplementation(() => {
        throw new Error('ENOENT');
      });
      expect(hasUpdateCache()).toBe(false);
    });
  });

  // --- coldStartUpdateCheck (C) -----------------------------------------------
  // First-launch path: awaits ONE bounded inline registry fetch so the banner
  // can appear on the very first run instead of only on a second invocation.

  describe('coldStartUpdateCheck', () => {
    beforeEach(() => {
      mockHttpsGet.mockReset();
    });

    it('returns UpdateInfo and persists the cache when a newer version exists', async () => {
      buildFakeHttp(200, JSON.stringify({ version: '1.12.0' }));
      const result = await coldStartUpdateCheck('notify');
      expect(result).toEqual({ currentVersion: '1.10.1', latestVersion: '1.12.0' });
      expect(mockWriteJsonFile).toHaveBeenCalledWith(
        cacheFile,
        expect.objectContaining({ latestVersion: '1.12.0' }),
        expect.objectContaining({ indent: 0 }),
      );
    });

    it('returns null but still persists the cache when already up to date', async () => {
      buildFakeHttp(200, JSON.stringify({ version: '1.10.1' }));
      const result = await coldStartUpdateCheck('notify');
      expect(result).toBeNull();
      expect(mockWriteJsonFile).toHaveBeenCalledWith(
        cacheFile,
        expect.objectContaining({ latestVersion: '1.10.1' }),
        expect.objectContaining({ indent: 0 }),
      );
    });

    it('returns null and falls back to a background refresh when the fetch fails', async () => {
      buildFakeHttp(500, null);
      const result = await coldStartUpdateCheck('notify');
      expect(result).toBeNull();
      expect(mockWriteJsonFile).not.toHaveBeenCalled();
      expect(mockSpawn).toHaveBeenCalled();
    });

    it('returns null without fetching when policy is off', async () => {
      const result = await coldStartUpdateCheck('off');
      expect(result).toBeNull();
      expect(mockHttpsGet).not.toHaveBeenCalled();
    });

    it('returns null without fetching when CI is set', async () => {
      process.env['CI'] = 'true';
      const result = await coldStartUpdateCheck('notify');
      expect(result).toBeNull();
      expect(mockHttpsGet).not.toHaveBeenCalled();
    });

    it('returns null without fetching when NO_UPDATE_NOTIFIER is set', async () => {
      process.env['NO_UPDATE_NOTIFIER'] = '1';
      const result = await coldStartUpdateCheck('notify');
      expect(result).toBeNull();
      expect(mockHttpsGet).not.toHaveBeenCalled();
    });
  });
});
