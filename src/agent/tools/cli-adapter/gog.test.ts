import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileAsync } from '../../../utils/exec-file.js';
import { GMAIL_MANIFEST } from './manifests/gmail.js';
import { executeCliTool } from './executor.js';

vi.mock('node:fs/promises', () => ({ access: vi.fn() }));
vi.mock('../../../utils/exec-file.js', () => ({ execFileAsync: vi.fn() }));

const binary = resolve('test-gog');
const primary = 'primary@example.test';
const other = 'other@example.test';
const signal = new AbortController().signal;

function entry(name: string) {
  return GMAIL_MANIFEST.entries.find(e => e.name === name)!;
}

describe('gog policy and argument routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('AFK_GOG_BIN', binary);
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', primary);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', `${primary}, ${other}`);
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', undefined);
    vi.stubEnv('AFK_GMAIL_NO_SEND', undefined);
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: '[]', stderr: '' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, other])('checks the resolved account and keeps positional values after -- (%s)', async account => {
    const query = 'from:alice --account=not-a-flag; $(echo hi)';
    const result = await executeCliTool(entry('gmail_search'), { query, account, max_results: 2 }, signal);
    expect(result.isError).toBeFalsy();
    expect(execFileAsync).toHaveBeenCalledWith(binary, expect.arrayContaining([
      '--account', account ?? primary, '--', query,
    ]), expect.objectContaining({ signal }));
  });

  it.each([undefined, 'denied@example.test'])('fails closed for missing or denied default (%s)', async account => {
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', account);
    expect(await executeCliTool(entry('gmail_read'), { message_id: 'id' }, signal)).toMatchObject({ isError: true });
    expect(access).not.toHaveBeenCalled();
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it.each(['gmail_send', 'gmail_reply', 'gmail_forward'])('denies %s by default and honors the kill switch', async name => {
    const input = name === 'gmail_send' ? { to: other, body: 'body', subject: 'subject' }
      : { message_id: 'id', account: primary, ...(name === 'gmail_reply' ? { body: 'body' } : { to: other }) };
    expect(await executeCliTool(entry(name), input, signal)).toMatchObject({ isError: true, content: expect.stringContaining('AFK_GMAIL_ALLOW_SEND') });
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    expect(await executeCliTool(entry(name), input, signal)).toMatchObject({ isError: true, content: expect.stringContaining('AFK_GMAIL_NO_SEND') });
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'reply'], [false, 'reply'], [true, 'reply-all'],
  ])('routes reply_all=%s to the correct subcommand', async (reply_all, cmd) => {
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    await executeCliTool(entry('gmail_reply'), { message_id: 'id', body: 'hi', account: primary, reply_all }, signal);
    expect(execFileAsync).toHaveBeenCalledWith(binary, expect.arrayContaining(['gmail', cmd]), expect.anything());
  });

  it('does not spawn when binary is missing', async () => {
    vi.mocked(access).mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    expect(await executeCliTool(entry('gmail_search'), { query: 'hi' }, signal)).toMatchObject({ isError: true });
    expect(execFileAsync).not.toHaveBeenCalled();
  });
});
