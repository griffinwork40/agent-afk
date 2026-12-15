/**
 * Regression tests for the gog driver: Gmail policy that moved out of the
 * shared executor (#5773). Runs through the real executor and handler factory
 * with the process spawn mocked; no real accounts or installed CLI.
 *
 * @module agent/tools/cli-adapter/drivers/gog.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../../utils/exec-file.js', () => ({
  execFileAsync: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
}));

import { GOG_DRIVER, GOG_NON_JSON_NOTICE, resolveGmailAccount } from './gog.js';
import { GMAIL_MANIFEST } from '../manifests/gmail.js';
import { createCliToolHandlers } from '../handler-factory.js';
import { execFileAsync } from '../../../../utils/exec-file.js';
import { access } from 'node:fs/promises';
import type { ToolHandler } from '../../types.js';

const mockExecFile = vi.mocked(execFileAsync);
const mockAccess = vi.mocked(access);

const GMAIL_ENV = [
  'AFK_GOG_BIN',
  'AFK_GMAIL_ALLOW_SEND',
  'AFK_GMAIL_NO_SEND',
  'AFK_GMAIL_ACCOUNTS',
  'AFK_GMAIL_DEFAULT_ACCOUNT',
] as const;

function clearGmailEnv(): void {
  for (const name of GMAIL_ENV) vi.stubEnv(name, undefined);
}

const handlers = createCliToolHandlers({ manifest: GMAIL_MANIFEST, driver: GOG_DRIVER });
function tool(name: string): ToolHandler {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`no handler ${name}`);
  return handler;
}

const signal = (): AbortSignal => new AbortController().signal;

/** argv of the single spawn so far. */
function spawnedArgv(): readonly string[] {
  expect(mockExecFile).toHaveBeenCalledOnce();
  return mockExecFile.mock.calls[0]![1];
}

