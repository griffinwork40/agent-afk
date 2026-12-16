/**
 * Tests for the CLI-adapter executor.
 *
 * @module agent/tools/cli-adapter/executor.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Module mocks (must be hoisted before any imports that use them) ──────────
vi.mock('../../../utils/exec-file.js', () => ({
  execFileAsync: vi.fn(),
}));

vi.mock('../../../paths.js', async original => ({
  ...await original<typeof import('../../../paths.js')>(),
  getGogBinPath: vi.fn(() => '/opt/homebrew/bin/gog'),
}));

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
}));

import { executeCliTool } from './executor.js';
import { gogDriver } from './drivers/gog.js';
import { execFileAsync } from '../../../utils/exec-file.js';
import { getGogBinPath } from '../../../paths.js';
import { access } from 'node:fs/promises';
import type { CliDriver } from './types.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';

const mockExecFile = vi.mocked(execFileAsync);
const mockAccess = vi.mocked(access);
const mockGetGogBinPath = vi.mocked(getGogBinPath);

// ── Fixtures ─────────────────────────────────────────────────────────────────

const READ_ENTRY = GMAIL_MANIFEST.entries.find(e => e.name === 'gmail_search')!;
const SEND_ENTRY = GMAIL_MANIFEST.entries.find(e => e.name === 'gmail_send')!;
// Generic command diagnostics remain bounded. Gmail must never echo them.
const textDriver: CliDriver = {
  isEnabled: () => true,
  resolveBinary: () => 'test-cli',
  buildArgs: () => ({ argv: ['test'] }),
  parseOutput: stdout => stdout,
};

function makeSignal(): AbortSignal {
  return new AbortController().signal;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('executeCliTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccess.mockResolvedValue(undefined);
    vi.stubEnv('AFK_GOG_BIN', 'test-gog');
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', undefined);
    vi.stubEnv('AFK_GMAIL_NO_SEND', undefined);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', undefined);
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'primary@example.org');
  });

  afterEach(() => vi.unstubAllEnvs());

  it('happy path: parses JSON stdout and returns formatted content', async () => {
    const payload = [{ id: 'abc123', subject: 'Hello' }];
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(payload), stderr: '' });

    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'from:alice' }, makeSignal());

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content).results).toEqual([{ ...payload[0], account: 'primary@example.org' }]);
    expect(result.truncated).toBe(false);
  });

  it('uses bounded, shell-free execution and surfaces timeout without leaking argv', async () => {
    const signal = makeSignal();
    mockExecFile.mockRejectedValue(Object.assign(new Error('command with sensitive args'), { killed: true }));
    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, signal);
    expect(mockExecFile).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({
      signal, shell: false, timeout: 30_000, maxBuffer: 10 * 1024 * 1024,
    }));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('timed out');
    expect(result.content).not.toContain('sensitive');
  });

  it('does not start work for a pre-cancelled request', async () => {
    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, AbortSignal.abort());
    expect(result).toMatchObject({ isError: true, content: 'Tool execution was cancelled.' });
    expect(mockAccess).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('reports a hard buffer overflow rather than parsing partial stdout or reporting timeout', async () => {
    mockExecFile.mockRejectedValue({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, stdout: 'partial' });
    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, makeSignal());
    expect(result).toMatchObject({ isError: true, truncated: true, content: expect.stringContaining('buffer') });
  });

  it('does not spawn after cancellation during access', async () => {
    const controller = new AbortController();
    mockAccess.mockImplementationOnce(async () => controller.abort());
    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, controller.signal);
    expect(result).toMatchObject({ isError: true, content: 'Tool execution was cancelled.' });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('treats in-flight abort as cancellation rather than timeout', async () => {
    const controller = new AbortController();
    mockExecFile.mockImplementationOnce(async () => {
      controller.abort();
      throw Object.assign(new Error('cancelled'), { killed: true });
    });
    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, controller.signal);
    expect(result).toMatchObject({ isError: true, content: 'Tool execution was cancelled.' });
  });

  it('cancellation takes precedence over a late process result', async () => {
    const controller = new AbortController();
    mockExecFile.mockImplementationOnce(async () => {
      controller.abort();
      return { stdout: '[]', stderr: '' };
    });
    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, controller.signal);
    expect(result).toMatchObject({ isError: true, content: 'Tool execution was cancelled.' });
  });

  it('caps nonzero exit diagnostics as well as success output', async () => {
    mockExecFile.mockRejectedValue({ code: 7, stderr: `start${'🌿'.repeat(20_000)}end` });
    const result = await executeCliTool(textDriver, READ_ENTRY, { query: 'test' }, makeSignal());
    expect(result).toMatchObject({ isError: true, exitCode: 7, truncated: true });
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(50_000);
    expect(result.content).toMatch(/^start.*end$/s);
  });

  it('non-zero exit returns isError with stderr', async () => {
    const err = Object.assign(new Error('exit 1'), {
      code: 1,
      stdout: '',
      stderr: 'authentication failed',
    });
    mockExecFile.mockRejectedValue(err);

    const result = await executeCliTool(textDriver, READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain('authentication failed');
    expect(result.exitCode).toBe(1);
  });

  it('returns the driver binaryHint when a single-command binary is missing', async () => {
    mockExecFile.mockRejectedValue(Object.assign(new Error('spawn test-cli ENOENT'), { code: 'ENOENT' }));
    const hinted: CliDriver = { ...textDriver, binaryHint: 'Install test-cli first.' };

    const result = await executeCliTool(hinted, READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toBe('CLI binary not found. Install test-cli first.');
  });

  it('reports invalid Gmail JSON without exposing raw content', async () => {
    mockExecFile.mockResolvedValue({ stdout: 'not-json-output', stderr: '' });

    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain('invalid-response');
    expect(result.content).not.toContain('not-json-output');
  });

  it('binary missing returns isError', async () => {
    mockAccess.mockRejectedValue(new Error('ENOENT'));

    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain('gog-not-found');
    expect(result.content).not.toContain('/opt/homebrew');
  });

  it('send risk blocked when AFK_GMAIL_ALLOW_SEND is not 1', async () => {
    const result = await executeCliTool(
      gogDriver,
      SEND_ENTRY,
      { to: 'a@b.com', subject: 'Hi', body: 'Hello' },
      makeSignal(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('AFK_GMAIL_ALLOW_SEND');
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('send risk allowed when AFK_GMAIL_ALLOW_SEND=1', async () => {
    process.env['AFK_GMAIL_ALLOW_SEND'] = '1';
    mockExecFile.mockResolvedValue({ stdout: '{"ok":true}', stderr: '' });

    const result = await executeCliTool(
      gogDriver,
      SEND_ENTRY,
      { to: 'a@b.com', subject: 'Hi', body: 'Hello' },
      makeSignal(),
    );

    expect(result.isError).toBeFalsy();
    expect(mockExecFile).toHaveBeenCalled();
  });

  it('output truncated at 50KB', async () => {
    // Generate >50KB of JSON
    const big = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ i, msg: 'x'.repeat(20) })));
    mockExecFile.mockResolvedValue({ stdout: big, stderr: '' });

    const result = await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(50_000);
    expect(JSON.parse(result.content).truncated).toBe(true);
    const raw = await executeCliTool(textDriver, READ_ENTRY, {}, makeSignal());
    expect(raw.truncated).toBe(true);
    expect(Buffer.byteLength(raw.content)).toBeLessThanOrEqual(50_000);
  });

  it('account validated against allowlist — invalid account returns error', async () => {
    process.env['AFK_GMAIL_ACCOUNTS'] = 'allowed@example.com';

    const result = await executeCliTool(
      gogDriver,
      READ_ENTRY,
      { query: 'test', account: 'other@example.com' },
      makeSignal(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('allowlist');
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('account validated against allowlist — valid account proceeds', async () => {
    process.env['AFK_GMAIL_ACCOUNTS'] = 'allowed@example.com';
    mockExecFile.mockResolvedValue({ stdout: '[]', stderr: '' });

    const result = await executeCliTool(
      gogDriver,
      READ_ENTRY,
      { query: 'test', account: 'allowed@example.com' },
      makeSignal(),
    );

    expect(result.isError).toBeFalsy();
  });

  it('binary path comes from getGogBinPath()', async () => {
    mockGetGogBinPath.mockReturnValue('/custom/bin/gog');
    mockExecFile.mockResolvedValue({ stdout: '[]', stderr: '' });

    await executeCliTool(gogDriver, READ_ENTRY, { query: 'test' }, makeSignal());

    expect(mockExecFile).toHaveBeenCalledWith(
      '/custom/bin/gog',
      expect.any(Array),
      expect.anything(),
    );
  });
});
