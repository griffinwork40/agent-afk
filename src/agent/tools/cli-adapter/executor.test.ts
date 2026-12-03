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

vi.mock('../../../paths.js', () => ({
  getGogBinPath: vi.fn(() => '/opt/homebrew/bin/gog'),
}));

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
}));

import { executeCliTool } from './executor.js';
import { execFileAsync } from '../../../utils/exec-file.js';
import { getGogBinPath } from '../../../paths.js';
import { access } from 'node:fs/promises';
import type { CliToolManifestEntry } from './types.js';

const mockExecFile = vi.mocked(execFileAsync);
const mockAccess = vi.mocked(access);
const mockGetGogBinPath = vi.mocked(getGogBinPath);

// ── Fixtures ─────────────────────────────────────────────────────────────────

const READ_ENTRY: CliToolManifestEntry = {
  name: 'gmail_search',
  description: 'Search Gmail',
  cmd: ['gmail', 'search'],
  risk: 'read',
  forcedFlags: ['--json', '--results-only'],
  args: {
    query: { type: 'string', required: true, positional: true },
    account: { type: 'string', required: false },
  },
};

const SEND_ENTRY: CliToolManifestEntry = {
  name: 'gmail_send',
  description: 'Send Gmail',
  cmd: ['gmail', 'send'],
  risk: 'send',
  forcedFlags: ['--json'],
  args: {
    to: { type: 'string', required: true, flag: '--to' },
    subject: { type: 'string', required: true, flag: '--subject' },
    body: { type: 'string', required: true, flag: '--body' },
    account: { type: 'string', required: false },
  },
};

function makeSignal(): AbortSignal {
  return new AbortController().signal;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('executeCliTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccess.mockResolvedValue(undefined);
    delete process.env['AFK_GMAIL_ALLOW_SEND'];
    delete process.env['AFK_GMAIL_ACCOUNTS'];
    delete process.env['AFK_GMAIL_DEFAULT_ACCOUNT'];
  });

  afterEach(() => {
    delete process.env['AFK_GMAIL_ALLOW_SEND'];
    delete process.env['AFK_GMAIL_ACCOUNTS'];
    delete process.env['AFK_GMAIL_DEFAULT_ACCOUNT'];
  });

  it('happy path: parses JSON stdout and returns formatted content', async () => {
    const payload = [{ id: 'abc123', subject: 'Hello' }];
    mockExecFile.mockResolvedValue({ stdout: JSON.stringify(payload), stderr: '' });

    const result = await executeCliTool(READ_ENTRY, { query: 'from:alice' }, makeSignal());

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('"id": "abc123"');
    expect(result.truncated).toBe(false);
  });

  it('non-zero exit returns isError with stderr', async () => {
    const err = Object.assign(new Error('exit 1'), {
      code: 1,
      stdout: '',
      stderr: 'authentication failed',
    });
    mockExecFile.mockRejectedValue(err);

    const result = await executeCliTool(READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain('authentication failed');
    expect(result.exitCode).toBe(1);
  });

  it('invalid JSON stdout returns raw string with parse-failure notice', async () => {
    mockExecFile.mockResolvedValue({ stdout: 'not-json-output', stderr: '' });

    const result = await executeCliTool(READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('[Notice: output was not valid JSON');
    expect(result.content).toContain('not-json-output');
  });

  it('binary missing returns isError', async () => {
    mockAccess.mockRejectedValue(new Error('ENOENT'));

    const result = await executeCliTool(READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain('CLI binary not found');
  });

  it('send risk blocked when AFK_GMAIL_ALLOW_SEND is not 1', async () => {
    const result = await executeCliTool(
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

    const result = await executeCliTool(READ_ENTRY, { query: 'test' }, makeSignal());

    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThan(55_000);
  });

  it('account validated against allowlist — invalid account returns error', async () => {
    process.env['AFK_GMAIL_ACCOUNTS'] = 'allowed@example.com';

    const result = await executeCliTool(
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
      READ_ENTRY,
      { query: 'test', account: 'allowed@example.com' },
      makeSignal(),
    );

    expect(result.isError).toBeFalsy();
  });

  it('binary path comes from getGogBinPath()', async () => {
    mockGetGogBinPath.mockReturnValue('/custom/bin/gog');
    mockExecFile.mockResolvedValue({ stdout: '[]', stderr: '' });

    await executeCliTool(READ_ENTRY, { query: 'test' }, makeSignal());

    expect(mockExecFile).toHaveBeenCalledWith(
      '/custom/bin/gog',
      expect.any(Array),
      expect.anything(),
    );
  });
});
