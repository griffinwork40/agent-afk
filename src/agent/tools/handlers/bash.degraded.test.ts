/**
 * Read-only agents' bash on hosts with and without an OS sandbox.
 *
 * Platform, bubblewrap availability and the child process are all injected, so
 * every case runs on every CI platform. Nothing is really spawned.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFileSync: vi.fn(),
  debugLog: vi.fn(),
  floor: [] as string[],
}));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: mocks.spawn,
  execFileSync: mocks.execFileSync,
}));
vi.mock('../../../utils/debug.js', () => ({ debugLog: mocks.debugLog, isDebugEnabled: () => false }));
vi.mock('./write-denylist.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./write-denylist.js')>()),
  getUnresolvedWriteDenylist: () => mocks.floor,
}));

import { _resetSandboxNoticeForTests, onSandboxUnavailable } from '../../_lib/sandbox-notice.js';
import { errorSignature } from '../strategy-nudge.js';
import { SessionToolDispatcher } from '../dispatcher.js';
import { builtinToolSchemas } from '../schemas.js';
import { createBashHandler } from './bash.js';
import { buildSandboxedCommand, sandboxDescription } from './bash-sandbox.js';
import { _resetBwrapCacheForTests, _setBwrapExistsForTests } from './bash-sandbox.bwrap-probe.js';
import { SandboxUnavailableError, UNCONFINED_COMMAND_SHORT_NOTE } from './bash-sandbox.unavailable.js';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const usePlatform = (value: string): void => {
  Object.defineProperty(process, 'platform', { value, configurable: true });
};

/** bubblewrap state on the injected Linux host. */
function useBwrap(state: 'ready' | 'absent' | 'broken'): void {
  _resetBwrapCacheForTests();
  _setBwrapExistsForTests(() => state !== 'absent');
  mocks.execFileSync.mockImplementation(() => {
    if (state !== 'ready') throw Object.assign(new Error('exec failed'), { code: 'ENOENT' });
    return '';
  });
}

let exit: { code: number; stdout: string; stderr: string };
let warnings: string[];

beforeEach(() => {
  exit = { code: 0, stdout: 'out', stderr: '' };
  warnings = [];
  mocks.floor = [];
  mocks.spawn.mockReset().mockImplementation(() => {
    const stream = (): EventEmitter => Object.assign(new EventEmitter(), { setEncoding: () => undefined, destroy: () => undefined });
    const proc = Object.assign(new EventEmitter(), {
      pid: undefined, stdout: stream(), stderr: stream(), unref: () => undefined, kill: () => true,
    });
    setImmediate(() => {
      if (exit.stdout) proc.stdout.emit('data', Buffer.from(exit.stdout));
      if (exit.stderr) proc.stderr.emit('data', Buffer.from(exit.stderr));
      proc.emit('close', exit.code);
    });
    return proc;
  });
  mocks.execFileSync.mockReset();
  mocks.debugLog.mockReset();
  vi.stubEnv('AFK_BASH_SANDBOX', undefined);
  _resetSandboxNoticeForTests();
  onSandboxUnavailable((text) => { warnings.push(text); });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  _resetBwrapCacheForTests();
  _resetSandboxNoticeForTests();
  vi.unstubAllEnvs();
});

const readOnly = { readOnlyBash: true } as const;
const run = (handler = createBashHandler('default'), command = 'git status', context: { readOnlyBash?: boolean } = readOnly) =>
  handler({ command }, new AbortController().signal, context);
/** Binary and arguments of the nth spawn. */
const spawned = (n = 0): unknown[] => (mocks.spawn.mock.calls[n] as unknown[]).slice(0, -1);
const spawnEnv = (n = 0): Record<string, string> =>
  ((mocks.spawn.mock.calls[n] as unknown[]).at(-1) as { env: Record<string, string> }).env;

const HOSTS = [
  ['Windows', () => usePlatform('win32'), 'afk has no OS sandbox for Windows'],
  ['FreeBSD', () => usePlatform('freebsd'), 'afk has no OS sandbox for freebsd'],
  ['Linux without bubblewrap', () => { usePlatform('linux'); useBwrap('absent'); }, 'bubblewrap (bwrap) is not installed'],
] as const;

