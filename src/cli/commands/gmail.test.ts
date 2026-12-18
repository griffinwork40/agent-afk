/** Exercise Commander with no real config, network, auth, browser or subprocess. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkGmail, type GmailAccount } from '../../gmail/health.js';
import { installGog } from '../../gmail/install.js';
import {
  gmailEnabled, gmailSendEnabled, readGmailPolicy, resolveGmailAccount, saveGmailPolicy,
  type GmailPolicy,
} from '../../gmail/policy.js';
import { upsertEnvVar } from '../auth-wizard.js';
import { registerGmailCommand } from './gmail.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
vi.mock('../../paths.js', () => ({
  getGogBinPath: () => '/managed/gog', getEnvConfigPath: () => '/mock/afk.env',
}));
vi.mock('../../gmail/health.js', () => ({ checkGmail: vi.fn(), gmailChildEnv: () => ({ HOME: '/mock' }) }));
vi.mock('../../gmail/install.js', () => ({ installGog: vi.fn() }));
vi.mock('../../gmail/policy.js', () => ({
  readGmailPolicy: vi.fn(), saveGmailPolicy: vi.fn(), resolveGmailAccount: vi.fn(),
  gmailEnabled: vi.fn(), gmailSendEnabled: vi.fn(),
}));
vi.mock('../auth-wizard.js', () => ({ upsertEnvVar: vi.fn() }));

const alice = 'alice@example.com';
const bob = 'bob@example.com';
const policy: GmailPolicy = {
  accounts: [{ email: alice, alias: 'work', access: 'read-send' }], defaultAccount: alice,
};
const sendJson = JSON.stringify(policy);
const onlyRead = sendJson.replace('read-send', 'read-only');
const account: GmailAccount = {
  email: alice, hasGmail: true, canSend: true, valid: true, verified: true, scopes: ['https://mail.google.com/'],
};
const inventory = { installed: true, gogVersion: 'v0.31.0', oauthClient: true, accounts: [account] };
const secret = new Error('sensitive-access-token');
const originalExit = process.exitCode;

async function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerGmailCommand(program);
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    await program.parseAsync(['node', 'afk', 'gmail', ...args]);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).toHaveBeenCalledTimes(1);
    const raw = String(stdout.mock.calls[0]?.[0]);
    expect(raw).not.toContain(secret.message);
    expect(raw.endsWith('\n')).toBe(true);
    return JSON.parse(raw);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readGmailPolicy).mockReturnValue(null);
  vi.mocked(gmailEnabled).mockReturnValue(true);
  vi.mocked(gmailSendEnabled).mockReturnValue(true);
  vi.mocked(resolveGmailAccount).mockImplementation(email => ({ email, readOnly: false }));
  vi.mocked(checkGmail).mockResolvedValue(inventory);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = originalExit;
});

describe('inventory and targeted verification', () => {
  it('keeps missing-install diagnostics and never probes unselected accounts', async () => {
    vi.mocked(checkGmail).mockResolvedValue({ installed: false, reason: 'gog-not-found', accounts: [], oauthClient: null });
    expect(await run('check')).toMatchObject({ installed: false, reason: 'gog-not-found', accounts: [], policy: null });
    expect(checkGmail).toHaveBeenCalledWith('/managed/gog', []);
  });

  it('checks selected policy only; combines capabilities with runtime permissions', async () => {
    vi.mocked(readGmailPolicy).mockReturnValue(policy);
    vi.mocked(checkGmail).mockResolvedValue({ ...inventory, accounts: [account, {
      ...account, email: bob, verified: false, valid: null,
    }] });
    expect(await run('check')).toMatchObject({
      installed: true, oauthClient: true, gogVersion: inventory.gogVersion, policy, policyInvalid: false,
      enabled: true, sendEnabled: true, accounts: [
        { email: alice, effectiveAccess: 'read-send' }, { email: bob, valid: null, effectiveAccess: 'disabled' },
      ],
    });
    expect(checkGmail).toHaveBeenCalledWith('/managed/gog', [alice]);
    vi.mocked(resolveGmailAccount).mockImplementation((email, send) => {
      if (send) throw secret;
      return { email, readOnly: true };
    });
    expect((await run('check')).accounts[0].effectiveAccess).toBe('read-only');
    vi.mocked(resolveGmailAccount).mockImplementation(() => { throw secret; });
    expect((await run('check')).accounts[0].effectiveAccess).toBe('disabled');
    expect(checkGmail).toHaveBeenLastCalledWith('/managed/gog', []);
  });

  it('verifies explicit legacy emails only and never falls through an invalid or empty policy', async () => {
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', bob);
    await run('check');
    expect(checkGmail).toHaveBeenLastCalledWith('/managed/gog', [bob]);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', `${alice}, ${alice},bad`);
    await run('check');
    expect(checkGmail).toHaveBeenLastCalledWith('/managed/gog', [alice]);
    vi.mocked(readGmailPolicy).mockReturnValueOnce({ accounts: [] });
    await run('check');
    expect(checkGmail).toHaveBeenLastCalledWith('/managed/gog', []);
    vi.mocked(readGmailPolicy).mockImplementationOnce(() => { throw secret; });
    expect(await run('check')).toMatchObject({ policyInvalid: true, enabled: false, sendEnabled: false });
    expect(checkGmail).toHaveBeenLastCalledWith('/managed/gog', []);
  });

  it('can verify a new account and never chooses another account as fallback', async () => {
    expect(await run('verify', alice)).toEqual({ ok: true, account });
    expect(checkGmail).toHaveBeenCalledWith('/managed/gog', [alice]);
    expect(await run('verify', bob)).toEqual({ ok: false, reason: 'verification-failed' });
    expect(checkGmail).toHaveBeenLastCalledWith('/managed/gog', [bob]);
    expect(saveGmailPolicy).not.toHaveBeenCalled();
  });

  it('does not leak failed probe details or accept malformed input', async () => {
    expect(await run('verify', secret.message)).toMatchObject({ ok: false });
    expect(checkGmail).not.toHaveBeenCalled();
    vi.mocked(checkGmail).mockRejectedValue(secret);
    expect(await run('verify', alice)).toMatchObject({ ok: false });
    expect(await run('check')).toMatchObject({ ok: false });
  });
});

describe('complete policy replacement', () => {
  it('persists only verified selection before opening the send gate; warns about env restrictions', async () => {
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', bob);
    expect(await run('configure', sendJson, '--allow-send')).toMatchObject({
      ok: true, warnings: expect.arrayContaining([expect.stringContaining('AFK_GMAIL_ACCOUNTS')]),
    });
    expect(checkGmail).toHaveBeenCalledWith('/managed/gog', [alice]);
    expect(saveGmailPolicy).toHaveBeenCalledWith(policy);
    expect(saveGmailPolicy).toHaveBeenCalledBefore(vi.mocked(upsertEnvVar));
    expect(upsertEnvVar).toHaveBeenCalledExactlyOnceWith('/mock/afk.env', 'AFK_GMAIL_ALLOW_SEND', '1');
  });

  it('requires fresh explicit consent even with a globally enabled legacy setting; honors NO_SEND', async () => {
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    expect(await run('configure', sendJson)).toEqual({ ok: false, reason: 'allow-send-required' });
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    expect(await run('configure', sendJson, '--allow-send')).toEqual({ ok: false, reason: 'no-send' });
    expect(checkGmail).not.toHaveBeenCalled();
    expect(saveGmailPolicy).not.toHaveBeenCalled();
    expect(upsertEnvVar).not.toHaveBeenCalled();
  });

  it.each([
    'not-json', 'null', '{}', '{"accounts":{},"defaultAccount":null}', sendJson.replace('read-send', 'full'),
    onlyRead.replace('work', 'all'), JSON.stringify({ ...policy, defaultAccount: bob }),
    JSON.stringify({ accounts: [...policy.accounts, ...policy.accounts] }),
  ])(
    'rejects malformed selections before checking: %s', async json => {
      expect(await run('configure', json)).toEqual({ ok: false, reason: 'invalid-policy' });
      expect(checkGmail).not.toHaveBeenCalled();
      expect(saveGmailPolicy).not.toHaveBeenCalled();
    },
  );

  it.each([{ verified: false }, { valid: null }, { valid: false }, { hasGmail: false }, { canSend: false }, { email: bob }])(
    'requires every requested capability: %j', async patch => {
      vi.mocked(checkGmail).mockResolvedValue({ ...inventory, accounts: [{ ...account, ...patch }] });
      expect(await run('configure', sendJson, '--allow-send')).toMatchObject({ ok: false });
      expect(saveGmailPolicy).not.toHaveBeenCalled();
      expect(upsertEnvVar).not.toHaveBeenCalled();
    },
  );

  it('rejects a mixed selection if one account is missing', async () => {
    const accounts = [...policy.accounts, { email: bob, alias: 'home', access: 'read-only' }];
    expect(await run('configure', JSON.stringify({ accounts }), '--allow-send')).toMatchObject({ ok: false, email: bob });
    expect(checkGmail).toHaveBeenCalledWith('/managed/gog', [alice, bob]);
    expect(saveGmailPolicy).not.toHaveBeenCalled();
    expect(upsertEnvVar).not.toHaveBeenCalled();
  });

  it('can remove accounts or disable everything offline without widening send', async () => {
    vi.mocked(readGmailPolicy).mockReturnValue(policy);
    expect(await run('configure', onlyRead, '--allow-send')).toMatchObject({ ok: true });
    expect(saveGmailPolicy).toHaveBeenCalledWith(JSON.parse(onlyRead));
    vi.mocked(checkGmail).mockRejectedValue(secret);
    expect(await run('configure', '{"accounts":[]}')).toMatchObject({ ok: true });
    expect(checkGmail).toHaveBeenCalledTimes(1);
    expect(saveGmailPolicy).toHaveBeenLastCalledWith({ accounts: [] });
    expect(upsertEnvVar).not.toHaveBeenCalled();
  });

  it('does not widen legacy send on failed save, distinguishes partial persistence', async () => {
    vi.mocked(saveGmailPolicy).mockRejectedValueOnce(secret);
    expect(await run('configure', sendJson, '--allow-send')).toMatchObject({ ok: false });
    expect(upsertEnvVar).not.toHaveBeenCalled();
    vi.mocked(upsertEnvVar).mockImplementation(() => { throw secret; });
    expect(await run('configure', sendJson, '--allow-send')).toMatchObject({ ok: false, policySaved: true });
  });
});

describe('legacy commands', () => {
  it('writes legacy settings only without policy', async () => {
    expect(await run('set-default', alice)).toEqual({ ok: true, path: '/mock/afk.env' });
    expect(upsertEnvVar).toHaveBeenCalledWith('/mock/afk.env', 'AFK_GMAIL_DEFAULT_ACCOUNT', alice);
    for (const emails of [[alice, bob], [`${alice},${bob}`]]) {
      expect(await run('set-accounts', ...emails)).toMatchObject({ ok: true });
      expect(upsertEnvVar).toHaveBeenCalledWith('/mock/afk.env', 'AFK_GMAIL_ACCOUNTS', `${alice},${bob}`);
    }
  });

  it.each(['set-default', 'set-accounts'])('blocks invalid emails and ignored writes: %s', async command => {
    for (const value of ['@', '@bad', 'bad@', 'a@@b', 'foo@@bar', 'foo@bar@', 'bad', `${alice}\nAFK_GMAIL_ALLOW_SEND=1`]) {
      expect(await run(command, value)).toMatchObject({ ok: false, reason: 'invalid-email' });
    }
    vi.mocked(readGmailPolicy).mockReturnValue({ accounts: [] });
    expect(await run(command, alice)).toEqual({ ok: false, reason: 'policy-configured-use-configure' });
    vi.mocked(readGmailPolicy).mockImplementation(() => { throw secret; });
    expect(await run(command, alice)).toMatchObject({ ok: false });
    expect(upsertEnvVar).not.toHaveBeenCalled();
  });
});

describe('managed install and terminal-only auth', () => {
  it('requires --yes and never leaks installer errors', async () => {
    expect(await run('install')).toMatchObject({ ok: false });
    expect(installGog).not.toHaveBeenCalled();
    vi.mocked(installGog).mockResolvedValueOnce('/managed/gog').mockRejectedValueOnce(secret);
    expect(await run('install', '--yes')).toEqual({ ok: true, path: '/managed/gog' });
    expect(await run('install', '--yes')).toEqual({ ok: false, reason: 'install-failed' });
  });

  function terminal(isTTY: boolean) {
    vi.stubGlobal('process', Object.create(process, {
      stdin: { value: { isTTY } },
      stdout: { value: { isTTY, write: vi.fn() } },
      stderr: { value: { isTTY, write: vi.fn() } },
    }));
  }
  afterEach(() => vi.unstubAllGlobals());

  it('rejects both commands outside a terminal', async () => {
    terminal(false);
    expect(await run('import-client', '/tmp/client.json')).toMatchObject({ reason: 'terminal-required' });
    expect(await run('authorize', alice)).toMatchObject({ reason: 'terminal-required' });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('passes only a file path or least-scope browser arguments, never changes AFK access', async () => {
    terminal(true);
    vi.mocked(spawnSync).mockReturnValue({ status: 0 } as ReturnType<typeof spawnSync>);
    const opts = expect.objectContaining({ stdio: 'ignore', shell: false, env: { HOME: '/mock' } });
    expect(await run('import-client', '/tmp/client file.json')).toEqual({ ok: true });
    expect(spawnSync).toHaveBeenLastCalledWith('/managed/gog', ['auth', 'credentials', 'set', resolve('/tmp/client file.json'), '--no-input'], opts);
    expect(await run('authorize', alice)).toEqual({ ok: true });
    const args = ['auth', 'add', alice, '--services', 'gmail', '--gmail-scope=readonly', '--force-consent'];
    expect(spawnSync).toHaveBeenLastCalledWith('/managed/gog', [...args, '--no-input'], opts);
    expect(await run('authorize', alice, '--allow-send')).toEqual({ ok: true });
    expect(spawnSync).toHaveBeenLastCalledWith('/managed/gog', [
      ...args, '--extra-scopes=https://www.googleapis.com/auth/gmail.send', '--no-input',
    ], opts);
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    expect(await run('authorize', alice, '--allow-send')).toMatchObject({ ok: false });
    expect(spawnSync).toHaveBeenCalledTimes(3);
    expect(upsertEnvVar).not.toHaveBeenCalled();
    expect(saveGmailPolicy).not.toHaveBeenCalled();
  });

  it('suppresses even failed auth output', async () => {
    terminal(true);
    vi.mocked(spawnSync).mockImplementation(() => { throw secret; });
    expect(await run('import-client', secret.message)).toEqual({ ok: false, reason: 'auth-failed' });
    expect(process.exitCode).toBe(2);
  });
});
