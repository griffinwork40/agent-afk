import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';

const _testDir = dirname(fileURLToPath(import.meta.url));

// Invariant (no real service side effects): restartLaunchdServices'
// DEFAULT restartFn runs `node <repo>/dist/cli.mjs service restart <name>`,
// which rewrites the developer's REAL ~/Library/LaunchAgents plists and
// bootouts/bootstraps their live telegram bot and daemon. It fires whenever
// existsFn reports dist/cli.mjs present, which a real `pnpm build` makes true,
// or which a blanket `existsFn: () => true` fakes. This happened on
// 2026-09-26: an un-injected test repointed a live bot at a worktree build and
// sent its logs to a deleted tmp dir. Every child_process entry point is
// therefore mocked to record-and-throw, and afterEach fails the test that
// reached one. Inject execFn/restartFn instead.
const realChildProcessCalls: string[] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const refuse = (name: string) => (...args: unknown[]): never => {
    realChildProcessCalls.push(`${name} ${JSON.stringify(args[0])} ${JSON.stringify(args[1] ?? '')}`);
    throw new Error(`postinstall test reached real child_process.${name}; inject execFn/restartFn`);
  };
  return {
    ...actual,
    execSync: refuse('execSync'),
    execFileSync: refuse('execFileSync'),
    // Forward guard: production does not use spawnSync today.
    spawnSync: refuse('spawnSync'),
  };
});
afterEach(() => {
  const leaked = realChildProcessCalls.splice(0);
  expect(leaked, 'a test reached a real child_process call').toEqual([]);
});

type KillStaleDaemonFn = (pidFilePath: string, killFn?: (pid: number, signal: string) => void) => void;
type IsManualBotRunningFn = (
  pidFilePath: string,
  probeFn?: (pid: number, signal: number) => void,
) => number | null;
type RestartLaunchdServicesFn = (opts?: {
  home?: string;
  uid?: number;
  labels?: string[];
  existsFn?: (p: string) => boolean;
  execFn?: (argv: string[]) => void;
  restartFn?: (node: string, cli: string, name: string) => void;
}) => string[];
type IsGlobalInstallFn = (
  pkgRoot: string,
  env?: Record<string, string | undefined>,
  existsFn?: (p: string) => boolean,
) => boolean;
type MaybeRestartServicesFn = (opts?: {
  platform?: string;
  env?: Record<string, string | undefined>;
  pkgRoot?: string;
  existsFn?: (p: string) => boolean;
  restartFn?: (opts?: { labels?: string[] }) => string[];
}) => string[];
type IsMainModuleFn = (metaUrl: string, argv1?: string) => boolean;
type RunChromiumStepFn = (deps?: {
  global?: boolean;
  install?: (opts: { global: boolean }) => string;
  write?: (s: string) => void;
}) => string;

let killStaleDaemon: KillStaleDaemonFn;
let isManualBotRunning: IsManualBotRunningFn;
let restartLaunchdServices: RestartLaunchdServicesFn;
let isGlobalInstall: IsGlobalInstallFn;
let maybeRestartServices: MaybeRestartServicesFn;
let isMainModule: IsMainModuleFn;
let runChromiumStep: RunChromiumStepFn;

beforeAll(async () => {
  // Dynamic import avoids TypeScript transform issues with plain .mjs files.
  // pathToFileURL converts the absolute path to a file:// URL so Windows ESM
  // loaders accept it (bare absolute paths like C:\... are rejected by the loader).
  const url = pathToFileURL(resolve(_testDir, '..', 'scripts', 'postinstall.mjs')).href;
  const mod = await import(url);
  killStaleDaemon = mod.killStaleDaemon as KillStaleDaemonFn;
  isManualBotRunning = mod.isManualBotRunning as IsManualBotRunningFn;
  restartLaunchdServices = mod.restartLaunchdServices as RestartLaunchdServicesFn;
  isGlobalInstall = mod.isGlobalInstall as IsGlobalInstallFn;
  maybeRestartServices = mod.maybeRestartServices as MaybeRestartServicesFn;
  isMainModule = mod.isMainModule as IsMainModuleFn;
  runChromiumStep = mod.runChromiumStep as RunChromiumStepFn;
});

