import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  autoInstallEnabled,
  holdInstall,
  installChromium,
  launchGuardedChromium,
  launchWithAutoInstall,
  parseAutoInstallFlag,
  resetAutoInstallState,
  untilAborted,
  type SpawnFn,
} from './auto-install.js';

const MISSING = "browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1234/chrome";

type SpawnOpts = Parameters<SpawnFn>[2];

/**
 * Fake installer child that exits with `code` once `finish()` is called (or
 * immediately). `output` is written to the log file descriptor the installer
 * was given, the way the real child's stdout/stderr would be.
 */
function fakeSpawn(code: number | null, opts: { auto?: boolean; output?: string; error?: Error } = {}) {
  const calls: Array<{ command: string; args: readonly string[]; options: SpawnOpts }> = [];
  const finishers: Array<() => void> = [];
  const kill = vi.fn(() => true);
  const ref = vi.fn();
  const unref = vi.fn();
  const spawnFn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    // The installer must close its own copy before the parent closes ours.
    const fd = typeof options.stdio[2] === 'number' ? fs.openSync(logPathOf(options), 'a') : undefined;
    let onClose: ((c: number | null, s: string | null) => void) | undefined;
    let onError: ((e: Error) => void) | undefined;
    const finish = (): void => {
      if (fd !== undefined) {
        if (opts.output !== undefined) fs.writeSync(fd, opts.output);
        fs.closeSync(fd);
      }
      if (opts.error !== undefined) return onError?.(opts.error);
      onClose?.(code, code === null ? 'SIGTERM' : null);
    };
    finishers.push(finish);
    if (opts.auto !== false) queueMicrotask(finish);
    return {
      on: ((event: string, cb: never) => {
        if (event === 'close') onClose = cb;
        else onError = cb;
      }) as never,
      kill,
      ref,
      unref,
    };
  };
  return { spawnFn, calls, finishers, kill, ref, unref };
}

let logDir: string;
/** The single log file the installer under test writes to. */
function logPathOf(_options: SpawnOpts): string {
  const files = fs.readdirSync(logDir);
  expect(files).toHaveLength(1);
  return path.join(logDir, files[0]!);
}

beforeEach(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-auto-install-test-'));
  return () => fs.rmSync(logDir, { recursive: true, force: true });
});
beforeEach(() => resetAutoInstallState());

describe('AFK_BROWSER_AUTO_INSTALL', () => {
  it('defaults on and honours 0/false', () => {
    expect(parseAutoInstallFlag(undefined)).toBe(true);
    expect(parseAutoInstallFlag('1')).toBe(true);
    expect(parseAutoInstallFlag('0')).toBe(false);
    expect(parseAutoInstallFlag(' FALSE ')).toBe(false);
  });

  it('autoInstallEnabled reads the env var', () => {
    vi.stubEnv('AFK_BROWSER_AUTO_INSTALL', 'false');
    expect(autoInstallEnabled()).toBe(false);
    vi.stubEnv('AFK_BROWSER_AUTO_INSTALL', 'true');
    expect(autoInstallEnabled()).toBe(true);
  });
});

