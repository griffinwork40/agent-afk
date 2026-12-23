/**
 * Tests for the macOS Swift input helper (compile-on-demand + JSON IPC).
 *
 * Invariant: NO real `swiftc` compile and NO real helper process. The child
 * process and filesystem are mocked via `vi.mock`.
 *
 * @module desktop/backend.macos.swift-helper.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as nodePath from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn(),
  realpath: vi.fn(async (p: string) => p),
}));

vi.mock('../paths.js', () => ({
  getAfkBinDir: () => '/fake-afk-home/bin',
}));

import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile, stat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  ensureSwiftHelper,
  invokeSwiftHelper,
  resetSwiftHelperCache,
  resolveSwiftSourcePath,
} from './backend.macos.swift-helper.js';
import { DesktopBackendError } from './types.js';
import { waitFor } from '../__test-utils__/wait-for.js';

const SWIFT_DIR = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), 'swift');
const SOURCE = nodePath.join(SWIFT_DIR, 'afk-desktop-input.swift');
const BINARY = nodePath.join('/fake-afk-home/bin', 'afk-desktop-input');
const HASH_FILE = nodePath.join('/fake-afk-home/bin', 'afk-desktop-input.sha256');
const SOURCE_BYTES = Buffer.from('// swift source');
const SOURCE_HASH = createHash('sha256').update(SOURCE_BYTES).digest('hex');

type ExecCb = (err: Error | null, stdout?: string, stderr?: string) => void;

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
}

function makeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn() };
  child.kill = vi.fn();
  return child;
}

/** Arrange the fs mocks so the cached binary is present and up-to-date. */
function mockCacheHit(): void {
  vi.mocked(stat).mockResolvedValue({} as Awaited<ReturnType<typeof stat>>);
  vi.mocked(readFile).mockImplementation((async (p: unknown) => {
    if (p === SOURCE) return SOURCE_BYTES;
    if (p === HASH_FILE) return `${SOURCE_HASH}\n`;
    throw new Error(`unexpected read ${String(p)}`);
  }) as typeof readFile);
}