describe('killStaleDaemon', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'afk-kill-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('silently returns when PID file does not exist', () => {
    const missing = join(tmpDir, 'no-such.pid');
    expect(() => killStaleDaemon(missing)).not.toThrow();
  });

  it('silently returns when PID file contains non-numeric content', () => {
    const pidFile = join(tmpDir, 'garbage.pid');
    writeFileSync(pidFile, 'not-a-pid');
    const killFn = vi.fn();
    expect(() => killStaleDaemon(pidFile, killFn)).not.toThrow();
    expect(killFn).not.toHaveBeenCalled();
  });

  it('silently returns when process.kill throws ESRCH (process not found)', () => {
    const pidFile = join(tmpDir, 'stale.pid');
    writeFileSync(pidFile, '999999999');
    const killFn = vi.fn(() => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    expect(() => killStaleDaemon(pidFile, killFn)).not.toThrow();
  });

  it('calls killFn(pid, "SIGTERM") when PID file contains a valid numeric PID', () => {
    const pidFile = join(tmpDir, 'live.pid');
    writeFileSync(pidFile, '12345');
    const killFn = vi.fn();
    killStaleDaemon(pidFile, killFn);
    expect(killFn).toHaveBeenCalledWith(12345, 'SIGTERM');
  });

  it('silently returns when killFn throws EPERM (cross-user permission denied)', () => {
    const pidFile = join(tmpDir, 'other-user.pid');
    writeFileSync(pidFile, '42');
    const killFn = vi.fn(() => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    expect(() => killStaleDaemon(pidFile, killFn)).not.toThrow();
    expect(killFn).toHaveBeenCalledWith(42, 'SIGTERM');
  });
});

