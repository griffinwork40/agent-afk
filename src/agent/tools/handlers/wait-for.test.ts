/**
 * Integration tests for the wait_for handler.
 *
 * Tests input validation, SSRF rejection, and end-to-end handler wiring.
 * The poll loop is mocked to resolve immediately.
 *
 * @module agent/tools/handlers/wait-for.test
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Mock the egress guard
// ---------------------------------------------------------------------------
vi.mock('../../../http-client/egress-guard.js', () => ({
  checkEgressTarget: vi.fn().mockResolvedValue({ allowed: true }),
  assertEgressAllowed: vi.fn().mockResolvedValue(undefined),
}));

// ---------------------------------------------------------------------------
// Mock the condition evaluators so they resolve immediately
// ---------------------------------------------------------------------------
vi.mock('./wait-for-conditions.js', () => ({
  evaluateUrl: vi.fn().mockResolvedValue({ met: true, detail: 'HTTP 200' }),
  evaluateFile: vi.fn().mockResolvedValue({ met: true, detail: 'file exists (10 bytes)' }),
  evaluateProcess: vi.fn().mockReturnValue({ met: true, detail: 'pid 12345 has exited' }),
  evaluateCommand: vi.fn().mockResolvedValue({ met: true, detail: 'command exited 0' }),
}));

// ---------------------------------------------------------------------------
// Mock sleepWithAbort (poll loop sleep)
// ---------------------------------------------------------------------------
vi.mock('../../providers/shared/sleep-with-abort.js', () => ({
  sleepWithAbort: vi.fn().mockResolvedValue(undefined),
}));

import { waitForHandler } from './wait-for.js';
import { checkEgressTarget } from '../../../http-client/egress-guard.js';

const mockCheckEgress = vi.mocked(checkEgressTarget);

const neverSignal = new AbortController().signal;

describe('waitForHandler — input validation', () => {
  it('returns error when input is not an object', async () => {
    const result = await waitForHandler('bad', neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/object/);
  });

  it('returns error when type is missing', async () => {
    const result = await waitForHandler({}, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/type/);
  });

  it('returns error for unknown type', async () => {
    const result = await waitForHandler({ type: 'magic' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Unknown type/);
  });

  it('returns error when url type missing url field', async () => {
    const result = await waitForHandler({ type: 'url' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/"url"/);
  });

  it('returns error when file type missing path field', async () => {
    const result = await waitForHandler({ type: 'file' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/"path"/);
  });

  it('returns error when process type missing pid field', async () => {
    const result = await waitForHandler({ type: 'process' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/"pid"/);
  });

  it('returns error when command type missing command field', async () => {
    const result = await waitForHandler({ type: 'command' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/"command"/);
  });

  it('returns error when method is invalid', async () => {
    const result = await waitForHandler({ type: 'url', url: 'https://x.com', method: 'POST' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/method/);
  });

  it('returns error when backoff is invalid', async () => {
    const result = await waitForHandler({ type: 'command', command: 'true', backoff: 'cubic' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/backoff/);
  });

  it('returns error when process pid is not a positive integer', async () => {
    const result = await waitForHandler({ type: 'process', pid: -1 }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/pid/);
  });

  // #1443: parseInput and evaluateProcess must share the same PID=1 threshold.
  // PID 1 (init/launchd) is a reserved system process and must be rejected at
  // the input-validation layer, not allowed through to evaluateProcess.
  it('returns error when process pid is 1 (reserved system PID)', async () => {
    const result = await waitForHandler({ type: 'process', pid: 1 }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/pid/);
  });

  it('returns error when timeout_ms is not a number', async () => {
    const result = await waitForHandler({ type: 'command', command: 'true', timeout_ms: 'long' }, neverSignal);
    expect(result.isError).toBe(true);
  });
});

describe('waitForHandler — SSRF guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckEgress.mockResolvedValue({ allowed: true });
  });

  it('blocks private IP and returns error', async () => {
    mockCheckEgress.mockResolvedValue({ allowed: false, reason: 'loopback/private address' });
    const result = await waitForHandler({ type: 'url', url: 'http://127.0.0.1/health' }, neverSignal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/SSRF/);
  });

  it('passes public URLs through', async () => {
    mockCheckEgress.mockResolvedValue({ allowed: true });
    const result = await waitForHandler({ type: 'url', url: 'https://example.com/health' }, neverSignal);
    expect(result.isError).toBeFalsy();
    expect(result.content).toMatch(/succeeded/);
  });
});

describe('waitForHandler — success outcomes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckEgress.mockResolvedValue({ allowed: true });
  });

  it('url type succeeds and includes elapsed + attempts', async () => {
    const result = await waitForHandler({ type: 'url', url: 'https://example.com' }, neverSignal);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('succeeded');
    expect(result.content).toMatch(/\d+ms/);
    expect(result.content).toMatch(/\d+ attempt/);
  });

  it('file type succeeds', async () => {
    const result = await waitForHandler({ type: 'file', path: '/tmp/test.txt' }, neverSignal);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('succeeded');
  });

  it('process type succeeds', async () => {
    const result = await waitForHandler({ type: 'process', pid: 12345 }, neverSignal);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('succeeded');
  });

  it('command type succeeds', async () => {
    const result = await waitForHandler({ type: 'command', command: 'true' }, neverSignal);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('succeeded');
  });
});

describe('waitForHandler — timeout outcome', () => {
  it('timed_out is NOT an error', async () => {
    // Override evaluateFile to always return not met.
    const { evaluateFile } = await import('./wait-for-conditions.js');
    vi.mocked(evaluateFile).mockResolvedValue({ met: false, detail: 'file not found: /tmp/x' });
    const result = await waitForHandler(
      { type: 'file', path: '/tmp/x', timeout_ms: 0 },
      neverSignal,
    );
    // timeout_ms:0 means deadline is already passed on first miss
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('timed_out');
  });

  it('timed_out tells the model the condition was not met and how to keep waiting', async () => {
    const { evaluateFile } = await import('./wait-for-conditions.js');
    vi.mocked(evaluateFile).mockResolvedValue({ met: false, detail: 'file not found: /tmp/x' });
    const result = await waitForHandler({ type: 'file', path: '/tmp/x', timeout_ms: 0 }, neverSignal);
    expect(result.content).toContain('Condition not met within the timeout');
    expect(result.content).toContain('Call wait_for again if it is still needed');
    expect(result.content).not.toContain('clamped');
  });
});

describe('waitForHandler — limit notices', () => {
  it('reports a timeout_ms above the max as clamped, without failing the call', async () => {
    const { evaluateFile } = await import('./wait-for-conditions.js');
    vi.mocked(evaluateFile).mockResolvedValue({ met: true, detail: 'file exists' });
    const result = await waitForHandler(
      { type: 'file', path: '/tmp/x', timeout_ms: 1_800_000 },
      neverSignal,
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('succeeded');
    expect(result.content).toContain(
      'timeout_ms clamped: requested 1800000ms exceeds the maximum 600000ms; using 600000ms.',
    );
  });

  it('reports a poll_interval_ms below the min as raised', async () => {
    const { evaluateFile } = await import('./wait-for-conditions.js');
    vi.mocked(evaluateFile).mockResolvedValue({ met: true, detail: 'file exists' });
    const result = await waitForHandler(
      { type: 'file', path: '/tmp/x', poll_interval_ms: 10 },
      neverSignal,
    );
    expect(result.content).toContain(
      'poll_interval_ms raised: requested 10ms is below the minimum 1000ms; using 1000ms.',
    );
  });

  it('adds no notice when values are within limits', async () => {
    const { evaluateFile } = await import('./wait-for-conditions.js');
    vi.mocked(evaluateFile).mockResolvedValue({ met: true, detail: 'file exists' });
    const result = await waitForHandler(
      { type: 'file', path: '/tmp/x', timeout_ms: 600_000, poll_interval_ms: 1000 },
      neverSignal,
    );
    expect(result.content).not.toContain('Note:');
  });
});

describe('waitForHandler — cancelled outcome', () => {
  it('cancelled when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const result = await waitForHandler({ type: 'command', command: 'true' }, ac.signal);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('cancelled');
  });

  // The command signal combines the SESSION signal with its own limit. When the session controller is aborted while the command is
  // pending, the signal passed to evaluateCommand must already be aborted
  // synchronously, so the child is killed immediately.
  it('command signal is aborted synchronously when session signal fires', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);

    let capturedSignal: AbortSignal | undefined;
    // Hold the mock pending until we manually settle it, so we can inspect
    // the signal while the handler is mid-flight.
    let resolveMock!: (v: { met: boolean; detail: string }) => void;
    mockEvalCmd.mockImplementationOnce((_, sig) => {
      capturedSignal = sig;
      return new Promise<{ met: boolean; detail: string }>((res) => { resolveMock = res; });
    });

    const sessionAc = new AbortController();
    const handlerPromise = waitForHandler(
      { type: 'command', command: 'gh run list --limit 1 --json status' },
      sessionAc.signal,
    );

    // Yield to let the handler enter evaluateCommand and capture the signal.
    await new Promise<void>((r) => setTimeout(r, 0));

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    // Abort the session — the command signal must reflect that synchronously.
    sessionAc.abort();
    expect(capturedSignal!.aborted).toBe(true);

    // Let the mock settle so the handler can finish.
    resolveMock({ met: false, detail: 'command exited 1' });
    const result = await handlerPromise;

    // The poller sees the session abort and surfaces 'cancelled'.
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('cancelled');
  });
});

// ---------------------------------------------------------------------------
// P4: body_contains → GET default
// ---------------------------------------------------------------------------

describe('waitForHandler — body_contains defaults method to GET', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckEgress.mockResolvedValue({ allowed: true });
  });

  it('uses GET when body_contains is set and method is not explicit', async () => {
    const { evaluateUrl } = await import('./wait-for-conditions.js');
    const mockEvalUrl = vi.mocked(evaluateUrl);
    // Capture the condition passed to evaluateUrl
    let capturedCond: unknown;
    mockEvalUrl.mockImplementationOnce((cond, _sig) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'HTTP 200' });
    });

    await waitForHandler(
      { type: 'url', url: 'https://example.com', body_contains: 'ready' },
      neverSignal,
    );

    expect((capturedCond as { method?: string })?.method).toBe('GET');
  });

  it('respects explicit HEAD when body_contains is set', async () => {
    // This is an edge case — the user explicitly opted into HEAD even with
    // body_contains; the handler honours the explicit method.
    const result = await waitForHandler(
      { type: 'url', url: 'https://example.com', method: 'HEAD', body_contains: 'ready' },
      neverSignal,
    );
    // Validation passes (no error about method).
    // The mock evaluator resolves to met:true regardless.
    expect(result.isError).toBeFalsy();
  });

  it('uses HEAD by default when body_contains is not set', async () => {
    const { evaluateUrl } = await import('./wait-for-conditions.js');
    const mockEvalUrl = vi.mocked(evaluateUrl);
    let capturedCond: unknown;
    mockEvalUrl.mockImplementationOnce((cond, _sig) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'HTTP 200' });
    });

    await waitForHandler({ type: 'url', url: 'https://example.com' }, neverSignal);
    expect((capturedCond as { method?: string })?.method).toBe('HEAD');
  });
});

// ---------------------------------------------------------------------------
// #1430: PID registry wiring through the handler context
// ---------------------------------------------------------------------------

describe('waitForHandler — #1430 PID registry wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckEgress.mockResolvedValue({ allowed: true });
  });

  it('passes context.spawnedPidRegistry to evaluateProcess', async () => {
    const { evaluateProcess } = await import('./wait-for-conditions.js');
    const mockEvalProcess = vi.mocked(evaluateProcess);
    let capturedRegistry: unknown;
    mockEvalProcess.mockImplementationOnce((_cond, registry) => {
      capturedRegistry = registry;
      return { met: true, detail: 'pid 12345 has exited' };
    });

    const fakeRegistry = { has: () => true, register: () => undefined, clear: () => undefined, size: 1 };
    await waitForHandler(
      { type: 'process', pid: 12345 },
      neverSignal,
      { spawnedPidRegistry: fakeRegistry } as never,
    );

    expect(capturedRegistry).toBe(fakeRegistry);
  });

  it('passes undefined registry when context has none', async () => {
    const { evaluateProcess } = await import('./wait-for-conditions.js');
    const mockEvalProcess = vi.mocked(evaluateProcess);
    let registryArg: unknown = 'NOT_SET';
    mockEvalProcess.mockImplementationOnce((_cond, registry) => {
      registryArg = registry;
      return { met: true, detail: 'pid 12345 has exited' };
    });

    await waitForHandler({ type: 'process', pid: 12345 }, neverSignal); // no context
    expect(registryArg).toBeUndefined();
  });

  it('#2750: registry-blocked result (met:false, blocked:true) fails fast as isError', async () => {
    // #2750: A blocked:true result is a PERMANENT failure — the poll loop must
    // NOT retry until timeout. It should return status:'failed' immediately,
    // which the handler surfaces as isError:true, so the agent gets an
    // actionable error instead of a generic timed_out after the full timeout.
    const { evaluateProcess } = await import('./wait-for-conditions.js');
    vi.mocked(evaluateProcess).mockReturnValue({
      met: false,
      detail: 'pid 12345 is not a session-owned process (not in spawned PID registry)',
      data: { pid: 12345, blocked: true },
    });

    const result = await waitForHandler(
      { type: 'process', pid: 12345 } as never,
      neverSignal,
    );
    // blocked:true → failed verdict → isError:true (fast-fail, not timed_out)
    expect(result.isError).toBe(true);
    // The error message should surface the evaluator's detail string.
    expect(result.content).toContain('not a session-owned process');
  });
});

// ---------------------------------------------------------------------------
// #4226: command cwd field — resolution, containment, and wiring
// ---------------------------------------------------------------------------

describe('waitForHandler — #4226 command cwd field', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckEgress.mockResolvedValue({ allowed: true });
  });

  it('passes caller-supplied cwd to evaluateCommand', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);
    let capturedCond: unknown;
    mockEvalCmd.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'command exited 0' });
    });

    const resolveBase = path.resolve('/home/user/project');
    await waitForHandler(
      { type: 'command', command: 'test -f build/out.js', cwd: resolveBase },
      neverSignal,
      { resolveBase } as never,
    );

    expect((capturedCond as { cwd?: string })?.cwd).toBe(resolveBase);
  });

  it('resolves a relative cwd against context.resolveBase', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);
    let capturedCond: unknown;
    mockEvalCmd.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'command exited 0' });
    });

    const resolveBase = path.resolve('/home/user/project');
    await waitForHandler(
      { type: 'command', command: 'test -f out.js', cwd: 'packages/app' },
      neverSignal,
      { resolveBase } as never,
    );

    expect((capturedCond as { cwd?: string })?.cwd).toBe(
      path.resolve(resolveBase, 'packages/app'),
    );
  });

  it('falls back to context.resolveBase when cwd is not supplied', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);
    let capturedCond: unknown;
    mockEvalCmd.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'command exited 0' });
    });

    const resolveBase = path.resolve('/home/user/project');
    await waitForHandler(
      { type: 'command', command: 'true' },
      neverSignal,
      { resolveBase } as never,
    );

    expect((capturedCond as { cwd?: string })?.cwd).toBe(resolveBase);
  });

  it('returns error when cwd is outside allowed roots (containment)', async () => {
    // A confined session (resolveBase set, readRoots set to a restricted list)
    // must refuse a cwd outside those roots.
    const resolveBase = path.resolve('/home/user/project');
    const result = await waitForHandler(
      { type: 'command', command: 'true', cwd: '/etc' },
      neverSignal,
      { resolveBase, readRoots: [resolveBase] } as never,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/outside the allowed/);
  });

  it('returns error when cwd is an empty string', async () => {
    const result = await waitForHandler(
      { type: 'command', command: 'true', cwd: '' },
      neverSignal,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/cwd/);
  });
});

// ---------------------------------------------------------------------------
// P5: relative file path → resolved against context.resolveBase
// ---------------------------------------------------------------------------

describe('waitForHandler — relative path resolution for file type', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckEgress.mockResolvedValue({ allowed: true });
  });

  it('resolves a relative path against context.resolveBase', async () => {
    const { evaluateFile } = await import('./wait-for-conditions.js');
    const mockEvalFile = vi.mocked(evaluateFile);
    let capturedCond: unknown;
    mockEvalFile.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'file exists (0 bytes)' });
    });

    const resolveBase = path.resolve('/home/user/myproject');
    await waitForHandler(
      { type: 'file', path: 'dist/server.js' },
      neverSignal,
      { resolveBase } as never,
    );

    expect((capturedCond as { path: string })?.path).toBe(path.resolve(resolveBase, 'dist/server.js'));
  });

  it('resolves relative paths against context.resolveBase', async () => {
    const { evaluateFile } = await import('./wait-for-conditions.js');
    const mockEvalFile = vi.mocked(evaluateFile);
    let capturedCond: unknown;
    mockEvalFile.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'file exists (0 bytes)' });
    });

    const resolveBase = path.resolve('/home/user/myproject/packages/app');
    await waitForHandler(
      { type: 'file', path: 'dist/server.js' },
      neverSignal,
      { resolveBase } as never,
    );

    expect((capturedCond as { path: string })?.path).toBe(path.resolve(resolveBase, 'dist/server.js'));
  });

  it('passes absolute paths through unchanged', async () => {
    const { evaluateFile } = await import('./wait-for-conditions.js');
    const mockEvalFile = vi.mocked(evaluateFile);
    let capturedCond: unknown;
    mockEvalFile.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'file exists (0 bytes)' });
    });

    const absPath = path.resolve('/absolute/path/to/file.txt');
    await waitForHandler(
      { type: 'file', path: absPath },
      neverSignal,
      { resolveBase: path.resolve('/home/user/myproject') },
    );

    expect((capturedCond as { path: string })?.path).toBe(absPath);
  });
});

// ---------------------------------------------------------------------------
// #4828: stdout_contains / stdout_equals wiring through parseInput
// These tests exercise the full parseInput → evaluateCommand path, verifying
// that the new fields survive the input-parsing layer and arrive on the
// CommandCondition passed to evaluateCommand. The evaluateCommand unit tests
// in wait-for-conditions.test.ts confirm the evaluator honours the fields;
// these tests close the gap by confirming parseInput wires them through.
// ---------------------------------------------------------------------------

describe('waitForHandler — #4828 stdout_contains / stdout_equals wired through parseInput', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckEgress.mockResolvedValue({ allowed: true });
  });

  it('passes stdout_contains through parseInput to evaluateCommand', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);
    let capturedCond: unknown;
    mockEvalCmd.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'command exited 0' });
    });

    await waitForHandler(
      { type: 'command', command: 'gh run list --limit 1 --json status', stdout_contains: 'completed' },
      neverSignal,
    );

    expect((capturedCond as { stdout_contains?: string })?.stdout_contains).toBe('completed');
  });

  it('passes stdout_equals through parseInput to evaluateCommand', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);
    let capturedCond: unknown;
    mockEvalCmd.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'command exited 0' });
    });

    await waitForHandler(
      { type: 'command', command: 'npm view my-pkg@1.2.3 version', stdout_equals: '1.2.3' },
      neverSignal,
    );

    expect((capturedCond as { stdout_equals?: string })?.stdout_equals).toBe('1.2.3');
  });

  it('passes both stdout_contains and stdout_equals through parseInput', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);
    let capturedCond: unknown;
    mockEvalCmd.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'command exited 0' });
    });

    await waitForHandler(
      { type: 'command', command: 'true', stdout_contains: 'foo', stdout_equals: 'foo' },
      neverSignal,
    );

    const c = capturedCond as { stdout_contains?: string; stdout_equals?: string };
    expect(c.stdout_contains).toBe('foo');
    expect(c.stdout_equals).toBe('foo');
  });

  it('omits stdout_contains from condition when not supplied', async () => {
    const { evaluateCommand } = await import('./wait-for-conditions.js');
    const mockEvalCmd = vi.mocked(evaluateCommand);
    let capturedCond: unknown;
    mockEvalCmd.mockImplementationOnce((cond) => {
      capturedCond = cond;
      return Promise.resolve({ met: true, detail: 'command exited 0' });
    });

    await waitForHandler({ type: 'command', command: 'true' }, neverSignal);

    const c = capturedCond as { stdout_contains?: string; stdout_equals?: string };
    expect(c.stdout_contains).toBeUndefined();
    expect(c.stdout_equals).toBeUndefined();
  });

  it('returns error when stdout_contains is not a string', async () => {
    const result = await waitForHandler(
      { type: 'command', command: 'true', stdout_contains: 42 },
      neverSignal,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/stdout_contains/);
  });

  it('returns error when stdout_equals is not a string', async () => {
    const result = await waitForHandler(
      { type: 'command', command: 'true', stdout_equals: false },
      neverSignal,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/stdout_equals/);
  });
});
