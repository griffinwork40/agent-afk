import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  autoInstallEnabled,
  installChromium,
  launchGuardedChromium,
  launchWithAutoInstall,
  parseAutoInstallFlag,
  resetAutoInstallState,
  type SpawnFn,
} from './auto-install.js';

const MISSING = "browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1234/chrome";

/** Fake child that exits with `code` once `finish()` is called (or immediately). */
function fakeSpawn(code: number | null, opts: { auto?: boolean; stderr?: string; error?: Error } = {}) {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const finishers: Array<() => void> = [];
  const kill = vi.fn(() => true);
  const spawnFn: SpawnFn = (command, args) => {
    calls.push({ command, args });
    let onClose: ((c: number | null, s: string | null) => void) | undefined;
    let onError: ((e: Error) => void) | undefined;
    let onData: ((chunk: unknown) => void) | undefined;
    const finish = (): void => {
      if (opts.error !== undefined) return onError?.(opts.error);
      if (opts.stderr !== undefined) onData?.(opts.stderr);
      onClose?.(code, code === null ? 'SIGTERM' : null);
    };
    finishers.push(finish);
    if (opts.auto !== false) queueMicrotask(finish);
    return {
      stderr: { on: (_e: 'data', cb: (chunk: unknown) => void) => { onData = cb; } },
      on: ((event: string, cb: never) => {
        if (event === 'close') onClose = cb;
        else onError = cb;
      }) as never,
      kill,
    };
  };
  return { spawnFn, calls, finishers, kill };
}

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
      launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', enabled: () => true, onInstallStart, onInstallDone }),
    ).resolves.toBe('browser');
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([{ command: process.execPath, args: ['/pw/cli.js', 'install', 'chromium', '--no-progress'] }]);
    expect(onInstallStart).toHaveBeenCalledTimes(1);
    expect(onInstallDone).toHaveBeenCalledTimes(1);
  });

  it('install failure surfaces the original error plus the attempt and reason', async () => {
    const { spawnFn } = fakeSpawn(1, { stderr: 'Error: getaddrinfo ENOTFOUND cdn.playwright.dev\n' });
    const original = new Error(MISSING);
    const attempt = vi.fn().mockRejectedValue(original);
    const onInstallDone = vi.fn();
    const err = (await launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', enabled: () => true, onInstallDone }).catch((e: unknown) => e)) as Error;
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
    await expect(launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', enabled: () => true })).rejects.toThrow(MISSING);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
  });

  it('a non-missing launch error does not trigger an install', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const libs = new Error('browserType.launch: Host system is missing dependencies to run browsers');
    const attempt = vi.fn().mockRejectedValue(libs);
    await expect(launchWithAutoInstall(attempt, { spawnFn, resolveCli: () => '/pw/cli.js', enabled: () => true })).rejects.toBe(libs);
    expect(calls).toHaveLength(0);
  });

  it('a missing playwright package does not trigger an install', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const pkg = new Error("Cannot find package 'playwright'");
    await expect(launchWithAutoInstall(vi.fn().mockRejectedValue(pkg), { spawnFn, resolveCli: () => '/pw/cli.js', enabled: () => true })).rejects.toBe(pkg);
    expect(calls).toHaveLength(0);
  });

  it('opt-out disables the install', async () => {
    const { spawnFn, calls } = fakeSpawn(0);
    const original = new Error(MISSING);
    await expect(launchWithAutoInstall(vi.fn().mockRejectedValue(original), { spawnFn, resolveCli: () => '/pw/cli.js', enabled: () => false })).rejects.toBe(original);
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
    const deps = { spawnFn, resolveCli: () => '/pw/cli.js' };
    const a = installChromium(deps);
    const b = installChromium(deps);
    expect(calls).toHaveLength(1);
    finishers[0]!();
    await expect(Promise.all([a, b])).resolves.toEqual([undefined, undefined]);
    // Settled → a later call starts a fresh install.
    void installChromium(deps).catch(() => undefined);
    expect(calls).toHaveLength(2);
  });

  it('kills the child and rejects when its own timeout elapses', async () => {
    vi.useFakeTimers();
    try {
      const { spawnFn, finishers, kill } = fakeSpawn(null, { auto: false });
      const p = installChromium({ spawnFn, resolveCli: () => '/pw/cli.js', timeoutMs: 1000 });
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
    await expect(installChromium({ spawnFn, resolveCli: () => '/pw/cli.js' })).rejects.toThrow(/could not start the Playwright installer: ENOENT/);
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
