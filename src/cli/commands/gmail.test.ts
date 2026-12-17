/**
 * Tests for `afk gmail` CLI command logic.
 *
 * Covers: parseGogJsonAccounts, runCheck, set-default email validation,
 * set-accounts email validation.  The helpers are not exported, so we drive
 * them through the Commander actions registered by registerGmailCommand.
 *
 * @module cli/commands/gmail.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Module mocks ─────────────────────────────────────────────────────────────

vi.mock('child_process', () => ({
  execFile: vi.fn(),
}));

vi.mock('../../paths.js', () => ({
  getGogBinPath: vi.fn(() => '/usr/local/bin/gog'),
  getEnvConfigPath: vi.fn(() => '/tmp/afk-test.env'),
}));

vi.mock('../auth-wizard.js', () => ({
  upsertEnvVar: vi.fn(),
}));

import { execFile } from 'child_process';
import { upsertEnvVar } from '../auth-wizard.js';
import { Command } from 'commander';
import { registerGmailCommand } from './gmail.js';

const mockExecFile = vi.mocked(execFile);
const mockUpsertEnvVar = vi.mocked(upsertEnvVar);

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeExecFileError(message: string): void {
  mockExecFile.mockImplementation((_bin, _args, cb: unknown) => {
    (cb as (err: Error) => void)(new Error(message));
    return {} as ReturnType<typeof execFile>;
  });
}

let mockExit: ReturnType<typeof vi.spyOn>;

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride(); // prevent process.exit in tests
  registerGmailCommand(program);
  return program;
}

function captureStdout(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    output.push(String(chunk));
    return true;
  });
  return { output, restore: () => spy.mockRestore() };
}

// ── parseGogJsonAccounts (driven via runCheck → gmail check) ─────────────────

describe('afk gmail check / parseGogJsonAccounts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns installed:false when gog --version fails', async () => {
    makeExecFileError('gog: command not found');
    const { output, restore } = captureStdout();
    const program = makeProgram();
    await program.parseAsync(['node', 'afk', 'gmail', 'check']);
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.installed).toBe(false);
    expect(result.reason).toBe('gog-not-found');
  });

  it('returns installed:true with parsed accounts on success', async () => {
    const accounts = [
      { email: 'alice@example.com', valid: true, scopes: ['https://mail.google.com/'] },
    ];
    mockExecFile
      .mockImplementationOnce((_b, _a, cb: unknown) => {
        (cb as (e: null, r: { stdout: string; stderr: string }) => void)(
          null, { stdout: 'gog 1.2.3', stderr: '' },
        );
        return {} as ReturnType<typeof execFile>;
      })
      .mockImplementationOnce((_b, _a, cb: unknown) => {
        (cb as (e: null, r: { stdout: string; stderr: string }) => void)(
          null, { stdout: JSON.stringify(accounts), stderr: '' },
        );
        return {} as ReturnType<typeof execFile>;
      });

    const { output, restore } = captureStdout();
    const program = makeProgram();
    await program.parseAsync(['node', 'afk', 'gmail', 'check']);
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.installed).toBe(true);
    expect(result.gogVersion).toBe('gog 1.2.3');
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0].email).toBe('alice@example.com');
    expect(result.accounts[0].hasGmail).toBe(true);
  });

  it('falls back to auth list without --check on failure', async () => {
    const accounts = [{ email: 'bob@example.com', valid: true, scopes: [] }];
    mockExecFile
      .mockImplementationOnce((_b, _a, cb: unknown) => {
        (cb as (e: null, r: { stdout: string; stderr: string }) => void)(
          null, { stdout: 'gog 1.0', stderr: '' },
        );
        return {} as ReturnType<typeof execFile>;
      })
      .mockImplementationOnce((_b, _a, cb: unknown) => {
        (cb as (e: Error) => void)(new Error('unknown flag --check'));
        return {} as ReturnType<typeof execFile>;
      })
      .mockImplementationOnce((_b, _a, cb: unknown) => {
        (cb as (e: null, r: { stdout: string; stderr: string }) => void)(
          null, { stdout: JSON.stringify(accounts), stderr: '' },
        );
        return {} as ReturnType<typeof execFile>;
      });

    const { output, restore } = captureStdout();
    const program = makeProgram();
    await program.parseAsync(['node', 'afk', 'gmail', 'check']);
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.installed).toBe(true);
    expect(result.accounts[0].email).toBe('bob@example.com');
  });

  it('handles malformed JSON from gog gracefully (returns empty accounts)', async () => {
    mockExecFile
      .mockImplementationOnce((_b, _a, cb: unknown) => {
        (cb as (e: null, r: { stdout: string; stderr: string }) => void)(
          null, { stdout: 'gog 1.0', stderr: '' },
        );
        return {} as ReturnType<typeof execFile>;
      })
      .mockImplementationOnce((_b, _a, cb: unknown) => {
        (cb as (e: null, r: { stdout: string; stderr: string }) => void)(
          null, { stdout: 'not-json', stderr: '' },
        );
        return {} as ReturnType<typeof execFile>;
      });

    const { output, restore } = captureStdout();
    const program = makeProgram();
    await program.parseAsync(['node', 'afk', 'gmail', 'check']);
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.installed).toBe(true);
    expect(result.accounts).toEqual([]);
  });
});

// ── set-default email validation ─────────────────────────────────────────────

describe('afk gmail set-default email validation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('accepts a valid email and writes env var', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', 'alice@example.com']);
    } catch {
      // exitOverride may throw on process.exit
    }
    restore();
    expect(mockUpsertEnvVar).toHaveBeenCalledWith(
      expect.any(String),
      'AFK_GMAIL_DEFAULT_ACCOUNT',
      'alice@example.com',
    );
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(true);
  });

  beforeEach(() => {
    mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as (code?: number) => never);
  });
  afterEach(() => mockExit.mockRestore());

  it('rejects email with no @ character', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', 'notanemail']);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(mockExit).toHaveBeenCalledWith(2);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects email starting with @ (e.g. "@foo")', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', '@foo']);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(mockExit).toHaveBeenCalledWith(2);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects email ending with @ (e.g. "foo@")', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', 'foo@']);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(mockExit).toHaveBeenCalledWith(2);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects bare @ character', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', '@']);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(mockExit).toHaveBeenCalledWith(2);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects double-@ (e.g. "@@")', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', '@@']);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(mockExit).toHaveBeenCalledWith(2);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects multi-@ email (e.g. "foo@@bar")', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', 'foo@@bar']);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(mockExit).toHaveBeenCalledWith(2);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects multi-@ email (e.g. "foo@bar@")', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync(['node', 'afk', 'gmail', 'set-default', 'foo@bar@']);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(mockExit).toHaveBeenCalledWith(2);
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });
});

// ── set-accounts email validation ─────────────────────────────────────────────

describe('afk gmail set-accounts email validation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('accepts multiple valid emails and writes comma-joined value', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync([
        'node', 'afk', 'gmail', 'set-accounts',
        'alice@example.com', 'bob@example.com',
      ]);
    } catch { /* exitOverride */ }
    restore();
    expect(mockUpsertEnvVar).toHaveBeenCalledWith(
      expect.any(String),
      'AFK_GMAIL_ACCOUNTS',
      'alice@example.com,bob@example.com',
    );
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(true);
  });

  it('rejects a list containing an email with no @', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync([
        'node', 'afk', 'gmail', 'set-accounts',
        'alice@example.com', 'notanemail',
      ]);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-email');
    expect(result.invalid).toContain('notanemail');
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects a list containing an email starting with @', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync([
        'node', 'afk', 'gmail', 'set-accounts',
        '@bad', 'good@example.com',
      ]);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.invalid).toContain('@bad');
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects a list containing an email ending with @', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync([
        'node', 'afk', 'gmail', 'set-accounts',
        'bad@', 'good@example.com',
      ]);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.invalid).toContain('bad@');
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });

  it('rejects a list containing a multi-@ email (e.g. "foo@@bar")', async () => {
    const { output, restore } = captureStdout();
    const program = makeProgram();
    try {
      await program.parseAsync([
        'node', 'afk', 'gmail', 'set-accounts',
        'foo@@bar', 'good@example.com',
      ]);
    } catch { /* exitOverride */ }
    restore();
    const result = JSON.parse(output.join(''));
    expect(result.ok).toBe(false);
    expect(result.invalid).toContain('foo@@bar');
    expect(mockUpsertEnvVar).not.toHaveBeenCalled();
  });
});
