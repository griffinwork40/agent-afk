import { describe, it, expect, vi } from 'vitest';
import { dirname, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const _testDir = dirname(fileURLToPath(import.meta.url));

type Outcome = 'not-global' | 'skipped' | 'no-cli' | 'installed' | 'failed';
interface Mod {
  chromiumInstallSkipped(env: Record<string, string | undefined>): boolean;
  resolvePlaywrightCli(fromUrl?: string): string | undefined;
  maybeInstallChromium(opts: {
    global: boolean;
    env?: Record<string, string | undefined>;
    resolveCli?: () => string | undefined;
    spawnSyncFn?: (...args: unknown[]) => unknown;
    timeoutMs?: number;
  }): Outcome;
  chromiumInstallNotice(outcome: Outcome): string;
  CHROMIUM_INSTALL_TIMEOUT_MS: number;
}

async function load(): Promise<Mod> {
  const url = pathToFileURL(resolve(_testDir, '..', 'scripts', 'postinstall-chromium.mjs')).href;
  return (await import(url)) as Mod;
}

const ok = () => ({ status: 0, error: undefined });

describe('postinstall-chromium', () => {
  it('runs the bundled CLI install with an argv array for a global install', async () => {
    const m = await load();
    const spawnSyncFn = vi.fn(ok);
    expect(m.maybeInstallChromium({ global: true, env: {}, resolveCli: () => '/pw/cli.js', spawnSyncFn })).toBe('installed');
    expect(spawnSyncFn).toHaveBeenCalledTimes(1);
    const [cmd, argv, opts] = spawnSyncFn.mock.calls[0] as unknown as [string, string[], { timeout: number; stdio: unknown }];
    expect(cmd).toBe(process.execPath);
    expect(argv).toEqual(['/pw/cli.js', 'install', 'chromium', '--no-progress']);
    expect(opts.timeout).toBe(m.CHROMIUM_INSTALL_TIMEOUT_MS);
  });

  it('does nothing for a non-global (checkout / worktree) install', async () => {
    const m = await load();
    const spawnSyncFn = vi.fn(ok);
    expect(m.maybeInstallChromium({ global: false, env: {}, resolveCli: () => '/pw/cli.js', spawnSyncFn })).toBe('not-global');
    expect(spawnSyncFn).not.toHaveBeenCalled();
  });

  it.each([
    [{ AFK_BROWSER_AUTO_INSTALL: '0' }],
    [{ AFK_BROWSER_AUTO_INSTALL: 'false' }],
    [{ PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' }],
    [{ PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: 'true' }],
  ])('honours the opt-out %j', async (env) => {
    const m = await load();
    const spawnSyncFn = vi.fn(ok);
    expect(m.maybeInstallChromium({ global: true, env, resolveCli: () => '/pw/cli.js', spawnSyncFn })).toBe('skipped');
    expect(spawnSyncFn).not.toHaveBeenCalled();
  });

  it('treats empty/0 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD and AFK_BROWSER_AUTO_INSTALL=1 as not skipped', async () => {
    const m = await load();
    expect(m.chromiumInstallSkipped({ PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '' })).toBe(false);
    expect(m.chromiumInstallSkipped({ PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '0' })).toBe(false);
    expect(m.chromiumInstallSkipped({ AFK_BROWSER_AUTO_INSTALL: '1' })).toBe(false);
  });

  it('is fail-open on a non-zero exit, a timeout, and a throwing spawn', async () => {
    const m = await load();
    const base = { global: true, env: {}, resolveCli: () => '/pw/cli.js' };
    expect(m.maybeInstallChromium({ ...base, spawnSyncFn: () => ({ status: 1 }) })).toBe('failed');
    // spawnSync reports a timeout as error ETIMEDOUT with a null status.
    const timedOut = Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' });
    expect(m.maybeInstallChromium({ ...base, spawnSyncFn: () => ({ status: null, error: timedOut }) })).toBe('failed');
    expect(m.maybeInstallChromium({ ...base, spawnSyncFn: () => { throw new Error('boom'); } })).toBe('failed');
    expect(m.maybeInstallChromium({ ...base, resolveCli: () => { throw new Error('boom'); } })).toBe('failed');
  });

  it('skips quietly when the bundled CLI cannot be resolved', async () => {
    const m = await load();
    expect(m.maybeInstallChromium({ global: true, env: {}, resolveCli: () => undefined, spawnSyncFn: vi.fn() })).toBe('no-cli');
  });

  it('resolves the real bundled CLI path from the package', async () => {
    const m = await load();
    expect(m.resolvePlaywrightCli()).toMatch(/playwright[\\/]cli\.js$/);
  });

  it('prints at most one short line, only claiming success after success', async () => {
    const m = await load();
    expect(m.chromiumInstallNotice('installed')).toContain('Installed');
    expect(m.chromiumInstallNotice('failed')).toContain('Could not');
    for (const o of ['not-global', 'skipped', 'no-cli'] as const) expect(m.chromiumInstallNotice(o)).toBe('');
    expect(m.chromiumInstallNotice('failed').trim().split('\n')).toHaveLength(1);
  });
});
