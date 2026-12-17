/** Gmail runtime tests use real manifests and isolated policy files; gog never runs. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileAsync } from '../../../utils/exec-file.js';
import { getGogBinPath } from '../../../paths.js';
import { executeCliTool } from './executor.js';
import { gogDriver } from './drivers/gog.js';
import { access } from 'node:fs/promises';
import { GMAIL_MANIFEST } from './manifests/gmail.js';

let dir: string;
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), access: vi.fn() }));
vi.mock('../../../paths.js', () => ({
  getGogBinPath: vi.fn(() => '/custom/bin/gog'),
  getGmailPolicyPath: () => join(dir, 'policy.json'),
}));
vi.mock('../../../utils/exec-file.js', () => ({ execFileAsync: vi.fn() }));
vi.mock('../../../gmail/health.js', () => ({ gmailChildEnv: () => ({ PATH: '/minimal' }) }));

const spawn = vi.mocked(execFileAsync);
const home = { email: 'home@example.org', alias: 'home', access: 'read-only' };
const work = { email: 'job@example.org', alias: 'work', access: 'read-send' };
const send = { to: 'a@example.org', subject: 'Hi', body: 'Hello' };
const reply = { message_id: 'abcd', body: 'Thanks' };
const forward = { message_id: 'abcd', to: send.to };
const search = { query: 'from:alice', account: 'all' };
const ok = (data: unknown) => ({ stdout: JSON.stringify(data), stderr: '' });
const failure = Object.assign(new Error('secret argv'), { code: 1, stdout: 'secret stdout', stderr: 'invalid_grant secret stderr' });

function configure(accounts = [home, work]) {
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ accounts, defaultAccount: accounts[0]?.email }), { mode: 0o600 });
}
function run(name: string, input: unknown, signal = new AbortController().signal) {
  return executeCliTool(gogDriver, GMAIL_MANIFEST.entries.find(e => e.name === `gmail_${name}`)!, input, signal);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gmail-adapter-'));
  for (const key of ['AFK_GOG_BIN', 'AFK_GMAIL_DEFAULT_ACCOUNT', 'AFK_GMAIL_ACCOUNTS', 'AFK_GMAIL_NO_SEND']) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
  spawn.mockReset().mockResolvedValue(ok([]));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('runtime policy', () => {
  it('blocks direct calls without activation, with invalid configuration or without a resolved identity', async () => {
    expect((await run('search', { query: 'a', account: work.email })).isError).toBe(true);
    vi.stubEnv('AFK_GOG_BIN', '/custom/bin/gog');
    expect((await run('search', { query: 'a' })).isError).toBe(true);
    expect((await run('search', search)).isError).toBe(true);
    writeFileSync(join(dir, 'policy.json'), '{secret');
    const invalid = await run('search', { query: 'a', account: work.email });
    expect(invalid.isError).toBe(true);
    expect(invalid.content).not.toContain('secret');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('pins default and aliased accounts, uses message search, and labels reads independently of untrusted output', async () => {
    configure();
    spawn.mockResolvedValueOnce(ok([{ id: 'abcd', account: 'spoof' }])).mockResolvedValueOnce(ok({ account: 'spoof', body: 'ok' }));
    const signal = new AbortController().signal;
    const result = await run('search', { query: 'from:alice', max_results: 4 }, signal);
    expect(JSON.parse(result.content).results).toEqual([{ id: 'abcd', account: home.email }]);
    expect(spawn).toHaveBeenCalledWith('/custom/bin/gog', [
      'gmail', 'messages', 'search', '--json', '--results-only', '--wrap-untrusted', '--no-input',
      '--readonly', '--gmail-no-send', '--dry-run', '--account', home.email, '--max=4', '--', 'from:alice',
    ], expect.objectContaining({ signal, env: { PATH: '/minimal' } }));
    const read = await run('read', { message_id: 'abcd', format: 'metadata', account: 'work' });
    expect(JSON.parse(read.content)).toEqual({ account: work.email, data: { account: 'spoof', body: 'ok' } });
    expect(spawn.mock.calls[1]![1]).toEqual([
      'gmail', 'get', '--json', '--no-input', '--wrap-untrusted', '--readonly', '--gmail-no-send',
      '--dry-run', '--account', work.email, '--format=metadata', '--', 'abcd',
    ]);
  });

  it('rejects nonmembers, read-only accounts, disabled sends and the global kill switch', async () => {
    configure();
    expect((await run('search', { query: 'a', account: 'other@example.org' })).isError).toBe(true);
    expect((await run('send', send)).content).toMatch(/read-only/);
    expect((await run('reply', { ...reply, account: 'home' })).isError).toBe(true);
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    expect((await run('forward', { ...forward, account: 'work' })).content).toContain('AFK_GMAIL_NO_SEND');
    vi.stubEnv('AFK_GMAIL_NO_SEND', undefined);
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', undefined);
    expect((await run('send', { ...send, account: 'work' })).content).toContain('AFK_GMAIL_ALLOW_SEND');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('denies a send when an alias moves to another approved account during binary access', async () => {
    configure();
    vi.mocked(access).mockImplementationOnce(async () => configure([{ ...work, email: 'new@example.org' }]));
    expect((await run('send', { ...send, account: 'work' })).isError).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('requires explicit source for replies and forwards even when default has send access', async () => {
    configure([work, home]);
    expect((await run('reply', reply)).content).toMatch(/source account/);
    expect((await run('forward', forward)).content).toMatch(/source account/);
    expect(spawn).not.toHaveBeenCalled();
    configure([work]);
    expect((await run('reply', reply)).isError).toBeFalsy();
    expect(spawn.mock.calls[0]![1]).toContain('reply');
  });

  it.each([
    ['send', send, ['--to=a@example.org', '--subject=Hi', '--body=Hello']],
    ['reply', { ...reply, reply_all: true }, ['--body=Thanks', '--', 'abcd']],
    ['forward', { ...forward, note: 'FYI' }, ['--to=a@example.org', '--note=FYI', '--', 'abcd']],
  ] as const)('sends only from the resolved account: %s', async (tool, args, expected) => {
    configure();
    const result = await run(tool, { ...args, account: 'work' });
    expect(JSON.parse(result.content).account).toBe(work.email);
    expect(spawn.mock.calls[0]![1]).toEqual([
      'gmail', tool === 'reply' ? 'reply-all' : tool, '--json', '--no-input', '--dry-run', '--account', work.email, ...expected,
    ]);
  });

  it.each([
    ['search', { query: '--all' }], ['search', { query: 'a', account: ['work'] }],
    ['search', { query: 'a', account: '--account=x' }], ['search', { query: 'a', max_results: '--all' }],
    ['search', { query: 'a', max_results: 101 }], ['search', { query: 'a', max_results: 0.5 }],
    ['read', { message_id: '-a' }], ['read', { message_id: 'a', format: 'raw' }],
    ['send', { ...send, body: '--attach=file' }], ['send', { ...send, subject: 'Hi\0there' }],
    ['send', { ...send, from: 'other@example.org' }], ['forward', { ...forward, note: '--from=x' }],
    ['reply', { ...reply, reply_all: 'true' }], ['read', { message_id: 'a', account: 'all' }],
    ['send', { ...send, account: 'all' }], ['reply', { ...reply, account: 'all' }], ['forward', { ...forward, account: 'all' }],
  ] as const)('rejects injection, invalid types and unsupported all selectors #%#', async (tool, args) => {
    configure([work]);
    expect((await run(tool, args)).isError).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('sanitizes missing binary, child errors and malformed output', async () => {
    configure();
    vi.mocked(getGogBinPath).mockReturnValueOnce('');
    expect((await run('search', { query: 'a' })).isError).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    spawn.mockRejectedValueOnce(failure).mockResolvedValueOnce({ stdout: 'secret', stderr: '' });
    const denied = await run('read', { message_id: 'a' });
    expect(denied.exitCode).toBe(1);
    expect(denied.content).not.toContain('secret');
    const malformed = await run('read', { message_id: 'a' });
    expect(malformed.isError).toBe(true);
    expect(malformed.content).not.toContain('secret');
  });
});

describe('all approved mailboxes', () => {
  it('preserves duplicate IDs across accounts, reports partial failures, and caps concurrency', async () => {
    const accounts = Array.from({ length: 7 }, (_, i) => ({ ...home, email: `a${i}@example.org`, alias: `a${i}` }));
    configure(accounts);
    let active = 0;
    let peak = 0;
    spawn.mockImplementation(async (_, argv) => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (argv.includes(accounts[0]!.email)) throw failure;
      return ok({ messages: [{ id: 'same', account: 'spoof' }] });
    });
    const result = await run('search', search);
    expect(peak).toBe(3);
    expect(spawn).toHaveBeenCalledTimes(7);
    expect(result.isError).toBeFalsy();
    expect(result.content).not.toMatch(/secret|spoof/);
    const parsed = JSON.parse(result.content);
    expect(parsed.results).toEqual(accounts.slice(1).map(({ email }) => ({ account: email, id: 'same' })));
    expect(parsed.failures).toEqual([{ account: accounts[0]!.email, reason: expect.any(String), message: expect.any(String) }]);
  });

  it('supports only explicitly allowlisted legacy fan-out and rejects ambiguous legacy replies', async () => {
    vi.stubEnv('AFK_GOG_BIN', '/custom/bin/gog');
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', work.email);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', `${work.email}, ${home.email}, ${work.email}`);
    expect((await run('reply', reply)).isError).toBe(true);
    const result = await run('search', search);
    expect(JSON.parse(result.content).accounts).toEqual([work.email, home.email]);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('intersects legacy restrictions and never expands policy', async () => {
    configure();
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', 'JOB@example.org,other@example.org');
    const result = await run('search', search);
    expect(JSON.parse(result.content).accounts).toEqual([work.email]);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it('does not treat all failures as empty success', async () => {
    configure();
    spawn.mockRejectedValueOnce(failure).mockResolvedValueOnce(ok({ error: 'secret' }));
    const result = await run('search', search);
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain('secret');
    expect(JSON.parse(result.content).failures).toHaveLength(2);
  });

  it('caps aggregate output without dropping failure metadata or breaking JSON', async () => {
    configure();
    spawn.mockResolvedValueOnce(ok(Array.from({ length: 100 }, () => ({ subject: '🌲'.repeat(200) })))).mockRejectedValueOnce(failure);
    const result = await run('search', search);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(50_000);
    expect(JSON.parse(result.content).failures[0].account).toBe(work.email);
  });

  it('stops scheduling when cancelled', async () => {
    configure();
    const controller = new AbortController();
    spawn.mockImplementation(async () => {
      controller.abort();
      throw failure;
    });
    const result = await run('search', search, controller.signal);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/cancelled/);
    expect(spawn).toHaveBeenCalledOnce();
  });
});