describe('isManualBotRunning', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'afk-botprobe-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns null when the PID file does not exist', () => {
    const missing = join(tmpDir, 'no-such.pid');
    const probeFn = vi.fn();
    expect(isManualBotRunning(missing, probeFn)).toBeNull();
    expect(probeFn).not.toHaveBeenCalled();
  });

  it('returns null (and never probes) for non-numeric PID content', () => {
    const pidFile = join(tmpDir, 'garbage.pid');
    writeFileSync(pidFile, 'not-a-pid');
    const probeFn = vi.fn();
    expect(isManualBotRunning(pidFile, probeFn)).toBeNull();
    expect(probeFn).not.toHaveBeenCalled();
  });

  it('returns the PID and probes with signal 0 when the process is alive', () => {
    const pidFile = join(tmpDir, 'live.pid');
    writeFileSync(pidFile, '4321');
    const probeFn = vi.fn(); // no throw = process exists
    expect(isManualBotRunning(pidFile, probeFn)).toBe(4321);
    expect(probeFn).toHaveBeenCalledWith(4321, 0);
  });

  it('returns null when the probe throws ESRCH (stale PID, process gone)', () => {
    const pidFile = join(tmpDir, 'stale.pid');
    writeFileSync(pidFile, '999999999');
    const probeFn = vi.fn(() => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    expect(isManualBotRunning(pidFile, probeFn)).toBeNull();
  });

  it('returns null when the probe throws EPERM (process owned by another user)', () => {
    const pidFile = join(tmpDir, 'other.pid');
    writeFileSync(pidFile, '42');
    const probeFn = vi.fn(() => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    expect(isManualBotRunning(pidFile, probeFn)).toBeNull();
  });

  it('does NOT delete a stale PID file (read-only, unlike manager.isRunning)', () => {
    const pidFile = join(tmpDir, 'stale-keep.pid');
    writeFileSync(pidFile, '999999999');
    const probeFn = vi.fn(() => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    isManualBotRunning(pidFile, probeFn);
    expect(existsSync(pidFile)).toBe(true);
  });
});

describe('restartLaunchdServices', () => {
  const HOME = '/Users/tester';
  const TELEGRAM_PLIST = join(HOME, 'Library', 'LaunchAgents', 'com.afk.telegram.plist');
  const DAEMON_PLIST = join(HOME, 'Library', 'LaunchAgents', 'com.afk.daemon.plist');

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns [] and never shells out when no service plist exists', () => {
    const execFn = vi.fn();
    const result = restartLaunchdServices({
      home: HOME,
      uid: 1000,
      existsFn: () => false,
      execFn,
    });
    expect(result).toEqual([]);
    expect(execFn).not.toHaveBeenCalled();
  });

  it('restarts only services whose plist exists, with the correct kickstart argv', () => {
    const execFn = vi.fn();
    const result = restartLaunchdServices({
      home: HOME,
      uid: 1000,
      existsFn: (p) => p === TELEGRAM_PLIST, // only telegram installed
      execFn,
    });
    expect(result).toEqual(['com.afk.telegram']);
    expect(execFn).toHaveBeenCalledTimes(1);
    expect(execFn).toHaveBeenCalledWith(['kickstart', '-k', 'gui/1000/com.afk.telegram']);
  });

  it('restarts both services when both plists exist', () => {
    const execFn = vi.fn();
    const result = restartLaunchdServices({
      home: HOME,
      uid: 501,
      existsFn: (p) => p === TELEGRAM_PLIST || p === DAEMON_PLIST,
      execFn,
    });
    expect(result).toEqual(['com.afk.telegram', 'com.afk.daemon']);
    expect(execFn).toHaveBeenNthCalledWith(1, ['kickstart', '-k', 'gui/501/com.afk.telegram']);
    expect(execFn).toHaveBeenNthCalledWith(2, ['kickstart', '-k', 'gui/501/com.afk.daemon']);
  });

  it('swallows a launchctl error for one service and still attempts the other', () => {
    const execFn = vi.fn((argv: string[]) => {
      if (argv[2]?.endsWith('com.afk.telegram')) {
        throw new Error('Could not find service'); // not loaded
      }
    });
    const result = restartLaunchdServices({
      home: HOME,
      uid: 501,
      // Both plists present, dist/cli.mjs absent: exercise the raw-kickstart
      // path. A blanket `() => true` also reported cli.mjs present, which
      // routed into the REAL `afk service restart` (see the invariant above).
      existsFn: (p) => p === TELEGRAM_PLIST || p === DAEMON_PLIST,
      execFn,
    });
    // telegram threw → excluded; daemon succeeded → included. No throw.
    expect(result).toEqual(['com.afk.daemon']);
    expect(execFn).toHaveBeenCalledTimes(2);
  });

  it('falls back to raw kickstart via execFn when the CLI restartFn throws', () => {
    // Plists AND dist/cli.mjs all reported present, so the CLI restart path is
    // tried first. It is injected (never the real `afk service restart`) and
    // throws, which must fall through to the raw launchctl kickstart.
    const restartFn = vi.fn(() => {
      throw new Error('simulated CLI restart failure');
    });
    const execFn = vi.fn();
    const result = restartLaunchdServices({
      home: HOME,
      uid: 501,
      labels: ['com.afk.daemon'],
      existsFn: () => true,
      restartFn,
      execFn,
    });
    expect(result).toEqual(['com.afk.daemon']);
    expect(restartFn).toHaveBeenCalledTimes(1);
    expect(restartFn.mock.calls[0]?.[2]).toBe('daemon');
    expect(execFn).toHaveBeenCalledTimes(1);
    expect(execFn).toHaveBeenCalledWith(['kickstart', '-k', 'gui/501/com.afk.daemon']);
  });

  it('honours a custom labels list', () => {
    const execFn = vi.fn();
    const result = restartLaunchdServices({
      home: HOME,
      uid: 1000,
      labels: ['com.afk.daemon'],
      existsFn: (p) => p === DAEMON_PLIST,
      execFn,
    });
    expect(result).toEqual(['com.afk.daemon']);
    expect(execFn).toHaveBeenCalledWith(['kickstart', '-k', 'gui/1000/com.afk.daemon']);
  });
});

