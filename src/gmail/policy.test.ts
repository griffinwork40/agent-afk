import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  gmailEnabled, gmailSendEnabled, readGmailPolicy, resolveGmailAccount, saveGmailPolicy, type GmailPolicy,
} from './policy.js';

let dir: string;
let path: string;
vi.mock('../paths.js', () => ({ getGmailPolicyPath: () => path }));
const work = { email: 'work@example.org', alias: 'Job', access: 'read-send' } as const;
const home = { email: 'me+home@example.org', alias: 'Home', access: 'read-only' } as const;
const policy = { accounts: [home, work], defaultAccount: home.email };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gmail-policy-'));
  path = join(dir, 'policy.json');
  for (const name of ['AFK_GOG_BIN', 'AFK_GMAIL_ALLOW_SEND', 'AFK_GMAIL_NO_SEND', 'AFK_GMAIL_DEFAULT_ACCOUNT', 'AFK_GMAIL_ACCOUNTS']) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function expectClosed() {
  vi.stubEnv('AFK_GOG_BIN', 'gog');
  vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
  expect(readGmailPolicy).toThrow(/^Invalid or unreadable Gmail policy\.$/);
  expect(gmailEnabled()).toBe(false);
  expect(gmailSendEnabled()).toBe(false);
  expect(() => resolveGmailAccount(undefined, false)).toThrow();
  expect(() => resolveGmailAccount(work.email, true)).toThrow();
}

describe('Gmail policy storage', () => {
  it('atomically replaces the entire file and keeps it private', async () => {
    expect(readGmailPolicy()).toBeNull();
    await saveGmailPolicy(policy);
    expect(readGmailPolicy()).toEqual(policy);
    const before = statSync(path);
    await saveGmailPolicy({ accounts: [] });
    expect(readGmailPolicy()).toEqual({ accounts: [] });
    expect(readdirSync(dir)).toEqual(['policy.json']);
    if (process.getuid) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(path).ino).not.toBe(before.ino);
    }
  });

  it.each([
    null, {}, { ...policy, extra: 'secret' }, { accounts: [{ ...home, extra: true }] },
    { accounts: [{ ...home, alias: 'ALL' }] }, { accounts: [{ ...home, alias: '--secret' }] },
    { accounts: [{ ...home, alias: '' }] }, { accounts: [{ ...home, alias: 'a b' }] },
    { accounts: [{ ...work, email: '-secret@example.org' }] }, { accounts: [{ ...home, email: 'secret' }] },
    { accounts: [{ ...home, access: 'send' }] }, { accounts: [work, { ...home, alias: 'job' }] },
    { accounts: [work, { ...home, email: work.email.toUpperCase() }] },
    { ...policy, defaultAccount: 'secret@example.org' }, { ...policy, defaultAccount: 'Job' },
  ])('rejects invalid replacement and disk input #%#', async invalid => {
    await saveGmailPolicy(policy);
    await expect(saveGmailPolicy(invalid as GmailPolicy)).rejects.toThrow(/^Cannot save Gmail policy\./);
    expect(readGmailPolicy()).toEqual(policy);
    writeFileSync(path, JSON.stringify(invalid));
    expectClosed();
  });

  it('sanitizes malformed JSON and filesystem errors', async () => {
    writeFileSync(path, '{secret', { mode: 0o600 });
    expectClosed();
    path = join(dir, 'secret');
    mkdirSync(path);
    expectClosed();
    await expect(saveGmailPolicy(policy)).rejects.toThrow(/^Cannot save Gmail policy\./);
  });

  it.skipIf(!process.getuid)('rejects broad permissions and dangling links', async () => {
    await saveGmailPolicy(policy);
    chmodSync(path, 0o644);
    expectClosed();
    path = join(dir, 'link');
    symlinkSync(join(dir, 'missing'), path);
    expectClosed();
  });
});

