import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileAsync } from '../../../utils/exec-file.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';
import { gogDriver } from './drivers/gog.js';
import { createCliToolHandlers } from './handler-factory.js';

vi.mock('node:fs/promises', () => ({ access: vi.fn() }));
vi.mock('../../../utils/exec-file.js', () => ({ execFileAsync: vi.fn() }));

const binary = resolve('test-gog');
const primary = 'primary@example.test';
const other = 'other@example.test';
const signal = new AbortController().signal;
function run(name: string, input: Record<string, unknown>) {
  return createCliToolHandlers(GMAIL_MANIFEST, gogDriver).get(name)!(input, signal);
}

describe('gog policy and argument routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AFK_GOG_BIN', binary);
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', primary);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', `${primary}, ${other}`);
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', undefined);
    vi.stubEnv('AFK_GMAIL_NO_SEND', undefined);
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: '[]', stderr: '' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, other])('checks the resolved account and keeps positional values after -- (%s)', async account => {
    const query = 'from:alice --account=not-a-flag; $(echo hi)';
    const result = await run('gmail_search', { query, account, max_results: 2 });
    expect(JSON.parse(result.content)).toEqual({ accounts: [account ?? primary], results: [], failures: [], truncated: false });
    expect(execFileAsync).toHaveBeenCalledWith(binary, [
      'gmail', 'messages', 'search', '--json', '--results-only', '--wrap-untrusted', '--no-input',
      '--readonly', '--gmail-no-send', '--dry-run', '--account', account ?? primary, '--max=2', '--', query,
    ], expect.objectContaining({ signal }));
  });

  it.each([undefined, 'denied@example.test'])('fails closed for missing or denied default (%s)', async account => {
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', account);
    expect(await run('gmail_read', { message_id: 'id' })).toMatchObject({ isError: true });
    expect(access).not.toHaveBeenCalled();
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it.each(['gmail_send', 'gmail_reply', 'gmail_forward'])('denies %s by default and honors the kill switch', async name => {
    const input = name === 'gmail_send' ? { to: other, body: 'body', subject: 'subject' }
      : { message_id: 'id', account: primary, ...(name === 'gmail_reply' ? { body: 'body' } : { to: other }) };
    expect(await run(name, input)).toMatchObject({ isError: true, content: expect.stringContaining('AFK_GMAIL_ALLOW_SEND') });
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    expect(await run(name, input)).toMatchObject({ isError: true, content: expect.stringContaining('AFK_GMAIL_NO_SEND') });
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'reply'], [false, 'reply'], [true, 'reply-all'],
  ])('routes reply_all=%s without passing a reply flag', async (reply_all, cmd) => {
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    await run('gmail_reply', { message_id: 'id', body: 'hi', account: primary, reply_all });
    expect(execFileAsync).toHaveBeenCalledWith(binary, [
      'gmail', cmd, '--json', '--no-input', '--dry-run', '--account', primary, '--body=hi', '--', 'id',
    ], expect.anything());
  });

  it.each(['false', 'true'])('rejects string reply_all=%s without sending', async reply_all => {
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    const result = await run('gmail_reply', { message_id: 'id', body: 'hi', account: primary, reply_all });
    expect(result.isError).toBe(true);
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it('does not use a fallback binary from a handler retained after opt-out', async () => {
    const search = createCliToolHandlers(GMAIL_MANIFEST, gogDriver).get('gmail_search')!;
    vi.stubEnv('AFK_GOG_BIN', undefined);
    expect(await search({ query: 'hi' }, signal)).toMatchObject({ isError: true });
    expect(execFileAsync).not.toHaveBeenCalled();
  });
});