/** Make `spawn` return a child that emits `stdout`/`stderr` then closes with `code`. */
function mockSpawnResult(code: number, out: string, err = ''): FakeChild {
  const child = makeChild();
  vi.mocked(spawn).mockImplementation((() => {
    queueMicrotask(() => {
      if (out) child.stdout.emit('data', Buffer.from(out));
      if (err) child.stderr.emit('data', Buffer.from(err));
      child.emit('close', code);
    });
    return child;
  }) as unknown as typeof spawn);
  return child;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(realpath).mockImplementation((async (p: unknown) => String(p)) as typeof realpath);
  resetSwiftHelperCache();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('resolveSwiftSourcePath', () => {
  it('accepts the bundled source inside the swift/ directory', async () => {
    await expect(resolveSwiftSourcePath(SOURCE)).resolves.toBe(SOURCE);
  });

  it('rejects a path outside the swift/ directory', async () => {
    await expect(resolveSwiftSourcePath('/tmp/evil.swift')).rejects.toThrow(/Refusing to compile/);
  });

  it('rejects a traversal that escapes the swift/ directory', async () => {
    const escaped = nodePath.join(SWIFT_DIR, '..', '..', 'evil.swift');
    await expect(resolveSwiftSourcePath(escaped)).rejects.toThrow(/Refusing to compile/);
  });

  it('rejects a symlink inside swift/ that resolves outside it', async () => {
    const link = nodePath.join(SWIFT_DIR, 'link.swift');
    vi.mocked(realpath).mockImplementation((async (p: unknown) =>
      (p === link ? '/etc/evil.swift' : String(p))) as typeof realpath);
    await expect(resolveSwiftSourcePath(link)).rejects.toThrow(/Refusing to compile/);
  });

  it('rejects a non-.swift file inside the swift/ directory', async () => {
    await expect(resolveSwiftSourcePath(nodePath.join(SWIFT_DIR, 'payload.sh'))).rejects.toThrow(/Refusing/);
  });

  it('maps an unresolvable path to INPUT_FAILED', async () => {
    vi.mocked(realpath).mockRejectedValueOnce(new Error('ENOENT'));
    const err = await resolveSwiftSourcePath(SOURCE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopBackendError);
    expect((err as DesktopBackendError).code).toBe('INPUT_FAILED');
  });
});

describe('ensureSwiftHelper — compile-on-demand and hash cache', () => {
  it('skips compilation when the cached hash matches the source hash', async () => {
    mockCacheHit();
    await expect(ensureSwiftHelper()).resolves.toBe(BINARY);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('compiles and writes the hash file when the hash is stale', async () => {
    vi.mocked(stat).mockResolvedValue({} as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockImplementation((async (p: unknown) =>
      (p === SOURCE ? SOURCE_BYTES : 'stale-hash')) as typeof readFile);
    vi.mocked(execFile).mockImplementation(((_c: string, _a: string[], _o: unknown, cb: ExecCb) => {
      cb(null, '', '');
    }) as unknown as typeof execFile);

    await expect(ensureSwiftHelper()).resolves.toBe(BINARY);
    const [cmd, args] = vi.mocked(execFile).mock.calls[0]!;
    expect(cmd).toBe('swiftc');
    expect(args).toEqual(['-O', '-o', BINARY, SOURCE]);
    expect(writeFile).toHaveBeenCalledWith(HASH_FILE, SOURCE_HASH, 'utf8');
  });

  it('compiles when the binary is missing', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(readFile).mockResolvedValue(SOURCE_BYTES as never);
    vi.mocked(execFile).mockImplementation(((_c: string, _a: string[], _o: unknown, cb: ExecCb) => {
      cb(null, '', '');
    }) as unknown as typeof execFile);
    await ensureSwiftHelper();
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('memoises: concurrent and repeat calls compile at most once', async () => {
    mockCacheHit();
    await Promise.all([ensureSwiftHelper(), ensureSwiftHelper()]);
    await ensureSwiftHelper();
    expect(readFile).toHaveBeenCalledTimes(2); // one source read + one hash read
  });

  it('maps a swiftc failure to INPUT_FAILED with an install hint', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(readFile).mockResolvedValue(SOURCE_BYTES as never);
    vi.mocked(execFile).mockImplementation(((_c: string, _a: string[], _o: unknown, cb: ExecCb) => {
      cb(new Error('swiftc: command not found'));
    }) as unknown as typeof execFile);
    const err = await ensureSwiftHelper().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopBackendError);
    expect((err as DesktopBackendError).code).toBe('INPUT_FAILED');
    expect((err as Error).message).toContain('xcode-select --install');
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('does not cache a rejected compile: the next call retries and can succeed', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(readFile).mockResolvedValue(SOURCE_BYTES as never);
    vi.mocked(execFile)
      .mockImplementationOnce(((_c: string, _a: string[], _o: unknown, cb: ExecCb) => {
        cb(new Error('transient swiftc failure'));
      }) as unknown as typeof execFile)
      .mockImplementationOnce(((_c: string, _a: string[], _o: unknown, cb: ExecCb) => {
        cb(null, '', '');
      }) as unknown as typeof execFile);
    await expect(ensureSwiftHelper()).rejects.toThrow(/transient swiftc failure/);
    await expect(ensureSwiftHelper()).resolves.toBe(BINARY);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('refuses to compile an injected sourcePath outside the package', async () => {
    const err = await ensureSwiftHelper({ sourcePath: '/tmp/evil.swift' }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/Refusing to compile/);
    expect(execFile).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });
});

describe('invokeSwiftHelper — JSON IPC', () => {
  beforeEach(() => mockCacheHit());

  it('writes the action as JSON on stdin and parses stdout JSON', async () => {
    const child = mockSpawnResult(0, '{"ok":true,"x":10,"y":20}\n');
    const result = await invokeSwiftHelper({ action: 'mouse_move', x: 10, y: 20 });
    expect(result).toEqual({ ok: true, x: 10, y: 20 });
    expect(spawn).toHaveBeenCalledWith(BINARY, [], expect.anything());
    expect(child.stdin.write).toHaveBeenCalledWith('{"action":"mouse_move","x":10,"y":20}', 'utf8');
    expect(child.stdin.end).toHaveBeenCalled();
  });

  it('throws INPUT_FAILED on unparseable stdout', async () => {
    mockSpawnResult(0, 'not json');
    const err = await invokeSwiftHelper({ action: 'key' }).catch((e: unknown) => e);
    expect((err as DesktopBackendError).code).toBe('INPUT_FAILED');
    expect((err as Error).message).toContain('unparseable output');
  });

  it.each([
    ['ACCESSIBILITY_DENIED'],
    ['DISPLAY_NOT_FOUND'],
    ['INPUT_FAILED'],
  ] as const)('maps a structured %s stderr error to the matching code', async (code) => {
    mockSpawnResult(1, '', JSON.stringify({ error: code, message: `boom ${code}` }));
    const err = await invokeSwiftHelper({ action: 'mouse_click' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopBackendError);
    expect((err as DesktopBackendError).code).toBe(code);
    expect((err as Error).message).toBe(`boom ${code}`);
  });

  it('falls back to raw stderr text when stderr is not JSON', async () => {
    mockSpawnResult(2, '', 'segfault');
    const err = await invokeSwiftHelper({ action: 'type' }).catch((e: unknown) => e);
    expect((err as DesktopBackendError).code).toBe('INPUT_FAILED');
    expect((err as Error).message).toBe('segfault');
  });

  it('maps a spawn error to INPUT_FAILED', async () => {
    const child = makeChild();
    vi.mocked(spawn).mockImplementation((() => {
      queueMicrotask(() => child.emit('error', new Error('EACCES')));
      return child;
    }) as unknown as typeof spawn);
    const err = await invokeSwiftHelper({ action: 'scroll' }).catch((e: unknown) => e);
    expect((err as DesktopBackendError).code).toBe('INPUT_FAILED');
    expect((err as Error).message).toContain('EACCES');
  });
});

describe('invokeSwiftHelper — timeout and abort', () => {
  beforeEach(() => mockCacheHit());

  it('kills the helper (SIGTERM) and fails after the 10s timeout', async () => {
    vi.useFakeTimers();
    const child = makeChild();
    vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    const pending = invokeSwiftHelper({ action: 'mouse_drag' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await pending;
    expect(child.kill).toHaveBeenCalledWith();
    expect((err as DesktopBackendError).code).toBe('INPUT_FAILED');
    expect((err as Error).message).toContain('timed out after 10s');
  });

  it('returns aborted without spawning when the signal is already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort('user cancelled');
    const result = await invokeSwiftHelper({ action: 'key' }, ctrl.signal);
    expect(result).toEqual({ aborted: true, reason: 'user cancelled' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('returns aborted without spawning when the signal fires during first-use compile', async () => {
    vi.mocked(stat).mockRejectedValue(new Error('ENOENT'));
    vi.mocked(readFile).mockResolvedValue(SOURCE_BYTES as never);
    let finishCompile: () => void = () => {};
    vi.mocked(execFile).mockImplementation(((_c: string, _a: string[], _o: unknown, cb: ExecCb) => {
      finishCompile = () => cb(null, '', '');
    }) as unknown as typeof execFile);
    const ctrl = new AbortController();
    const pending = invokeSwiftHelper({ action: 'mouse_click' }, ctrl.signal);
    await waitFor(() => expect(execFile).toHaveBeenCalled());
    ctrl.abort('cancelled during compile');
    finishCompile();
    await expect(pending).resolves.toEqual({ aborted: true, reason: 'cancelled during compile' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('kills the helper and returns aborted when the signal fires mid-run', async () => {
    const ctrl = new AbortController();
    const child = makeChild();
    child.kill.mockImplementation(() => {
      queueMicrotask(() => child.emit('close', null));
      return true;
    });
    vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    const pending = invokeSwiftHelper({ action: 'mouse_drag' }, ctrl.signal);
    await waitFor(() => expect(spawn).toHaveBeenCalled());
    ctrl.abort('stop');
    await expect(pending).resolves.toEqual({ aborted: true, reason: 'stop' });
    expect(child.kill).toHaveBeenCalled();
  });
});

// The Swift helper cannot run in CI (it posts real CGEvents), so pin the two
// Swift-only invariants at the source level.
describe('afk-desktop-input.swift source invariants', () => {
  const swiftSource = async (): Promise<string> => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    return fs.readFile(SOURCE, 'utf8');
  };

  it('gives each click pair its own increasing click state (double-click = [1, 2])', async () => {
    const src = await swiftSource();
    expect(src).toContain('for clickState in 1...max(clickCount, 1) {');
    expect(src).toContain('.mouseEventClickState, value: Int64(clickState)');
    expect(src).not.toContain('.mouseEventClickState, value: Int64(clickCount)');
  });

  it('rejects points outside the selected display before returning global coords', async () => {
    const src = await swiftSource();
    const fn = src.slice(src.indexOf('func toGlobalCoords'), src.indexOf('func checkAccessibility'));
    expect(fn).toMatch(/guard x >= 0 && y >= 0 && disp\.bounds\.contains\(pt\) else \{\s*fail\(/);
    expect(fn.indexOf('disp.bounds.contains(pt)')).toBeLessThan(fn.indexOf('return pt'));
  });

  it('defaults deltaY to 3 only when deltaX is also omitted', async () => {
    expect(await swiftSource()).toContain('params["deltaY"] as? Int ?? (params["deltaX"] == nil ? 3 : 0)');
  });
});