describe('Gmail account selection', () => {
  it('resolves case-insensitive aliases, emails and email defaults with per-account send access', async () => {
    await saveGmailPolicy(policy);
    expect(gmailEnabled()).toBe(true);
    expect(gmailSendEnabled()).toBe(false);
    expect(resolveGmailAccount(undefined, false)).toEqual({ email: home.email, readOnly: true });
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    expect(gmailSendEnabled()).toBe(true);
    for (const key of ['jOB', work.email.toUpperCase()]) {
      expect(resolveGmailAccount(key, true)).toEqual({ email: work.email, readOnly: false });
    }
    expect(() => resolveGmailAccount(undefined, true)).toThrow(/read-only/);
    expect(() => resolveGmailAccount('home', true)).toThrow(/read-only/);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', home.email);
    expect(() => resolveGmailAccount('job', true)).toThrow(/allowlist/);
    expect(() => resolveGmailAccount('job', false)).toThrow(/allowlist/);
    expect(gmailSendEnabled()).toBe(false);
  });

  it('never falls back to legacy or implicit defaults with a file', async () => {
    vi.stubEnv('AFK_GOG_BIN', 'gog');
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', work.email);
    for (const accounts of [[home], []]) {
      await saveGmailPolicy({ accounts });
      expect(gmailEnabled()).toBe(accounts.length > 0);
      expect(gmailSendEnabled()).toBe(false);
      for (const input of [undefined, work.email, 'all', '--secret', '']) {
        expect(() => resolveGmailAccount(input, false)).toThrow();
        expect(() => resolveGmailAccount(input, true)).toThrow();
      }
    }
  });

  it('limits legacy ambient access to explicitly enabled unrestricted reads', () => {
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    vi.stubEnv('AFK_GOG_BIN', '  ');
    expect(gmailEnabled()).toBe(false);
    expect(gmailSendEnabled()).toBe(false);
    expect(() => resolveGmailAccount(undefined, false)).toThrow();
    vi.stubEnv('AFK_GOG_BIN', 'gog');
    expect(gmailEnabled()).toBe(true);
    expect(gmailSendEnabled()).toBe(true);
    expect(resolveGmailAccount(undefined, false)).toEqual({ readOnly: true });
    expect(() => resolveGmailAccount(undefined, true)).toThrow();
    for (const key of ['--secret@example.org', '', 'ALL', 'job', 'x@y.org\n']) {
      expect(() => resolveGmailAccount(key, false)).toThrow(/^Invalid Gmail account\.$/);
    }
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', ' , ');
    expect(gmailSendEnabled()).toBe(false);
    expect(() => resolveGmailAccount(undefined, false)).toThrow();
    expect(() => resolveGmailAccount(work.email, false)).toThrow();
  });

  it('supports explicit legacy email and restricted defaults', () => {
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    expect(resolveGmailAccount(work.email, true).email).toBe(work.email);
    vi.stubEnv('AFK_GMAIL_ACCOUNTS', `other@example.org, ${work.email.toUpperCase()}`);
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', home.email);
    expect(() => resolveGmailAccount(undefined, true)).toThrow(/allowlist/);
    expect(resolveGmailAccount(work.email, false).email).toBe(work.email);
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', work.email);
    expect(resolveGmailAccount(undefined, true).email).toBe(work.email);
  });

  it.each([true, false])('requires explicit opt-in and honors kill switch (legacy: %s)', async legacy => {
    if (legacy) vi.stubEnv('AFK_GOG_BIN', 'gog');
    else await saveGmailPolicy(policy);
    // Values that must NOT enable sending: unset and explicit-disable spellings
    for (const value of [undefined, '0', 'false', 'no', 'off']) {
      vi.stubEnv('AFK_GMAIL_ALLOW_SEND', value);
      vi.stubEnv('AFK_GMAIL_NO_SEND', undefined);
      expect(gmailSendEnabled()).toBe(false);
      expect(() => resolveGmailAccount(work.email, true)).toThrow(/AFK_GMAIL/);
      expect(resolveGmailAccount(work.email, false).readOnly).toBe(true);
    }
    // With a valid opt-in, the kill switch must still block sending
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    vi.stubEnv('AFK_GMAIL_NO_SEND', '1');
    expect(gmailSendEnabled()).toBe(false);
    expect(() => resolveGmailAccount(work.email, true)).toThrow(/AFK_GMAIL/);
    expect(resolveGmailAccount(work.email, false).readOnly).toBe(true);
  });

  it.each(['1', 'true', 'yes', 'on', 'TRUE', 'YES', 'ON'])(
    'AFK_GMAIL_NO_SEND=%s blocks sending regardless of AFK_GMAIL_ALLOW_SEND',
    async noSendValue => {
      await saveGmailPolicy(policy);
      vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
      vi.stubEnv('AFK_GMAIL_NO_SEND', noSendValue);
      expect(gmailSendEnabled()).toBe(false);
      expect(() => resolveGmailAccount(work.email, true)).toThrow(/AFK_GMAIL_NO_SEND/);
      // read-only access is still permitted
      expect(resolveGmailAccount(work.email, false).readOnly).toBe(true);
    },
  );

  it.each(['0', 'false', 'no', 'off', '', undefined])(
    'AFK_GMAIL_NO_SEND=%s does not block sending when AFK_GMAIL_ALLOW_SEND=1',
    async noSendValue => {
      await saveGmailPolicy(policy);
      vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
      vi.stubEnv('AFK_GMAIL_NO_SEND', noSendValue);
      expect(gmailSendEnabled()).toBe(true);
      expect(resolveGmailAccount(work.email, true)).toMatchObject({ email: work.email, readOnly: false });
    },
  );

  it.each(['true', 'yes', 'on', '1 ', 'TRUE', 'YES', 'ON'])(
    'AFK_GMAIL_ALLOW_SEND=%s does NOT enable sending (requires exact "1")',
    async allowValue => {
      await saveGmailPolicy(policy);
      vi.stubEnv('AFK_GMAIL_ALLOW_SEND', allowValue);
      expect(gmailSendEnabled()).toBe(false);
      expect(() => resolveGmailAccount(work.email, true)).toThrow(/AFK_GMAIL_ALLOW_SEND=1/);
      expect(resolveGmailAccount(work.email, false).readOnly).toBe(true);
    },
  );

  it('AFK_GMAIL_ALLOW_SEND=1 enables sending', async () => {
    await saveGmailPolicy(policy);
    vi.stubEnv('AFK_GMAIL_ALLOW_SEND', '1');
    expect(gmailSendEnabled()).toBe(true);
    expect(resolveGmailAccount(work.email, true)).toMatchObject({ email: work.email, readOnly: false });
  });
});