describe('launchWithAutoInstall', () => {
  it('missing binary → one install, one retry, success', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const attempt = vi.fn().mockRejectedValueOnce(new Error(MISSING)).mockResolvedValueOnce('browser');
    const onInstallStart = vi.fn();
    const onInstallDone = vi.fn();
    await expect(
      launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => true, onInstallStart, onInstallDone }),
    ).resolves.toBe('browser');
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(calls.map(({ command, args }) => ({ command, args }))).toEqual([{ command: process.execPath, args: ['/pw/cli.js', 'install', 'chromium', '--no-progress'] }]);
    expect(onInstallStart).toHaveBeenCalledTimes(1);
    expect(onInstallDone).toHaveBeenCalledTimes(1);
  });

  it('install failure surfaces the original error plus the attempt and reason', async () => {
    const { spawnFn } = fakeSpawn(1, { output: 'Downloading Chromium...\nError: getaddrinfo ENOTFOUND cdn.playwright.dev\n' });
    const original = new Error(MISSING);
    const attempt = vi.fn().mockRejectedValue(original);
    const onInstallDone = vi.fn();
    const err = (await launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => true, onInstallDone }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("Executable doesn't exist");
    expect(err.message).toContain('An automatic Chromium install was attempted and failed');
    expect(err.message).toContain('exit code 1');
    expect(err.message).toContain('ENOTFOUND');
    expect(err.cause).toBe(original);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(onInstallDone).not.toHaveBeenCalled();
  });

  it('retry that fails again propagates the retry error without a second install', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const attempt = vi.fn().mockRejectedValue(new Error(MISSING));
    await expect(launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => true })).rejects.toThrow(MISSING);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
  });

  it('a non-missing launch error does not trigger an install', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const libs = new Error('browserType.launch: Host system is missing dependencies to run browsers');
    const attempt = vi.fn().mockRejectedValue(libs);
    await expect(launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => true })).rejects.toBe(libs);
    expect(calls).toHaveLength(0);
  });

  it('a missing playwright package does not trigger an install', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const pkg = new Error("Cannot find package 'playwright'");
    await expect(launchWithAutoInstall(vi.fn().mockRejectedValue(pkg), { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => true })).rejects.toBe(pkg);
    expect(calls).toHaveLength(0);
  });

  it('opt-out disables the install', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const original = new Error(MISSING);
    await expect(launchWithAutoInstall(vi.fn().mockRejectedValue(original), { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => false })).rejects.toBe(original);
    expect(calls).toHaveLength(0);
  });

  it('omitting enabled + AFK_BROWSER_AUTO_INSTALL=false rethrows original error with no install', async () => {
    vi.stubEnv('AFK_BROWSER_AUTO_INSTALL', 'false');
    const { spawnFn, calls } = fakeSpawn(0);
    const original = new Error(MISSING);
    // No `enabled` option: falls back to autoInstallEnabled(), which reads the env var.
    await expect(
      launchWithAutoInstall(vi.fn().mockRejectedValue(original), { spawnFn, resolveCli: () => '/pw/cli.js', logDir }),
    ).rejects.toBe(original);
    expect(calls).toHaveLength(0);
  });

  it('reports an unresolvable bundled CLI as the failure reason', async () => {
    const err = (await launchWithAutoInstall(vi.fn().mockRejectedValue(new Error(MISSING)), { resolveCli: () => undefined, enabled: () => true }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('bundled Playwright CLI could not be resolved');
  });
});

describe('installChromium', () => {
  it('coalesces concurrent callers onto one child', async () => {
    const { spawnFn, calls, finishers } = fakeSpawn(0, { auto: false });
    const deps = { spawnFn, resolveCli: () => '/pw/cli.js', logDir };
    const a = installChromium(deps);
    const b = installChromium(deps);
    expect(calls).toHaveLength(1);
    finishers[0]!();
    await expect(Promise.all([a, b])).resolves.toEqual([undefined, undefined]);
    // Settled → a later call starts a fresh install.
    const c = installChromium(deps).catch(() => undefined);
    expect(calls).toHaveLength(2);
    finishers[1]!();
    await c;
  });

  it('kills the child and rejects when its own timeout elapses', async () => {
    vi.useFakeTimers();
    try {
      const { spawnFn, finishers, kill } = fakeSpawn(null, { auto: false });
      const p = installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir, timeoutMs: 1000 });
      const settled = p.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);
      expect(kill).toHaveBeenCalledWith('SIGTERM');
      finishers[0]!();
      expect(String(await settled)).toMatch(/did not finish within 1s/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a spawn error', async () => {
    const { spawnFn } = fakeSpawn(0, { error: new Error('ENOENT') });
    await expect(installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir })).rejects.toThrow(/could not start the Playwright installer: ENOENT/);
  });
});

describe('launchGuardedChromium', () => {
  it('stops the egress proxy when the launch fails and passes options through', async () => {
    const egress = { start: vi.fn().mockResolvedValue({ headless: true }), stop: vi.fn().mockResolvedValue(undefined) };
    const failing = { launch: vi.fn().mockRejectedValue(new Error(MISSING)) };
    await expect(launchGuardedChromium(failing as never, egress as never, true)).rejects.toThrow(MISSING);
    expect(egress.start).toHaveBeenCalledWith(true);
    expect(failing.launch).toHaveBeenCalledWith({ headless: true });
    expect(egress.stop).toHaveBeenCalledTimes(1);
  });
});

