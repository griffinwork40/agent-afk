import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkGmail, gmailChildEnv } from './health.js';

// No subprocesses, including for inventory. Model promisified execFile.
const mock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => { throw new Error('unexpected spawn'); }, {
    [Symbol.for('nodejs.util.promisify.custom')]: mock,
  }),
}));

const bin = 'mock-gog';
const email = 'reader@example.org';
const scope = 'https://www.googleapis.com/auth/gmail.';
const identity = { isPrimary: true, sendAsEmail: email };
const version = 'v0.31.0 (abc123 2026-01-02T03:04:05Z)';
const auth = { email, client: 'default', services: ['gmail'], auth: 'oauth', scopes: [scope + 'readonly'] };
const client = { client: 'default', path: 'SECRET', default: true, client_secret_in_keyring: true };

function output(value: unknown) {
  mock.mockResolvedValueOnce({ stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
}
function inventory(accounts: unknown[] = [auth], clients: unknown[] = [client]) {
  output(version);
  output({ clients });
  output({ accounts });
}
function commands(): string[][] {
  return mock.mock.calls.map(call => call[1]);
}

afterEach(() => {
  mock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Gmail inventory', () => {
  it('keeps local inventory separate from token or API checks', async () => {
    inventory([auth, { email: 'second@example.org', services: ['gmail'] }, {
      email: 'third@example.org', auth: 'oauth', error: 'keyring locked SECRET', hint: 'SECRET',
    }]);
    const result = await checkGmail(bin);
    expect(result).toMatchObject({ installed: true, gogVersion: version, oauthClient: true, accounts: [
      { email, hasGmail: true, scopes: auth.scopes, valid: null, verified: false, canSend: false },
      { hasGmail: true, scopes: [], valid: null, verified: false, canSend: false },
      { reason: 'keyring-locked', valid: false, verified: false, canSend: false },
    ] });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(commands()).toEqual([
      ['--version'], ['auth', 'credentials', 'list', '--json', '--no-input'], ['auth', 'list', '--json', '--no-input'],
    ]);
  });

  it('recognizes exact send grants, not aliases or substrings', async () => {
    const scopes = [scope + 'modify', scope + 'compose', scope + 'send', 'https://mail.google.com/',
      scope + 'readonly', scope + 'settings.basic', 'not-gmail.send', 'https://mail.google.com/example'];
    inventory(scopes.map((grant, i) => ({ email: `user${i}@example.org`, scopes: [grant] })));
    const { accounts } = await checkGmail(bin);
    expect(accounts.map(a => a.canSend)).toEqual([true, true, true, true, false, false, false, false]);
    expect(accounts.map(a => a.hasGmail)).toEqual([true, true, true, true, true, true, false, false]);
  });

  it('does not confuse a domain-only client with stored credentials', async () => {
    inventory([], [{ client: 'work', domains: ['example.org'], default: false }]);
    expect(await checkGmail(bin)).toMatchObject({ installed: true, accounts: [], oauthClient: false });
    inventory([], []);
    expect(await checkGmail(bin)).toMatchObject({ accounts: [], oauthClient: false });
  });

  it('reports partial inventory without upgrading unknown validity', async () => {
    output('v0.49.0');
    mock.mockRejectedValueOnce({ stderr: 'unknown flag --no-input SECRET' });
    output([auth]);
    expect(await checkGmail(bin)).toMatchObject({
      installed: true, oauthClient: null, reason: 'gog-incompatible', accounts: [{ valid: null, verified: false }],
    });
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('never recovers accounts from malformed output or failure payloads', async () => {
    output(version);
    output({ wrong: [] });
    output({ accounts: [auth], error: 'SECRET' });
    expect(await checkGmail(bin, [email])).toEqual({
      installed: true, gogVersion: version, oauthClient: null, reason: 'invalid-response', accounts: [],
    });
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('stops before auth if the binary is missing or incompatible', async () => {
    const missing = { installed: false, accounts: [], oauthClient: null, reason: 'gog-not-found' };
    expect(await checkGmail('')).toEqual(missing);
    mock.mockRejectedValueOnce({ code: 'ENOENT' });
    expect(await checkGmail(bin)).toEqual(missing);
    output('other program SECRET');
    expect(await checkGmail(bin)).toEqual({ ...missing, reason: 'gog-incompatible' });
    expect(commands()).toEqual([['--version'], ['--version']]);
  });

  it('removes ambient identity overrides without changing the parent', () => {
    const names = ['GOG_ACCESS_TOKEN', 'GOG_AUTH_MODE', 'GOG_ACCOUNT', 'GOG_CLIENT', 'GOG_GOOGLE_API_BASE_URL'];
    for (const name of names) vi.stubEnv(name, 'fake');
    vi.stubEnv('GOG_HOME', 'fake');
    const env = gmailChildEnv();
    for (const name of names) expect(env[name]).toBeUndefined();
    expect(env['GOG_HOME']).toBe('fake');
  });
});

describe('selected mailbox verification', () => {
  it('checks only the named primary, then read access, allowing an empty mailbox', async () => {
    inventory([auth, { ...auth, email: 'other@example.org' }]);
    output([{ sendAsEmail: 'alias@example.org', isDefault: true }, { ...identity, sendAsEmail: email.toUpperCase() }]);
    output([]);
    const result = await checkGmail(bin, [email.toUpperCase(), email, 'unknown@example.org']);
    expect(result.accounts).toMatchObject([
      { email, verified: true, valid: true, hasGmail: true, canSend: false },
      { verified: false, valid: null },
    ]);
    const prefix = ['--account', email, '--readonly', '--gmail-no-send', 'gmail'];
    expect(commands().slice(3)).toEqual([
      [...prefix, 'settings', 'sendas', 'list', '--results-only', '--select', 'sendAsEmail,isPrimary', '--json', '--no-input'],
      [...prefix, 'search', 'in:anywhere', '--max', '1', '--results-only', '--select', 'id', '--json', '--no-input'],
    ]);
    for (const [binary, , options] of mock.mock.calls) {
      expect(binary).toBe(bin);
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(10_000);
      expect(options.maxBuffer).toBeLessThanOrEqual(1024 * 1024);
    }
  });

  it('never includes probe contents or IDs in the result', async () => {
    inventory([{ email, scopes: [scope + 'send', scope + 'readonly'] }]);
    output({ sendAs: [{ ...identity, signature: 'SECRET' }] });
    output({ threads: [{ id: 'SECRET', subject: 'SECRET' }], nextPageToken: 'SECRET' });
    const result = await checkGmail(bin, [email]);
    expect(result.accounts).toMatchObject([{ verified: true, canSend: true }]);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it.each([
    { sendAs: [] }, { sendAs: [{ sendAsEmail: email, isDefault: true }] },
    { sendAs: [{ sendAsEmail: email }, { ...identity, sendAsEmail: 'other@example.org' }] },
    { sendAs: [identity, identity] },
  ])('stops before search without a unique matching primary: %j', async value => {
    inventory();
    output(value);
    expect((await checkGmail(bin, [email])).accounts).toMatchObject([
      { valid: false, verified: false, reason: 'account-mismatch' },
    ]);
    expect(mock).toHaveBeenCalledTimes(4);
  });

  it.each(['SECRET', '{}', 'null', '{"threads":null}', '{"threads":[],"error":"SECRET"}', '[{}]'])(
    'does not treat malformed search output %s as success', async value => {
      inventory();
      output([identity]);
      output(value);
      expect((await checkGmail(bin, [email])).accounts).toMatchObject([
        { valid: false, verified: false, reason: 'invalid-response' },
      ]);
    },
  );

  it('isolates probe failures and never retries without guard flags', async () => {
    const other = 'other@example.org';
    inventory([{ ...auth, valid: true }, { ...auth, email: other }]);
    mock.mockRejectedValueOnce({ stderr: 'unknown flag --readonly SECRET' });
    output([{ ...identity, sendAsEmail: other }]);
    mock.mockRejectedValueOnce({ killed: true, stdout: '[]' });
    const result = await checkGmail(bin, [email, other]);
    expect(result.accounts).toMatchObject([
      { reason: 'gog-incompatible', verified: false, valid: false },
      { reason: 'timeout', verified: false, valid: false },
    ]);
    expect(mock).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('does not merge scopes across clients or promote known failures', async () => {
    inventory([auth, { ...auth, email: email.toUpperCase(), client: 'other', scopes: [scope + 'send'] },
      { email: 'bad@example.org', valid: false, error: 'invalid_grant' }]);
    const result = await checkGmail(bin, [email, 'bad@example.org']);
    expect(result.accounts).toMatchObject([
      { reason: 'ambiguous-account', canSend: false }, { reason: 'ambiguous-account', canSend: false },
      { reason: 'token-revoked', verified: false, valid: false },
    ]);
    expect(mock).toHaveBeenCalledTimes(3);
  });
});