// ─── isGlobalInstall ─────────────────────────────────────────────────────────
// Tests verify the global-install guard introduced to prevent daemon restarts
// during local `pnpm install` runs inside source checkouts and worktrees.
// All tests inject pkgRoot, env, and existsFn so no real filesystem or npm
// lifecycle environment leaks into the assertions.
describe('isGlobalInstall', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'afk-globalinstall-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns true when npm_config_global is "true" and no .git marker exists', () => {
    // Simulates: npm install -g agent-afk landing under a global node_modules.
    const env = { npm_config_global: 'true' };
    const noGit = (_p: string) => false; // no .git
    expect(isGlobalInstall(tmpDir, env, noGit)).toBe(true);
  });

  it('returns false when npm_config_global is absent', () => {
    // Simulates: plain `pnpm install` in any local context.
    const env: Record<string, string | undefined> = {};
    const noGit = (_p: string) => false;
    expect(isGlobalInstall(tmpDir, env, noGit)).toBe(false);
  });

  it('returns false when npm_config_global is "false"', () => {
    const env = { npm_config_global: 'false' };
    const noGit = (_p: string) => false;
    expect(isGlobalInstall(tmpDir, env, noGit)).toBe(false);
  });

  it('returns false when npm_config_global is "true" but .git marker exists (source checkout)', () => {
    // Belt-and-suspenders: even if npm_config_global were somehow set to "true"
    // inside a repo (e.g. a misconfigured CI job), the .git marker prevents restart.
    const gitDir = join(tmpDir, '.git');
    mkdirSync(gitDir);
    const env = { npm_config_global: 'true' };
    // Use real existsSync — .git dir was just created in tmpDir.
    expect(isGlobalInstall(tmpDir, env, existsSync)).toBe(false);
  });

  it('returns false when .git is a file (managed git worktree)', () => {
    // Worktrees use a .git FILE pointing back to the main tree, not a directory.
    const gitFile = join(tmpDir, '.git');
    writeFileSync(gitFile, 'gitdir: /some/main/worktree/.git/worktrees/branch\n');
    const env = { npm_config_global: 'true' };
    expect(isGlobalInstall(tmpDir, env, existsSync)).toBe(false);
  });

  it('returns false when npm_config_global is undefined (not set at all)', () => {
    const env: Record<string, string | undefined> = { npm_config_global: undefined };
    const noGit = (_p: string) => false;
    expect(isGlobalInstall(tmpDir, env, noGit)).toBe(false);
  });
});

