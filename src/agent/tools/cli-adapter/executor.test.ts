/**
 * Tests for the shared, CLI-agnostic executor. Uses a fake driver so no
 * Gmail env var, real account or installed CLI is involved.
 *
 * @module agent/tools/cli-adapter/executor.test
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../utils/exec-file.js', () => ({
  execFileAsync: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
}));

import {
  executeCliTool,
  CLI_DEFAULT_TIMEOUT_MS,
  CLI_MAX_BUFFER_BYTES,
} from './executor.js';
import { execFileAsync } from '../../../utils/exec-file.js';
import { access } from 'node:fs/promises';
import type { CliDriver, CliToolManifestEntry } from './types.js';

const mockExecFile = vi.mocked(execFileAsync);
const mockAccess = vi.mocked(access);

const ENTRY: CliToolManifestEntry = {
  name: 'fake_list',
  description: 'List things',
  cmd: ['things', 'list'],
  risk: 'read',
  forcedFlags: ['--plain'],
  args: {
    query: { type: 'string', required: true, positional: true },
    limit: { type: 'number', required: false, flag: '--limit' },
    verbose: { type: 'boolean', required: false, flag: '--verbose' },
    scope: { type: 'string', required: false },
  },
};

function makeDriver(overrides: Partial<CliDriver> = {}): CliDriver {
  return {
    displayName: 'fakecli',
    isEnabled: () => true,
    resolveBinary: () => '/fake/bin/fakecli',
    binaryHint: 'Set FAKE_BIN.',
    enableHint: 'Enable fakecli.',
    driverArgs: ['scope'],
    prepare: (entry) => ({ ok: true, invocation: { cmd: entry.cmd, extraArgs: ['--driver-flag'] } }),
    parseOutput: (stdout) => `parsed:${stdout}`,
    ...overrides,
  };
}

const signal = (): AbortSignal => new AbortController().signal;

function execError(fields: Record<string, unknown>): Error {
  return Object.assign(new Error('exec failed'), fields);
}

describe('executeCliTool (shared executor)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccess.mockResolvedValue(undefined);
  });

  it('assembles argv as cmd, forced flags, driver args, manifest args', async () => {
    mockExecFile.mockResolvedValue({ stdout: 'ok', stderr: '' });

    const result = await executeCliTool(
      makeDriver(),
      ENTRY,
      { query: 'q', limit: 5, verbose: true, scope: 'driver-owned' },
      signal(),
    );

    expect(result.isError).toBeFalsy();
    expect(mockExecFile).toHaveBeenCalledWith(
      '/fake/bin/fakecli',
      ['things', 'list', '--plain', '--driver-flag', '--limit', '5', '--verbose', '--', 'q'],
      expect.objectContaining({ timeout: CLI_DEFAULT_TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER_BYTES }),
    );
  });

  it('uses the driver parser and reports exit code 0', async () => {
    mockExecFile.mockResolvedValue({ stdout: '  raw  \n', stderr: '' });
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, signal());
    expect(result).toMatchObject({ content: 'parsed:raw', truncated: false, exitCode: 0 });
  });

  it('honours a driver timeout override', async () => {
    mockExecFile.mockResolvedValue({ stdout: '', stderr: '' });
    await executeCliTool(makeDriver({ timeoutMs: 1234 }), ENTRY, { query: 'q' }, signal());
    expect(mockExecFile).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ timeout: 1234 }));
  });

  it('disabled driver refuses without spawning', async () => {
    const result = await executeCliTool(makeDriver({ isEnabled: () => false }), ENTRY, { query: 'q' }, signal());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Enable fakecli.');
    expect(mockAccess).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('driver prepare refusal never spawns', async () => {
    const driver = makeDriver({ prepare: () => ({ ok: false, error: 'policy says no' }) });
    const result = await executeCliTool(driver, ENTRY, { query: 'q' }, signal());
    expect(result).toMatchObject({ content: 'policy says no', isError: true });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('missing binary returns the driver hint', async () => {
    mockAccess.mockRejectedValue(new Error('ENOENT'));
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, signal());
    expect(result.isError).toBe(true);
    expect(result.content).toBe("CLI binary not found at '/fake/bin/fakecli'. Set FAKE_BIN.");
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('missing required manifest arg returns an error without spawning', async () => {
    const result = await executeCliTool(makeDriver(), ENTRY, {}, signal());
    expect(result.isError).toBe(true);
    expect(result.content).toContain("'query'");
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('nonzero exit returns stderr and the exit code', async () => {
    mockExecFile.mockRejectedValue(execError({ code: 3, stdout: '', stderr: 'boom' }));
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, signal());
    expect(result).toMatchObject({ content: 'boom', isError: true, exitCode: 3 });
  });

  it('nonzero exit with no output still reports the exit code', async () => {
    mockExecFile.mockRejectedValue(Object.assign(new Error(''), { code: 2, stdout: '', stderr: '' }));
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, signal());
    expect(result).toMatchObject({ isError: true, exitCode: 2 });
  });

  it('cancellation mid-flight reports cancelled', async () => {
    const controller = new AbortController();
    mockExecFile.mockImplementation(async () => {
      controller.abort();
      throw execError({ name: 'AbortError', code: 'ABORT_ERR' });
    });
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, controller.signal);
    expect(result).toMatchObject({ content: 'Tool execution was cancelled.', isError: true });
  });

  it('an already-aborted signal never spawns', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, controller.signal);
    expect(result).toMatchObject({ content: 'Tool execution was cancelled.', isError: true });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('timeout kill reports a timeout, not a generic failure', async () => {
    mockExecFile.mockRejectedValue(execError({ killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '' }));
    const result = await executeCliTool(makeDriver({ timeoutMs: 50 }), ENTRY, { query: 'q' }, signal());
    expect(result.isError).toBe(true);
    expect(result.content).toBe('fakecli timed out after 50ms and was terminated.');
  });

  it('raw output over the buffer limit is reported as oversized', async () => {
    mockExecFile.mockRejectedValue(execError({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: 'x', stderr: '' }));
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, signal());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('exceeded');
    expect(result.content).toContain(String(CLI_MAX_BUFFER_BYTES));
  });

  it('parsed output over 50KB is capped head+tail', async () => {
    mockExecFile.mockResolvedValue({ stdout: 'y'.repeat(200_000), stderr: '' });
    const result = await executeCliTool(makeDriver(), ENTRY, { query: 'q' }, signal());
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThan(55_000);
    expect(result.content.startsWith('parsed:')).toBe(true);
  });
});
