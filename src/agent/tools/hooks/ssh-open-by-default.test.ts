/**
 * `~/.ssh` is open by default, for reads and writes, on every surface
 * (operator decision, 2026-12-30). It used to sit in both builtin denylists.
 *
 * Pins the default, the documented way to close it again, and that neighbouring
 * credential stores stayed protected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'os';
import { join, resolve } from 'path';

import { createBashRestrictionHook } from './bash-restriction-hook.js';
import { decidePathAccess } from '../handlers/path-policy.js';
import { _resetReadDenylistCacheForTests, isReadDenied } from '../handlers/read-denylist.js';
import {
  _resetWriteDenylistCacheForTests,
  assertNotDenylisted,
  getUnresolvedWriteDenylist,
} from '../handlers/write-denylist.js';
import type { GrantManager } from '../grant-manager.js';
import type { PreToolUseContext } from '../../hooks.js';

const repo = resolve('/tmp/repo');
const grantManager: GrantManager = {
  addReadRoot: () => {},
  addWriteRoot: () => {},
  revokeRoot: () => {},
  getGrants: () => ({ resolveBase: repo, readRoots: [repo], writeRoots: [repo] }),
};
const hook = createBashRestrictionHook();
const decide = (command: string, nonInteractive: boolean): string | undefined => {
  const context: PreToolUseContext = {
    event: 'PreToolUse', toolName: 'bash', input: { command }, grantManager, nonInteractive,
  };
  return hook(context).decision;
};

const SSH = join(homedir(), '.ssh');
const FILES = ['id_ed25519', 'github_key', 'id_ed25519.pub', 'config', 'known_hosts', 'authorized_keys', 'keys/work'];
const COMMANDS = [
  'ls -la ~/.ssh',
  'cat ~/.ssh/id_ed25519',
  'ssh -i ~/.ssh/id_ed25519 user@host uptime',
  'ssh-add ~/.ssh/id_ed25519',
  'ssh-keygen -t ed25519 -f ~/.ssh/new_key',
  'ssh-copy-id -i $HOME/.ssh/id_ed25519.pub user@host',
  'chmod 600 ~/.ssh/id_ed25519',
  'ssh-keyscan host >> ~/.ssh/known_hosts',
  'printf "Host x" >> ~/.ssh/config',
];
const SURFACES = [['interactive', false], ['headless', true]] as const;

function setDenylists(value: string): void {
  vi.stubEnv('AFK_READ_DENYLIST', value);
  vi.stubEnv('AFK_WRITE_DENYLIST', value);
  _resetReadDenylistCacheForTests();
  _resetWriteDenylistCacheForTests();
}

afterEach(() => {
  vi.unstubAllEnvs();
  _resetReadDenylistCacheForTests();
  _resetWriteDenylistCacheForTests();
});

describe('~/.ssh is open by default', () => {
  it.each(FILES)('typed tools may read and write ~/.ssh/%s', (name) => {
    const target = join(SSH, name);
    expect(isReadDenied(target).denied).toBe(false);
    expect(() => assertNotDenylisted(target)).not.toThrow();
    expect(decidePathAccess(target, 'read').kind).toBe('allow');
    expect(decidePathAccess(target, 'write').kind).toBe('allow');
  });

  it('the bash sandbox write floor does not list it', () => {
    expect(getUnresolvedWriteDenylist()).not.toContain(SSH);
  });

  describe.each(SURFACES)('bash, %s', (_label, nonInteractive) => {
    it.each(COMMANDS)('allows %s', (command) => {
      expect(decide(command, nonInteractive)).not.toBe('block');
    });

    it('still blocks the neighbouring credential stores', () => {
      for (const p of ['~/.aws/credentials', '~/.gnupg/secring.gpg', '~/.afk/config/afk.env']) {
        expect(decide(`cat ${p}`, nonInteractive)).toBe('block');
      }
      expect(decide('cat ~/.ssh/config ~/.aws/credentials', nonInteractive)).toBe('block');
    });
  });
});

describe('AFK_READ_DENYLIST / AFK_WRITE_DENYLIST = ~/.ssh closes it again', () => {
  it.each(FILES)('typed tools refuse ~/.ssh/%s', (name) => {
    setDenylists('~/.ssh');
    expect(isReadDenied(join(SSH, name)).denied).toBe(true);
    expect(() => assertNotDenylisted(join(SSH, name))).toThrow(/protected path/);
  });

  it.each(SURFACES)('bash refuses it, %s', (_label, nonInteractive) => {
    setDenylists('~/.ssh');
    for (const command of COMMANDS) expect(decide(command, nonInteractive)).toBe('block');
  });
});