describe('sandbox available', () => {
  it.each([undefined, 'off', 'workspace-write'])('forces the read-only policy on macOS when AFK_BASH_SANDBOX=%s', async (value) => {
    usePlatform('darwin');
    vi.stubEnv('AFK_BASH_SANDBOX', value);
    const result = await run();
    expect(spawned()[0]).toBe('/usr/bin/sandbox-exec');
    expect(JSON.stringify(spawned()[1])).not.toContain('(allow file-write* (subpath');
    expect(result.content).toBe('out');
    expect(warnings).toEqual([]);
  });

  it('uses bubblewrap on Linux, without a warning', async () => {
    usePlatform('linux');
    useBwrap('ready');
    await run();
    expect(spawned()[0]).toBe('/usr/bin/bwrap');
    expect(spawned()[1]).not.toContain('--bind');
    expect(warnings).toEqual([]);
  });
});

describe.each(HOSTS)('no sandbox on the host: %s', (_name, setup, why) => {
  beforeEach(setup);

  it.each([undefined, '', 'off'])('runs exactly like ordinary bash when AFK_BASH_SANDBOX=%j', async (value) => {
    vi.stubEnv('AFK_BASH_SANDBOX', value);
    const result = await run();
    expect(result.isError).toBeFalsy();
    await run(createBashHandler('default'), 'git status', {});
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(spawned(0)).toEqual(spawned(1));
  });

  it('keeps the git-safe environment', async () => {
    await run();
    expect(spawnEnv()).toMatchObject({ GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
  });

  it('warns the human once, and the agent on every command', async () => {
    const handler = createBashHandler('default');
    const first = await run(handler);
    const second = await run(handler);
    // A second agent: no new human warning, but it gets its own full note.
    const other = await run();

    expect(warnings).toHaveLength(1);
    for (const text of [warnings[0]!, String(first.content), String(other.content)]) {
      expect(text).toContain(why);
      expect(text).toContain('Filesystem isolation is NOT enforced for');
      expect(text).toContain('Only command-level checks apply, and they can miss');
      expect(text).toContain('AFK_BASH_SANDBOX=read-only');
      expect(text).toContain('bubblewrap');
    }
    expect(warnings[0]).toContain('OS sandbox unavailable');
    expect(first.content).toMatch(/^out\n\n\[sandbox unavailable\]/);
    expect(second.content).toBe(`out\n\n${UNCONFINED_COMMAND_SHORT_NOTE}`);
  });

  it('never describes this mode as protected, in warnings, notes or debug logs', async () => {
    const handler = createBashHandler('default');
    const shown = [await run(handler), await run(handler)].map((r) => String(r.content));
    const logs = mocks.debugLog.mock.calls.flat().map(String);
    expect(logs.join('\n')).toContain('WITHOUT filesystem isolation');
    const claims = /read-only (mode|protected|sandbox)|(?<!un)(?:is|are|runs?) (?:sandboxed|confined|protected)|sandbox spawn/i;
    for (const text of [...shown, ...warnings, ...logs]) expect(text).not.toMatch(claims);
    expect(sandboxDescription('read-only')).toMatch(/^sandbox: unavailable/);
    expect(sandboxDescription('read-only')).not.toContain('read-only');
  });

  it('keeps the command error first, so retries of different failures are not merged', async () => {
    exit = { code: 1, stdout: '', stderr: '' };
    const result = await run();
    expect(result.content).toMatch(/^Command exited with code 1\n/);
    expect(errorSignature({ content: String(result.content), isError: true })).toBeNull();
  });

  it.each(['read-only', 'workspace-write'])('refuses every agent when AFK_BASH_SANDBOX=%s', async (value) => {
    vi.stubEnv('AFK_BASH_SANDBOX', value);
    await expect(run()).rejects.toBeInstanceOf(SandboxUnavailableError);
    await expect(run(createBashHandler('default'), 'git status', {})).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it('still fails on an invalid AFK_BASH_SANDBOX value', async () => {
    vi.stubEnv('AFK_BASH_SANDBOX', 'readonly');
    await expect(run()).rejects.toThrow(/not a recognised policy/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('the dispatcher still refuses a mutating command and runs a read-only one', async () => {
    const dispatcher = new SessionToolDispatcher({
      handlers: new Map([['bash', createBashHandler('default')]]),
      schemas: [...builtinToolSchemas],
      permissions: { allowedTools: ['bash'] },
      readOnlyBash: true,
    });
    const call = (command: string) =>
      dispatcher.execute({ id: 'call', name: 'bash', input: { command }, signal: new AbortController().signal });

    for (const command of ['git commit -m x', 'rm -rf build', 'echo x > file']) {
      const refused = await call(command);
      expect(refused.isError, command).toBe(true);
      expect(refused.content).toContain('read-only skill may not run mutating commands');
    }
    expect(mocks.spawn).not.toHaveBeenCalled();

    const allowed = await call('git status');
    expect(allowed.isError).toBeFalsy();
    expect(allowed.content).toContain('[sandbox unavailable]');
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });
});

describe('bubblewrap is installed while afk runs', () => {
  beforeEach(() => { usePlatform('linux'); useBwrap('absent'); });
  /** The binary appears on disk; the cached probe result is kept. */
  const install = (works: boolean): void => {
    _setBwrapExistsForTests((candidate) => candidate === '/usr/bin/bwrap');
    mocks.execFileSync.mockReset().mockImplementation(() => {
      if (!works) throw Object.assign(new Error('exec failed'), { code: 'EACCES' });
      return '';
    });
  };

  it('the next command uses it, and an absent binary is not executed again', async () => {
    const handler = createBashHandler('default');
    await run(handler);
    const probes = mocks.execFileSync.mock.calls.length;
    expect((await run(handler)).content).toContain('[sandbox unavailable]');
    expect(mocks.execFileSync).toHaveBeenCalledTimes(probes);

    install(true);
    const result = await run(handler);
    expect(spawned(2)[0]).toBe('/usr/bin/bwrap');
    expect(result.content).toBe('out');
  });

  it('a broken install refuses the next command', async () => {
    await run();
    install(false);
    await expect(run()).rejects.toThrow(/bubblewrap is installed at .*failed/);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });
});

describe('any other sandbox failure still refuses the command', () => {
  afterEach(() => { expect(warnings).toEqual([]); });

  it('bubblewrap is present but does not work', async () => {
    usePlatform('linux');
    useBwrap('broken');
    const error = await run().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SandboxUnavailableError);
    expect(String(error)).toMatch(/bubblewrap is installed at .*failed/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('bubblewrap is installed but the host forbids it: fails once, no unsandboxed retry', async () => {
    usePlatform('linux');
    useBwrap('ready');
    exit = { code: 1, stdout: '', stderr: 'bwrap: setting up uid map: Permission denied' };
    const result = await run();
    expect(result.isError).toBe(true);
    expect(result.content).toContain('setting up uid map');
    expect(result.content).not.toContain('[sandbox unavailable]');
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(spawned()[0]).toBe('/usr/bin/bwrap');
  });

  it('the macOS profile cannot be built', async () => {
    usePlatform('darwin');
    mocks.floor = ['/synthetic/control\u0001character'];
    await expect(run()).rejects.toThrow(/control character/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('the working directory is invalid, even on Linux without bubblewrap', async () => {
    usePlatform('linux');
    useBwrap('absent');
    await expect(run(createBashHandler('default', 'bad\0path'))).rejects.toThrow(/NUL/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('a writable grant overlaps the protected floor', () => {
    usePlatform('linux');
    useBwrap('ready');
    mocks.floor = [process.cwd()];
    const build = (): unknown => buildSandboxedCommand('true', 'workspace-write', process.cwd());
    expect(build).toThrow(/overlaps protected/);
    expect(build).not.toThrow(SandboxUnavailableError);
  });

  it.each(['EACCES', 'E2BIG'])('the sandbox binary fails to start (%s)', async (code) => {
    usePlatform('darwin');
    mocks.spawn.mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    await expect(run()).rejects.toThrow();
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });
});