// ─── maybeRestartServices ─────────────────────────────────────────────────────
// Tests verify the call-site gate: the decision logic that guards daemon
// restarts. These tests exercise the extracted maybeRestartServices() helper
// directly — without running the isMain block — so the guard is reachable
// from a unit test. Removing the isGlobalInstall guard inside
// maybeRestartServices makes three of these tests fail: the
// "npm_config_global is absent" case, the ".git marker is present" case,
// and the "uses the default pkgRoot" case.
//
// All tests inject platform, env, pkgRoot, existsFn, and restartFn so no real
// filesystem or npm lifecycle environment leaks into the assertions.
describe('maybeRestartServices', () => {
  const FAKE_PKG_ROOT = '/fake/pkg/root';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does NOT call restartFn when npm_config_global is absent', () => {
    // Simulates: plain `pnpm install` in any local context (no lifecycle env var).
    const restartFn = vi.fn(() => [] as string[]);
    const result = maybeRestartServices({
      platform: 'darwin',
      env: {}, // npm_config_global absent
      pkgRoot: FAKE_PKG_ROOT,
      existsFn: () => false, // no .git
      restartFn,
    });
    expect(result).toEqual([]);
    expect(restartFn).not.toHaveBeenCalled();
  });

  it('does NOT call restartFn when npm_config_global="true" but .git marker is present', () => {
    // Simulates: a cron job running `pnpm install` inside a source checkout or
    // managed worktree — the .git marker unambiguously rules out a global install.
    const restartFn = vi.fn(() => [] as string[]);
    const result = maybeRestartServices({
      platform: 'darwin',
      env: { npm_config_global: 'true' },
      pkgRoot: FAKE_PKG_ROOT,
      existsFn: (p) => p === join(FAKE_PKG_ROOT, '.git'), // .git present
      restartFn,
    });
    expect(result).toEqual([]);
    expect(restartFn).not.toHaveBeenCalled();
  });

  it('calls restartFn with labels: ["com.afk.daemon"] when npm_config_global="true", no .git, platform="darwin"', () => {
    // Simulates: a genuine `npm install -g agent-afk` — both detection signals
    // confirm a global install, so the daemon is restarted.
    const receivedOpts: Array<{ labels?: string[] }> = [];
    const restartFn = vi.fn((opts?: { labels?: string[] }) => {
      receivedOpts.push(opts ?? {});
      return ['com.afk.daemon'];
    });
    const result = maybeRestartServices({
      platform: 'darwin',
      env: { npm_config_global: 'true' },
      pkgRoot: FAKE_PKG_ROOT,
      existsFn: () => false, // no .git
      restartFn,
    });
    expect(result).toEqual(['com.afk.daemon']);
    expect(restartFn).toHaveBeenCalledOnce();
    expect(receivedOpts[0]?.labels).toEqual(['com.afk.daemon']);
  });

  it('does NOT call restartFn when platform is not "darwin"', () => {
    // Simulates: Linux, Windows, or any non-macOS platform where launchd is
    // unavailable — restartFn must never be called regardless of the env var.
    const restartFn = vi.fn(() => [] as string[]);
    const result = maybeRestartServices({
      platform: 'linux',
      env: { npm_config_global: 'true' },
      pkgRoot: FAKE_PKG_ROOT,
      existsFn: () => false, // no .git
      restartFn,
    });
    expect(result).toEqual([]);
    expect(restartFn).not.toHaveBeenCalled();
  });

  it('uses the default pkgRoot (package root via fileURLToPath) when pkgRoot is omitted', () => {
    // Exercises the default-argument path: pkgRoot falls back to
    // fileURLToPath(new URL('..', import.meta.url)) rather than .pathname.
    // Note: the checkout path has no percent-encoded characters, so this test
    // cannot directly catch a fileURLToPath-vs-.pathname regression. What it
    // does confirm is that the default is derived at all (the probed path
    // contains the expected .git suffix) and that omitting pkgRoot does not
    // suppress the restart when all other guards pass.
    // platform MUST be 'darwin' and npm_config_global 'true' — otherwise the
    // platform/env guards return before the default pkgRoot is ever read.
    // scripts/postinstall.mjs and this file are both one level below the
    // package root, so the same relative URL resolves the expected root.
    const expectedGitMarker = join(fileURLToPath(new URL('..', import.meta.url)), '.git');
    const probed: string[] = [];
    const existsFn = (p: string) => {
      probed.push(p);
      return false; // no .git → treated as a global install
    };
    const receivedOpts: Array<{ labels?: string[] }> = [];
    const restartFn = vi.fn((opts?: { labels?: string[] }) => {
      receivedOpts.push(opts ?? {});
      return ['com.afk.daemon'];
    });
    const result = maybeRestartServices({
      platform: 'darwin',
      env: { npm_config_global: 'true' },
      existsFn,
      restartFn,
    });
    expect(probed).toEqual([expectedGitMarker]);
    expect(result).toEqual(['com.afk.daemon']);
    expect(restartFn).toHaveBeenCalledOnce();
    expect(receivedOpts[0]?.labels).toEqual(['com.afk.daemon']);
  });
});
// ─── isMainModule ─────────────────────────────────────────────────────────────
// Tests verify the latent bug fixed in #2198: the raw `file://${argv1}` comparison
// returns false when the install path contains URL-encoding-required characters
// (spaces, non-ASCII). isMainModule() uses fileURLToPath + realpathSync so the
// comparison is always on decoded, symlink-resolved absolute paths.
describe('isMainModule', () => {
  // Build valid cross-platform file:// URLs from real OS-rooted paths via
  // pathToFileURL so Windows file URLs include the drive letter (file:///C:/…).
  // Bare POSIX-style URLs like file:///some/path are invalid on Windows and cause
  // fileURLToPath to throw "File URL path must be absolute".
  const scriptUrl = pathToFileURL(join(tmpdir(), 'script.mjs')).href;
  const otherUrl = pathToFileURL(join(tmpdir(), 'other.mjs')).href;
  const otherPath = fileURLToPath(otherUrl);

  it('returns false when argv1 is undefined', () => {
    expect(isMainModule(scriptUrl, undefined)).toBe(false);
  });

  it('returns false when argv1 is an empty string', () => {
    expect(isMainModule(scriptUrl, '')).toBe(false);
  });

  it('returns true when metaUrl and argv1 refer to the same real path', async () => {
    // Use import.meta.url of THIS test file and its resolved path — both are
    // guaranteed to exist on disk so realpathSync succeeds and the comparison
    // exercises the happy path.
    const thisFile = new URL(import.meta.url);
    // fileURLToPath(import.meta.url) is the real path of this test file.
    const { fileURLToPath: fup } = await import('node:url');
    const realPath = fup(thisFile);
    expect(isMainModule(import.meta.url, realPath)).toBe(true);
  });

  it('returns false when metaUrl and argv1 refer to different files', () => {
    // scriptUrl and otherUrl are both valid cross-platform file:// URLs but
    // point to different (non-existent) paths, so isMainModule returns false.
    expect(isMainModule(scriptUrl, otherPath)).toBe(false);
  });

  it('handles a space-containing path without throwing (the URL-encoding bug)', () => {
    // This is the latent bug fixed by #2198. Previously:
    //   import.meta.url === `file://${process.argv[1]}`
    // would compare the URL-encoded form with the raw argv1 and return false
    // even when they represent the same file.
    //
    // The fix uses fileURLToPath on metaUrl and realpathSync on argv1.
    // Since argv1 does not exist on disk, realpathSync throws; isMainModule()
    // catches and falls back to comparing fileURLToPath(metaUrl) === argv1.
    // pathToFileURL produces a valid file:// URL including the drive letter on
    // Windows (file:///C:/…/my%20dir/script.mjs), making fileURLToPath round-trip
    // safe on all platforms.
    const spaceUrl = pathToFileURL(join(tmpdir(), 'my dir', 'script.mjs')).href;
    const rawPath = fileURLToPath(spaceUrl); // decoded, OS-native path (space not percent-encoded)
    expect(isMainModule(spaceUrl, rawPath)).toBe(true);
  });

  it('handles non-ASCII characters in the path without throwing', () => {
    // café contains a non-ASCII character; pathToFileURL percent-encodes it
    // (é → %C3%A9) in the URL, and fileURLToPath decodes it back on both sides.
    const cafeUrl = pathToFileURL(join(tmpdir(), 'café', 'script.mjs')).href;
    const rawPath = fileURLToPath(cafeUrl); // decoded OS-native path with é literal
    expect(isMainModule(cafeUrl, rawPath)).toBe(true);
  });

  it('returns false for a non-existent argv1 that does not match', () => {
    // scriptUrl and otherPath refer to different (non-existent) files;
    // realpathSync throws for both, and the fallback fileURLToPath comparison
    // sees different paths, so isMainModule returns false.
    expect(isMainModule(scriptUrl, otherPath)).toBe(false);
  });
});

