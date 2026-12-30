/**
 * Tests for wait-for-conditions.ts evaluators.
 *
 * Each evaluator is tested in isolation. Fetch is mocked via vi.stubGlobal;
 * fs is mocked via vi.mock; process.kill is restored after each test.
 *
 * @module agent/tools/handlers/wait-for-conditions.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock guardedFetch so tests don't hit DNS or real HTTP.
// ---------------------------------------------------------------------------
vi.mock('../../../http-client/egress-guard.js', () => ({
  guardedFetch: vi.fn(),
  checkEgressTarget: vi.fn().mockResolvedValue({ allowed: true }),
  assertEgressAllowed: vi.fn().mockResolvedValue(undefined),
  EgressBlockedError: class EgressBlockedError extends Error {
    constructor(msg: string) { super(msg); this.name = 'EgressBlockedError'; }
  },
}));

// ---------------------------------------------------------------------------
// Mock shared analysis risk only; retain real mutation facets for gate tests.
// ---------------------------------------------------------------------------
const analysisState = vi.hoisted(() => ({ risk: 'safe' }));
vi.mock('../../command-classifier.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../command-classifier.js')>();
  return {
    ...actual,
    analyzeCommand: vi.fn((command: string) => ({
      ...actual.analyzeCommand(command),
      risk: { level: analysisState.risk, category: 'unknown' },
    })),
  };
});

// ---------------------------------------------------------------------------
// Mock fs/promises
// ---------------------------------------------------------------------------
vi.mock('node:fs/promises', () => ({
  stat: vi.fn(),
  readFile: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock child_process.spawn (replaces execSync after async evaluateCommand fix)
// ---------------------------------------------------------------------------
const spawnState = vi.hoisted(() => ({
  stdout: Buffer.from(''),
  exitCode: 0 as number | null,
}));

vi.mock('node:child_process', async () => {
  const { fakeSpawnChild } = await import('./__test-utils__/fake-spawn-child.js');
  return { spawn: vi.fn(() => fakeSpawnChild(spawnState)) };
});

// ---------------------------------------------------------------------------
// Mock _cwd-utils so evaluateFile containment tests are deterministic.
// Default: resolveAndContain is a pass-through (returns the path unchanged).
// ---------------------------------------------------------------------------
vi.mock('./_cwd-utils.js', () => ({
  resolveAndContain: vi.fn((p: string) => p),
}));

import { evaluateUrl, evaluateFile, evaluateProcess, evaluateCommand } from './wait-for-conditions.js';
import { guardedFetch, EgressBlockedError } from '../../../http-client/egress-guard.js';
import { analyzeCommand } from '../../command-classifier.js';
import * as fsPromises from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { fakeSpawnFailure } from './__test-utils__/fake-spawn-child.js';
import { resolveAndContain } from './_cwd-utils.js';
import { SpawnedPidRegistry } from './pid-registry.js';

const mockGuardedFetch = vi.mocked(guardedFetch);
const mockAnalyzeCommand = vi.mocked(analyzeCommand);
const mockStat = vi.mocked(fsPromises.stat);
const mockReadFile = vi.mocked(fsPromises.readFile);
const mockSpawn = vi.mocked(spawn);
const mockResolveAndContain = vi.mocked(resolveAndContain);

// A never-aborting signal for tests that don't test cancellation.
const neverSignal = new AbortController().signal;

// ---------------------------------------------------------------------------
// evaluateUrl
// ---------------------------------------------------------------------------

describe('evaluateUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    analysisState.risk = 'safe';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns met:true on HTTP 200 using guardedFetch', async () => {
    mockGuardedFetch.mockResolvedValue({
      status: 200,
      body: { cancel: vi.fn().mockResolvedValue(undefined) },
    } as unknown as Response);
    const result = await evaluateUrl({ type: 'url', url: 'https://example.com' }, neverSignal);
    expect(result.met).toBe(true);
    expect(result.detail).toContain('200');
    expect(mockGuardedFetch).toHaveBeenCalledWith(
      globalThis.fetch,
      'https://example.com',
      expect.objectContaining({ method: 'HEAD' }),
    );
  });

  it('returns met:false on HTTP 503', async () => {
    mockGuardedFetch.mockResolvedValue({
      status: 503,
      body: { cancel: vi.fn().mockResolvedValue(undefined) },
    } as unknown as Response);
    const result = await evaluateUrl({ type: 'url', url: 'https://example.com' }, neverSignal);
    expect(result.met).toBe(false);
    expect(result.data?.status).toBe(503);
  });

  it('respects expected_status', async () => {
    mockGuardedFetch.mockResolvedValue({
      status: 201,
      body: { cancel: vi.fn().mockResolvedValue(undefined) },
    } as unknown as Response);
    const result = await evaluateUrl(
      { type: 'url', url: 'https://example.com', expected_status: 200 },
      neverSignal,
    );
    expect(result.met).toBe(false);
  });

  it('checks body_contains when present', async () => {
    mockGuardedFetch.mockResolvedValue({
      status: 200,
      text: vi.fn().mockResolvedValue('Hello world'),
      body: { cancel: vi.fn() },
    } as unknown as Response);
    const hit = await evaluateUrl(
      { type: 'url', url: 'https://example.com', method: 'GET', body_contains: 'world' },
      neverSignal,
    );
    expect(hit.met).toBe(true);

    mockGuardedFetch.mockResolvedValue({
      status: 200,
      text: vi.fn().mockResolvedValue('Hello world'),
      body: { cancel: vi.fn() },
    } as unknown as Response);
    const miss = await evaluateUrl(
      { type: 'url', url: 'https://example.com', method: 'GET', body_contains: 'goodbye' },
      neverSignal,
    );
    expect(miss.met).toBe(false);
  });

  it('returns met:false and blocked detail when SSRF guard blocks via guardedFetch', async () => {
    // guardedFetch throws EgressBlockedError when a private target is detected
    // on any hop (including redirect chains). The evaluator converts this to a
    // structured "SSRF blocked:" detail so callers can pattern-match on it.
    mockGuardedFetch.mockRejectedValue(
      new EgressBlockedError('refusing to fetch — internal/private address 127.0.0.1'),
    );
    const result = await evaluateUrl({ type: 'url', url: 'http://127.0.0.1' }, neverSignal);
    expect(result.met).toBe(false);
    expect(result.detail).toContain('SSRF blocked');
    expect(result.data?.blocked).toBe(true);
  });

  it('returns met:false on network error', async () => {
    mockGuardedFetch.mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await evaluateUrl({ type: 'url', url: 'https://example.com' }, neverSignal);
    expect(result.met).toBe(false);
    expect(result.detail).toContain('fetch error');
  });

  it('passes signal through to guardedFetch', async () => {
    mockGuardedFetch.mockResolvedValue({
      status: 200,
      body: { cancel: vi.fn().mockResolvedValue(undefined) },
    } as unknown as Response);
    const ac = new AbortController();
    await evaluateUrl({ type: 'url', url: 'https://example.com' }, ac.signal);
    expect(mockGuardedFetch).toHaveBeenCalledWith(
      globalThis.fetch,
      'https://example.com',
      expect.objectContaining({ signal: ac.signal }),
    );
  });
});

// ---------------------------------------------------------------------------
// evaluateFile
// ---------------------------------------------------------------------------

describe('evaluateFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: pass-through (path allowed)
    mockResolveAndContain.mockImplementation((p: string) => p);
  });

  afterEach(() => vi.restoreAllMocks());

  it('returns met:true when file exists', async () => {
    mockStat.mockResolvedValue({ mtimeMs: Date.now(), size: 42 } as ReturnType<typeof fsPromises.stat> extends Promise<infer T> ? T : never);
    const result = await evaluateFile({ type: 'file', path: '/tmp/myfile.txt' });
    expect(result.met).toBe(true);
    expect(result.detail).toContain('42 bytes');
  });

  it('returns met:false when file is missing', async () => {
    mockStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const result = await evaluateFile({ type: 'file', path: '/tmp/missing.txt' });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('not found');
  });

  it('checks content_contains when provided', async () => {
    mockStat.mockResolvedValue({ mtimeMs: Date.now(), size: 20 } as ReturnType<typeof fsPromises.stat> extends Promise<infer T> ? T : never);
    mockReadFile.mockResolvedValue('hello world' as unknown as Buffer);
    const hit = await evaluateFile({
      type: 'file',
      path: '/tmp/myfile.txt',
      content_contains: 'world',
    });
    expect(hit.met).toBe(true);

    mockReadFile.mockResolvedValue('hello world' as unknown as Buffer);
    const miss = await evaluateFile({
      type: 'file',
      path: '/tmp/myfile.txt',
      content_contains: 'goodbye',
    });
    expect(miss.met).toBe(false);
    expect(miss.detail).toContain('does not contain');
  });

  // H-2: denylist and containment enforcement
  it('H-2: returns met:false when resolveAndContain rejects the path (denylist hit)', async () => {
    mockResolveAndContain.mockImplementation(() => {
      throw new Error('is a protected credential/secret path (read-denylist entry: ~/.ssh)');
    });
    const result = await evaluateFile({ type: 'file', path: '/home/user/.ssh/id_rsa' });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('path rejected');
    expect(result.data?.blocked).toBe(true);
    // fs.stat must NOT have been called after a denylist hit
    expect(mockStat).not.toHaveBeenCalled();
  });

  it('H-2: returns met:false when path is outside workspace root (containment failure)', async () => {
    mockResolveAndContain.mockImplementation(() => {
      throw new Error('is outside the allowed read roots');
    });
    const result = await evaluateFile({
      type: 'file',
      path: '/etc/passwd',
      workspaceRoot: '/home/user/project',
    });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('path rejected');
    expect(result.data?.blocked).toBe(true);
    expect(mockStat).not.toHaveBeenCalled();
  });

  it('H-2: calls resolveAndContain with workspaceRoot as context resolveBase', async () => {
    mockStat.mockResolvedValue({ mtimeMs: Date.now(), size: 5 } as ReturnType<typeof fsPromises.stat> extends Promise<infer T> ? T : never);
    await evaluateFile({
      type: 'file',
      path: '/home/user/project/dist/out.js',
      workspaceRoot: '/home/user/project',
    });
    expect(mockResolveAndContain).toHaveBeenCalledWith(
      '/home/user/project/dist/out.js',
      expect.objectContaining({ resolveBase: '/home/user/project' }),
      'read',
    );
  });

  // M-2: AbortSignal is passed to fs.readFile
  it('M-2: passes the signal to fs.readFile when content_contains is set', async () => {
    mockStat.mockResolvedValue({ mtimeMs: Date.now(), size: 10 } as ReturnType<typeof fsPromises.stat> extends Promise<infer T> ? T : never);
    mockReadFile.mockResolvedValue('needle' as unknown as Buffer);
    const ac = new AbortController();
    await evaluateFile(
      { type: 'file', path: '/tmp/f.txt', content_contains: 'needle' },
      ac.signal,
    );
    expect(mockReadFile).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: ac.signal }),
    );
  });
});

// ---------------------------------------------------------------------------
// evaluateProcess
// ---------------------------------------------------------------------------

describe('evaluateProcess', () => {
  it('returns met:false when PID is still alive', () => {
    const spy = vi.spyOn(process, 'kill').mockReturnValue(true as unknown as boolean);
    const result = evaluateProcess({ type: 'process', pid: 12345 });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('alive');
    spy.mockRestore();
  });

  it('returns met:true when PID has exited (ESRCH)', () => {
    const err = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => { throw err; });
    const result = evaluateProcess({ type: 'process', pid: 99999 });
    expect(result.met).toBe(true);
    expect(result.detail).toContain('exited');
    spy.mockRestore();
  });

  it('returns met:false on EPERM (process exists but no permission)', () => {
    const err = Object.assign(new Error('EPERM'), { code: 'EPERM' });
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => { throw err; });
    // Use PID > 1 to avoid the M-1 guard
    const result = evaluateProcess({ type: 'process', pid: 2 });
    expect(result.met).toBe(false);
    spy.mockRestore();
  });

  // M-1: Reject special PIDs 0 and 1
  it('M-1: rejects PID 0 without calling process.kill', () => {
    const spy = vi.spyOn(process, 'kill');
    const result = evaluateProcess({ type: 'process', pid: 0 });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('not a valid target');
    expect(result.data?.blocked).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('M-1: rejects PID 1 without calling process.kill', () => {
    const spy = vi.spyOn(process, 'kill');
    const result = evaluateProcess({ type: 'process', pid: 1 });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('not a valid target');
    expect(result.data?.blocked).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  // #1430: PID registry gate tests
  it('#1430: rejects PID not in registry (blocked: true, no process.kill)', () => {
    const registry = new SpawnedPidRegistry();
    // Register a DIFFERENT pid — 12345 is NOT registered
    registry.register(99999);
    const spy = vi.spyOn(process, 'kill');
    const result = evaluateProcess({ type: 'process', pid: 12345 }, registry);
    expect(result.met).toBe(false);
    expect(result.detail).toContain('not a session-owned process');
    expect(result.data?.blocked).toBe(true);
    // Must NOT call process.kill — no probing of unregistered PIDs
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('#1430: allows registered PID — probes liveness (alive case)', () => {
    const registry = new SpawnedPidRegistry();
    registry.register(12345);
    // kill(pid, 0) returns without throwing → process alive
    const spy = vi.spyOn(process, 'kill').mockReturnValue(true as unknown as boolean);
    const result = evaluateProcess({ type: 'process', pid: 12345 }, registry);
    expect(result.met).toBe(false);
    expect(result.detail).toContain('still alive');
    expect(result.data?.blocked).toBeUndefined();
    expect(spy).toHaveBeenCalledWith(12345, 0);
    spy.mockRestore();
  });

  it('#1430: allows registered PID — probes liveness (exited / ESRCH case)', () => {
    const registry = new SpawnedPidRegistry();
    registry.register(77777);
    const err = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => { throw err; });
    const result = evaluateProcess({ type: 'process', pid: 77777 }, registry);
    expect(result.met).toBe(true);
    expect(result.detail).toContain('exited');
    spy.mockRestore();
  });

  it('#1430: back-compat — no registry supplied, PID > 1 is probed normally', () => {
    // When no registry is provided (legacy callers), the pre-registry behaviour
    // is preserved: any PID > 1 is probed via process.kill.
    const spy = vi.spyOn(process, 'kill').mockReturnValue(true as unknown as boolean);
    const result = evaluateProcess({ type: 'process', pid: 5000 }); // no registry
    expect(result.met).toBe(false);
    expect(result.detail).toContain('still alive');
    expect(result.data?.blocked).toBeUndefined();
    expect(spy).toHaveBeenCalledWith(5000, 0);
    spy.mockRestore();
  });

  it('#1430: empty registry rejects any PID > 1', () => {
    const registry = new SpawnedPidRegistry(); // no PIDs registered
    const spy = vi.spyOn(process, 'kill');
    const result = evaluateProcess({ type: 'process', pid: 12345 }, registry);
    expect(result.met).toBe(false);
    expect(result.data?.blocked).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// evaluateCommand
// ---------------------------------------------------------------------------

describe('evaluateCommand', () => {
  beforeEach(() => {
    analysisState.risk = 'safe';
    spawnState.stdout = Buffer.from('');
    spawnState.exitCode = 0;
  });

  afterEach(() => {
    // Vitest 4: restoreAllMocks() only restores vi.spyOn spies; it no longer
    // resets vi.fn() mocks as v2 did. resetAllMocks() keeps the v2 isolation.
    vi.resetAllMocks();
    vi.restoreAllMocks();
  });

  it('returns met:true when command exits 0', async () => {
    spawnState.stdout = Buffer.from('');
    spawnState.exitCode = 0;
    const result = await evaluateCommand({ type: 'command', command: 'true' });
    expect(result.met).toBe(true);
    expect(result.detail).toContain('exited 0');
  });

  it('returns met:false when command exits non-zero', async () => {
    spawnState.exitCode = 1;
    const result = await evaluateCommand({ type: 'command', command: 'false' });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('exited 1');
  });

  it('blocks high-risk commands before spawn is called', async () => {
    // Simulate the classifier flagging a dangerous command (rm -rf, sudo, etc.)
    analysisState.risk = 'high';
    const result = await evaluateCommand({ type: 'command', command: 'rm -rf /' });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('blocked by risk classifier');
    expect(result.data?.blocked).toBe(true);
    // spawn must NOT have been called
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('analyzeCommand is called once per evaluateCommand invocation', async () => {
    // Note: the mock shim calls real analyzeCommand internally, so this assertion
    // verifies that evaluateCommand invokes analyzeCommand once per invocation
    // with the command string — not that the facets themselves are memoised
    // across multiple evaluateCommand calls.
    spawnState.stdout = Buffer.from('');
    await evaluateCommand({ type: 'command', command: 'echo hello', cwd: '/tmp' });
    expect(mockAnalyzeCommand).toHaveBeenCalledWith('echo hello');
    expect(mockAnalyzeCommand).toHaveBeenCalledTimes(1);
  });

  // #2913: Confirm gh run list is allowed through to spawn (not blocked).
  // The real BASH_SAFE allowlist is exercised by risk-classifier.test.ts; this
  // test pins that evaluateCommand passes 'gh run list' to the classifier and
  // executes it when the classifier returns 'safe'.
  it('#2913: gh run list — passes through to spawn when classifier returns safe', async () => {
    // Shared analysis risk defaults to 'safe' in beforeEach.
    spawnState.stdout = Buffer.from('[{"status":"completed"}]');
    spawnState.exitCode = 0;
    const result = await evaluateCommand({ type: 'command', command: 'gh run list --limit 1 --json status' });
    expect(result.met).toBe(true);
    expect(mockAnalyzeCommand).toHaveBeenCalledWith('gh run list --limit 1 --json status');
    expect(mockAnalyzeCommand).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalled();
  });

  // H-1: Medium-risk commands must now be blocked (only 'safe' is allowed)
  it('H-1: blocks medium-risk commands before spawn is called', async () => {
    analysisState.risk = 'medium';
    const result = await evaluateCommand({ type: 'command', command: 'mv source destination' });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('blocked by risk classifier (medium risk)');
    expect(result.data?.blocked).toBe(true);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('H-1: blocks unknown-risk commands (defaults to medium) before spawn is called', async () => {
    analysisState.risk = 'unknown';
    const result = await evaluateCommand({ type: 'command', command: 'some-unknown-cmd' });
    expect(result.met).toBe(false);
    expect(result.detail).toContain('blocked by risk classifier');
    expect(result.data?.blocked).toBe(true);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  // L-2 (spawn variant): aborted signal reports 'command aborted'
  it('L-2: reports "command aborted" when AbortSignal fires', async () => {
    const ac = new AbortController();
    ac.abort();
    const result = await evaluateCommand({ type: 'command', command: 'sleep 60' }, ac.signal);
    expect(result.met).toBe(false);
    expect(result.detail).toContain('command aborted');
    expect(result.data?.['timedOut']).toBe(true);
  });

  it('kills the running child when the AbortSignal fires mid-command', async () => {
    const ac = new AbortController();
    const pending = evaluateCommand({ type: 'command', command: 'true' }, ac.signal);
    ac.abort();
    await expect(pending).resolves.toMatchObject({ met: false, detail: 'command aborted', data: { timedOut: true } });
    expect(mockSpawn.mock.results[0]?.value.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('reports a miss and drops the abort listener when spawn fails without a stdout pipe', async () => {
    mockSpawn.mockImplementationOnce(() => fakeSpawnFailure());
    const { signal } = new AbortController();
    const result = await evaluateCommand({ type: 'command', command: 'true' }, signal);
    expect(result).toMatchObject({ met: false, detail: 'command exited -1', data: { exitCode: -1 } });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('kills the child and closes its pipe when stdout exceeds the cap', async () => {
    spawnState.stdout = Buffer.alloc(1024 * 1024 + 1);
    const { signal } = new AbortController();
    const result = await evaluateCommand({ type: 'command', command: 'cat big.bin' }, signal);
    expect(result).toMatchObject({ met: false, detail: 'command exited -1', data: { exitCode: -1 } });
    const child = mockSpawn.mock.results[0]?.value;
    expect(child?.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child?.stdout?.destroy).toHaveBeenCalled();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  // #4828: stdout_contains output condition
  describe('stdout_contains', () => {
    it('returns met:true when command exits 0 and stdout contains the substring', async () => {
      spawnState.stdout = Buffer.from('completed\n');
      spawnState.exitCode = 0;
      const result = await evaluateCommand({
        type: 'command',
        command: 'gh run list --limit 1 --json status',
        stdout_contains: 'completed',
      });
      expect(result.met).toBe(true);
      expect(result.detail).toContain('exited 0');
    });

    it('returns met:false when command exits 0 but stdout does not contain the substring', async () => {
      spawnState.stdout = Buffer.from('in_progress\n');
      spawnState.exitCode = 0;
      const result = await evaluateCommand({
        type: 'command',
        command: 'gh run list --limit 1 --json status',
        stdout_contains: 'completed',
      });
      expect(result.met).toBe(false);
      expect(result.detail).toContain('does not contain');
      expect(result.detail).toContain('"completed"');
      expect(result.data?.exitCode).toBe(0);
    });

    it('returns met:false when command exits non-zero (stdout_contains not evaluated)', async () => {
      spawnState.exitCode = 1;
      const result = await evaluateCommand({
        type: 'command',
        command: 'false',
        stdout_contains: 'anything',
      });
      expect(result.met).toBe(false);
      expect(result.detail).toContain('exited 1');
    });

    it('returns met:true when stdout_contains is an empty string (always matches)', async () => {
      spawnState.stdout = Buffer.from('some output');
      spawnState.exitCode = 0;
      const result = await evaluateCommand({
        type: 'command',
        command: 'true',
        stdout_contains: '',
      });
      expect(result.met).toBe(true);
    });
  });

  // #4828: stdout_equals output condition
  describe('stdout_equals', () => {
    it('returns met:true when command exits 0 and trimmed stdout equals the expected string', async () => {
      spawnState.stdout = Buffer.from('1.2.3\n');
      spawnState.exitCode = 0;
      const result = await evaluateCommand({
        type: 'command',
        command: 'npm view my-pkg@1.2.3 version',
        stdout_equals: '1.2.3',
      });
      expect(result.met).toBe(true);
      expect(result.detail).toContain('exited 0');
    });

    it('returns met:false when trimmed stdout does not equal the expected string', async () => {
      spawnState.stdout = Buffer.from('1.2.2\n');
      spawnState.exitCode = 0;
      const result = await evaluateCommand({
        type: 'command',
        command: 'npm view my-pkg@1.2.3 version',
        stdout_equals: '1.2.3',
      });
      expect(result.met).toBe(false);
      expect(result.detail).toContain('does not equal');
      expect(result.detail).toContain('"1.2.3"');
      expect(result.data?.exitCode).toBe(0);
    });

    it('trims whitespace before comparison', async () => {
      spawnState.stdout = Buffer.from('  hello world  \n');
      spawnState.exitCode = 0;
      const result = await evaluateCommand({
        type: 'command',
        command: 'true',
        stdout_equals: 'hello world',
      });
      expect(result.met).toBe(true);
    });

    it('returns met:false when command exits non-zero (stdout_equals not evaluated)', async () => {
      spawnState.exitCode = 1;
      const result = await evaluateCommand({
        type: 'command',
        command: 'false',
        stdout_equals: '1.2.3',
      });
      expect(result.met).toBe(false);
      expect(result.detail).toContain('exited 1');
    });

    it('checks stdout_contains before stdout_equals when both are set', async () => {
      // stdout_contains is checked first; if it fails, stdout_equals is not reached
      spawnState.stdout = Buffer.from('something else\n');
      spawnState.exitCode = 0;
      const result = await evaluateCommand({
        type: 'command',
        command: 'true',
        stdout_contains: 'expected',
        stdout_equals: 'something else',
      });
      expect(result.met).toBe(false);
      expect(result.detail).toContain('does not contain');
    });
  });
});