describe('installer process lifetime', () => {
  it('spawns detached with output to a log file, no pipe and no shell', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    await installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir });
    const { command, args, options } = calls[0]!;
    expect(command).toBe(process.execPath);
    expect(args[0]).toBe('/pw/cli.js');
    expect(options.detached).toBe(true);
    expect(options.windowsHide).toBe(true);
    expect(options).not.toHaveProperty('shell');
    // stdin ignored; stdout and stderr share one file descriptor, never 'pipe'/'inherit'.
    expect(options.stdio[0]).toBe('ignore');
    expect(typeof options.stdio[1]).toBe('number');
    expect(options.stdio[2]).toBe(options.stdio[1]);
    // The log is removed once the installer exits.
    expect(fs.readdirSync(logDir)).toEqual([]);
  });

  it('an install nobody waits for is unref\'d, so it never keeps the process alive', async () => {
    const { spawnFn, finishers, ref, unref } = fakeSpawn(0, { auto: false });
    const p = installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir });
    expect(unref).toHaveBeenCalledTimes(1);
    expect(ref).not.toHaveBeenCalled();
    finishers[0]!();
    await p;
  });

  it('the installer is referenced only while a caller waits for it', async () => {
    const { spawnFn, finishers, ref, unref } = fakeSpawn(0, { auto: false });
    const release = holdInstall();
    const p = installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir });
    expect(ref).toHaveBeenCalledTimes(1);
    expect(unref).not.toHaveBeenCalled();
    release();
    release(); // idempotent
    expect(unref).toHaveBeenCalledTimes(1);
    finishers[0]!();
    await p;
  });

  it('a waiter that gives up via untilAborted releases its hold', async () => {
    const { spawnFn, finishers, ref, unref } = fakeSpawn(0, { auto: false });
    const ac = new AbortController();
    const install = installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir });
    const wait = untilAborted(install, [ac.signal, () => new Error('render aborted')]);
    expect(ref).toHaveBeenCalledTimes(1);
    ac.abort();
    await expect(wait).rejects.toThrow('render aborted');
    expect(unref).toHaveBeenCalledTimes(2); // at spawn (no waiter yet), then on give-up
    finishers[0]!();
    await install;
  });

  it('launchWithAutoInstall holds the process for a foreground caller and releases on failure', async () => {
    const { spawnFn, ref, unref } = fakeSpawn(1, { output: 'boom\n' });
    const attempt = vi.fn().mockRejectedValue(new Error(MISSING));
    await expect(launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => true })).rejects.toThrow(/boom/);
    expect(ref).toHaveBeenCalledTimes(1);
    expect(unref).not.toHaveBeenCalled();
    // The hold was released: the next install, with nobody waiting, is unref'd.
    const next = fakeSpawn(0);
    await installChromium({ spawnFn: next.spawnFn, resolveCli: () => '/pw/cli.js', logDir });
    expect(next.unref).toHaveBeenCalledTimes(1);
    expect(next.ref).not.toHaveBeenCalled();
  });

  it('holdProcess: false leaves the installer unreferenced', async () => {
    const { spawnFn, ref } = fakeSpawn(0);
    const attempt = vi.fn().mockRejectedValueOnce(new Error(MISSING)).mockResolvedValueOnce('b');
    await launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', logDir, enabled: () => true, holdProcess: false });
    expect(ref).not.toHaveBeenCalled();
  });

  it('a synchronous spawn throw is reported and leaves no log behind', async () => {
    const spawnFn: SpawnFn = () => {
      throw new Error('EACCES');
    };
    await expect(installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir })).rejects.toThrow(/could not start the Playwright installer: EACCES/);
    expect(fs.readdirSync(logDir)).toEqual([]);
  });

  it('still installs (output discarded) when the log file cannot be opened', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    await installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir: path.join(logDir, 'missing', 'dir') });
    expect(calls[0]!.options.stdio).toEqual(['ignore', 'ignore', 'ignore']);
  });

  it('a pre-existing file at the log path is not truncated (symlink-safety)', async () => {
    // Pin Date.now so the planted symlink name matches exactly what openInstallLog will compute.
    const T = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(T);
    try {
      // Plant a victim file and a symlink pointing at it in the log dir.
      const victim = path.join(logDir, 'victim.txt');
      fs.writeFileSync(victim, 'secret');
      // Derive the exact log filename the installer would use and plant a symlink.
      const logName = `afk-chromium-install-${process.pid}-${T}.log`;
      const symlink = path.join(logDir, logName);
      fs.symlinkSync(victim, symlink);

      const { spawnFn, calls } = fakeSpawn(0);
      // openInstallLog must not truncate the victim via the symlink.
      await installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', logDir });
      // Install still ran (fell back to 'ignore' stdio).
      expect(calls[0]!.options.stdio).toEqual(['ignore', 'ignore', 'ignore']);
      // Victim file is intact.
      expect(fs.readFileSync(victim, 'utf8')).toBe('secret');
    } finally {
      dateSpy.mockRestore();
    }
  });
});