// The Chromium download (#5878) is unit-tested in isolation in
// postinstall-chromium.test.ts; these pin that postinstall.mjs actually runs it.
describe('runChromiumStep (postinstall wiring)', () => {
  it('the main block runs the Chromium step', () => {
    const src = readFileSync(resolve(_testDir, '..', 'scripts', 'postinstall.mjs'), 'utf8');
    const main = src.slice(src.indexOf('if (isMain) {'), src.indexOf('process.exit(0);'));
    expect(main).toContain('runChromiumStep();');
  });

  it('passes the global flag to the installer and prints its notice', () => {
    const install = vi.fn(() => 'installed');
    const write = vi.fn();
    expect(runChromiumStep({ global: true, install, write })).toBe('installed');
    expect(install).toHaveBeenCalledWith({ global: true });
    expect(write).toHaveBeenCalledWith(expect.stringContaining('Installed the Playwright Chromium browser'));
  });

  it('defaults the global flag to isGlobalInstall(): a non-global install skips silently', () => {
    vi.stubEnv('npm_config_global', '');
    try {
      const install = vi.fn(() => 'not-global');
      const write = vi.fn();
      expect(runChromiumStep({ install, write })).toBe('not-global');
      expect(install).toHaveBeenCalledWith({ global: false });
      expect(write).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('is fail-open when the installer throws', () => {
    const write = vi.fn();
    expect(runChromiumStep({ global: true, install: () => { throw new Error('boom'); }, write })).toBe('failed');
    expect(write).not.toHaveBeenCalled();
  });
});
