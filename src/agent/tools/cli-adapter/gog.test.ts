import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access } from 'node:fs/promises';
import { execFileAsync } from '../../../utils/exec-file.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';
import { gogDriver } from './drivers/gog.js';
import { createCliToolHandlers } from './handler-factory.js';

vi.mock('node:fs/promises', () => ({ access: vi.fn() }));
vi.mock('../../../utils/exec-file.js', () => ({ execFileAsync: vi.fn() }));

const primary = 'primary@example.test';
const other = 'other@example.test';
const signal = new AbortController().signal;
function run(name: string, input: Record<string, unknown>) {
  return createCliToolHandlers(GMAIL_MANIFEST, gogDriver).get(name)!(input, signal);
}

describe('gog policy and argument routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AFK_GOG_BIN', 'test-gog');
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', primary);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', `${primary}, ${other}`);
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', undefined);
    vi.stubEnv('AFK_GMAIL_NO_SEND', undefined);
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: '[]', stderr: '' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, other])('checks the resolved account and keeps positional values after -- (%s)', async account => {
    const query = '--account=not-a-flag; $(echo hi)';
    const result = await run('gmail_search', { query, account, max_results: 2 });
    expect(result).toMatchObject({ content: '[]', exitCode: 0, truncated: false });
    expect(execFileAsync).toHaveBeenCalledWith('test-gog', [
      'gmail', 'search', '--json', '--results-only', '--wrap-untrusted', '--no-input', '--dry-run',
      '--account', account ?? primary, '--max', '2', '--', query,
    ], expect.objectContaining({ signal }));
  });

  it.each([undefined, 'denied@example.test'])('fails closed for missing or denied default (%s)', async account => {
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', account);
    expect(await run('gmail_read', { message_id: 'id' })).toMatchObject({ isError: true });
    expect(access).not.toHaveBeenCalled();
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it.each(['gmail_send', 'gmail_reply', 'gmail_forward'])('denies %s by default and honors the kill switch', async name => {
    const input = { message_id: 'id', to: other, body: 'body', subject: 'subject' };
    expect(await run(name, input)).toMatchObject({ isError: true, content: expect.stringContaining('AFK_GMAIL_ALLOW_SEND') });
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    expect(await run(name, input)).toMatchObject({ isError: true, content: expect.stringContaining('AFK_GMAIL_NO_SEND') });
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'reply'], [false, 'reply'], ['false', 'reply'], [true, 'reply-all'], ['true', 'reply-all'],
  ])('routes reply_all=%s without passing a reply flag', async (reply_all, cmd) => {
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    await run('gmail_reply', { message_id: 'id', body: 'hi', reply_all });
    expect(execFileAsync).toHaveBeenCalledWith('test-gog', [
      'gmail', cmd, '--json', '--no-input', '--dry-run', '--account', primary, '--body', 'hi', '--', 'id',
    ], expect.anything());
  });

  it('does not use a fallback binary from a handler retained after opt-out', async () => {
    const search = createCliToolHandlers(GMAIL_MANIFEST, gogDriver).get('gmail_search')!;
    vi.stubEnv('AFK_GOG_BIN', undefined);
    expect(await search({ query: 'hi' }, signal)).toMatchObject({ isError: true });
    expect(execFileAsync).not.toHaveBeenCalled();
  });
});