describe('gog driver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGmailEnv();
    vi.stubEnv('AFK_GOG_BIN', '/fake/bin/gog');
    mockAccess.mockResolvedValue(undefined);
    mockExecFile.mockResolvedValue({ stdout: '[]', stderr: '' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is enabled only when AFK_GOG_BIN is set', () => {
    expect(GOG_DRIVER.isEnabled()).toBe(true);
    vi.stubEnv('AFK_GOG_BIN', undefined);
    expect(GOG_DRIVER.isEnabled()).toBe(false);
  });

  it('refuses gmail calls without spawning when AFK_GOG_BIN is unset', async () => {
    vi.stubEnv('AFK_GOG_BIN', undefined);
    const result = await tool('gmail_search')({ query: 'x' }, signal());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('AFK_GOG_BIN');
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('spawns the AFK_GOG_BIN binary with the pre-refactor argv shape', async () => {
    await tool('gmail_search')({ query: 'from:alice', max_results: 3 }, signal());
    expect(mockExecFile.mock.calls[0]![0]).toBe('/fake/bin/gog');
    expect(spawnedArgv()).toEqual([
      'gmail', 'search',
      '--json', '--results-only', '--wrap-untrusted', '--no-input',
      '--dry-run',
      '--max', '3',
      '--', 'from:alice',
    ]);
  });

  describe('accounts', () => {
    it('falls back to AFK_GMAIL_DEFAULT_ACCOUNT', async () => {
      vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'default@example.com');
      await tool('gmail_read')({ message_id: 'm1' }, signal());
      expect(spawnedArgv()).toEqual([
        'gmail', 'get', '--json', '--no-input', '--wrap-untrusted',
        '--dry-run', '--account', 'default@example.com', '--', 'm1',
      ]);
    });

    it('an explicit account wins over the default', async () => {
      vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'default@example.com');
      await tool('gmail_read')({ message_id: 'm1', account: 'other@example.com' }, signal());
      expect(spawnedArgv()).toContain('other@example.com');
      expect(spawnedArgv()).not.toContain('default@example.com');
    });

    it('omits --account when neither input nor default is set', async () => {
      await tool('gmail_read')({ message_id: 'm1' }, signal());
      expect(spawnedArgv()).not.toContain('--account');
    });

    it('denies an account outside the allowlist without spawning', async () => {
      vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'allowed@example.com, work@example.com');
      const result = await tool('gmail_search')({ query: 'x', account: 'other@example.com' }, signal());
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain('not in the AFK_GMAIL_ACCOUNTS allowlist');
      expect(mockAccess).not.toHaveBeenCalled();
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('denies a default account outside the allowlist without spawning', async () => {
      vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'allowed@example.com');
      vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'other@example.com');
      const result = await tool('gmail_search')({ query: 'x' }, signal());
      expect(result.isError).toBe(true);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('denies an unresolved account when an allowlist is set', async () => {
      vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'allowed@example.com');
      const result = await tool('gmail_search')({ query: 'x' }, signal());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('Provide an explicit account');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('allows a listed account (whitespace in the allowlist is trimmed)', async () => {
      vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'allowed@example.com , work@example.com');
      const result = await tool('gmail_search')({ query: 'x', account: 'work@example.com' }, signal());
      expect(result.isError).toBeFalsy();
      expect(spawnedArgv()).toContain('work@example.com');
    });

    it('resolveGmailAccount mirrors the same rules', () => {
      expect(resolveGmailAccount(undefined)).toEqual({ account: undefined });
      vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'a@x.com');
      expect(resolveGmailAccount('a@x.com')).toEqual({ account: 'a@x.com' });
      expect('error' in resolveGmailAccount('b@x.com')).toBe(true);
    });
  });

  describe('send gate', () => {
    const sendCalls: Array<[string, Record<string, unknown>]> = [
      ['gmail_send', { to: 'a@b.com', subject: 'Hi', body: 'Hello' }],
      ['gmail_reply', { message_id: 'm1', body: 'Thanks' }],
      ['gmail_forward', { message_id: 'm1', to: 'a@b.com' }],
    ];

    it.each(sendCalls)('%s is disabled by default and never spawns', async (name, input) => {
      const result = await tool(name)(input, signal());
      expect(result.isError).toBe(true);
      expect(result.content).toBe('Gmail send operations are disabled. Set AFK_GMAIL_ALLOW_SEND=1 to enable.');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it.each(sendCalls)('%s is blocked by AFK_GMAIL_NO_SEND even with ALLOW_SEND', async (name, input) => {
      vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
      vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
      const result = await tool(name)(input, signal());
      expect(result.content).toBe('Gmail send operations are blocked by AFK_GMAIL_NO_SEND=1.');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('read tools ignore the send gate', async () => {
      const result = await tool('gmail_search')({ query: 'x' }, signal());
      expect(result.isError).toBeFalsy();
    });

    it('send runs when AFK_GMAIL_ALLOW_SEND=1, without --gmail-no-send', async () => {
      vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
      await tool('gmail_send')({ to: 'a@b.com', subject: 'Hi', body: 'Hello' }, signal());
      expect(spawnedArgv()).toEqual([
        'gmail', 'send', '--json', '--no-input', '--dry-run',
        '--to', 'a@b.com', '--subject', 'Hi', '--body', 'Hello',
      ]);
    });
  });

  describe('reply routing', () => {
    beforeEach(() => {
      vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    });

    it('gmail_reply runs `gmail reply` by default', async () => {
      await tool('gmail_reply')({ message_id: 'm1', body: 'Thanks' }, signal());
      expect(spawnedArgv().slice(0, 2)).toEqual(['gmail', 'reply']);
      expect(spawnedArgv()).not.toContain('reply_all');
    });

    it.each([true, 'true'])('gmail_reply with reply_all=%s runs `gmail reply-all`', async (replyAll) => {
      await tool('gmail_reply')({ message_id: 'm1', body: 'Thanks', reply_all: replyAll }, signal());
      expect(spawnedArgv()).toEqual([
        'gmail', 'reply-all', '--json', '--no-input', '--dry-run', '--body', 'Thanks', '--', 'm1',
      ]);
    });

    it('reply_all=false keeps `gmail reply`', async () => {
      await tool('gmail_reply')({ message_id: 'm1', body: 'Thanks', reply_all: false }, signal());
      expect(spawnedArgv().slice(0, 2)).toEqual(['gmail', 'reply']);
    });

    it('reply_all on another tool does not reroute it', () => {
      const entry = GMAIL_MANIFEST.entries.find((e) => e.name === 'gmail_forward')!;
      const prepared = GOG_DRIVER.prepare(entry, { message_id: 'm1', to: 'a@b.com', reply_all: true });
      expect(prepared.ok && prepared.invocation.cmd).toEqual(['gmail', 'forward']);
    });
  });

  describe('output', () => {
    it('pretty-prints JSON', async () => {
      mockExecFile.mockResolvedValue({ stdout: '[{"id":"abc123"}]', stderr: '' });
      const result = await tool('gmail_search')({ query: 'x' }, signal());
      expect(result.content).toBe('[\n  {\n    "id": "abc123"\n  }\n]');
      expect(result.truncated).toBe(false);
    });

    it('returns non-JSON raw with the notice', async () => {
      mockExecFile.mockResolvedValue({ stdout: 'not-json-output\n', stderr: '' });
      const result = await tool('gmail_search')({ query: 'x' }, signal());
      expect(result.content).toBe(`${GOG_NON_JSON_NOTICE}not-json-output`);
    });

    it('caps large JSON at 50KB', async () => {
      const big = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ i, msg: 'x'.repeat(20) })));
      mockExecFile.mockResolvedValue({ stdout: big, stderr: '' });
      const result = await tool('gmail_search')({ query: 'x' }, signal());
      expect(result.truncated).toBe(true);
      expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThan(55_000);
    });

    it('reports a nonzero exit as an error with its code', async () => {
      mockExecFile.mockRejectedValue(Object.assign(new Error(''), { code: 4, stdout: '', stderr: '' }));
      const result = await tool('gmail_search')({ query: 'x' }, signal());
      expect(result).toMatchObject({ isError: true, exitCode: 4 });
    });
  });
});
