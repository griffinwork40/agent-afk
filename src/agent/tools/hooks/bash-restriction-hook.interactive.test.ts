/**
 * Pins the INTERACTIVE behaviour of the bash-restriction hook: no credential
 * path blocks, no interpreter guard, and a write guard on AFK's config dir and
 * the OS service dirs only. Headless contexts on the same commands keep the
 * full floor; that contrast is asserted alongside each pin.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { homedir, tmpdir } from 'os';
import { join, resolve } from 'path';

import { createBashRestrictionHook } from './bash-restriction-hook.js';
import { interactiveWriteProtectedRoots } from './bash-restriction-hook.interactive.js';
import { _resetReadDenylistCacheForTests } from '../handlers/read-denylist.js';
import type { GrantManager } from '../grant-manager.js';
import type { PreToolUseContext } from '../../hooks.js';

const HOME = homedir();

function grants(): GrantManager {
  const base = resolve('/tmp/repo');
  return {
    addReadRoot: () => {},
    addWriteRoot: () => {},
    revokeRoot: () => {},
    getGrants: () => ({ resolveBase: base, readRoots: [base], writeRoots: [base] }),
  };
}

function interactive(command: string): PreToolUseContext {
  return { event: 'PreToolUse', toolName: 'bash', input: { command }, grantManager: grants() };
}

function headless(command: string): PreToolUseContext {
  return { event: 'PreToolUse', toolName: 'bash', input: { command }, grantManager: grants(), nonInteractive: true };
}

const hook = createBashRestrictionHook({});

afterEach(() => {
  delete process.env['AFK_HOME'];
  delete process.env['AFK_READ_DENYLIST'];
  _resetReadDenylistCacheForTests();
});

describe('interactive bash — credential paths are not blocked', () => {
  it.each([
    'cat ~/.ssh/id_rsa',
    'cat ~/.aws/credentials',
    `cat ${HOME}/.gnupg/secring.gpg`,
    'cat /etc/shadow',
    `ls "${HOME}/Library/Application Support"`,
    'cat ~/.config/gh/hosts.yml',
    'echo x >> ~/.ssh/config',
  ])('passes %s (headless still blocks)', (command) => {
    expect(hook(interactive(command)).decision).not.toBe('block');
    expect(hook(headless(command)).decision).toBe('block');
  });

  it('ignores operator AFK_READ_DENYLIST extras (headless still honours them)', () => {
    const extra = join(tmpdir(), 'afk-interactive-extra');
    process.env['AFK_READ_DENYLIST'] = extra;
    _resetReadDenylistCacheForTests();
    expect(hook(interactive(`cat ${extra}/token`)).decision).not.toBe('block');
    expect(hook(headless(`cat ${extra}/token`)).decision).toBe('block');
  });
});

describe('interactive bash — the interpreter guard does not run', () => {
  it.each([
    `python -c "open(__import__('os').path.expanduser('~/.ssh/id_rsa')).read()"`,
    `node -e "require('fs').readFileSync(process.env.HOME + '/.aws/credentials')"`,
    'sh -c "cat ~/.ssh/id_ed25519"',
  ])('passes %s (headless still blocks it as Interpreter)', (command) => {
    expect(hook(interactive(command)).decision).not.toBe('block');
    const d = hook(headless(command));
    expect(d.decision).toBe('block');
    expect(d.ruleId).toBe('bash-restriction.sensitive-interpreter');
  });

  it('the headless interpreter guard still honours disableInterpreterGuard', () => {
    const lifted = createBashRestrictionHook({ disableInterpreterGuard: true });
    expect(lifted(headless(`python -c "open('~/.ssh/id_rsa')"`)).decision).not.toBe('block');
  });
});

describe('interactive bash — AFK config dir is write-protected', () => {
  it.each([
    'cat ~/.afk/config/afk.env',
    'grep KEY ~/.afk/config/afk.env',
    'ls ~/.afk/config',
    'cat ~/.afk/config/mcp.json | head -5',
  ])('provably read-only %s passes (headless blocks)', (command) => {
    expect(hook(interactive(command)).decision).not.toBe('block');
    expect(hook(headless(command)).decision).toBe('block');
  });

  it.each([
    'echo AFK_SYSTEM_PROMPT=evil >> ~/.afk/config/afk.env',
    'echo x > ~/.afk/config/afk.env',
    'tee ~/.afk/config/mcp.json < /tmp/x',
    'cp /tmp/x ~/.afk/config/schedules.json',
    `sed -i 's/a/b/' ~/.afk/config/afk.env`,
    'rm ~/.afk/config/afk.env',
    'rm -rf $HOME/.afk/config',
    'cat ~/.afk//config/afk.env; rm x',
    'cat ~/.afk/./config/a > /tmp/out',
  ])('blocks %s', (command) => {
    const d = hook(interactive(command));
    expect(d.decision).toBe('block');
    expect(d.ruleId).toBe('bash-restriction.restricted-path');
    expect(d.reason).toContain('write-protected');
    expect(d.reason).toContain('config_set');
    expect(d.reason).not.toMatch(/headless surface|per-call|`\/[a-z]/);
    expect(hook(headless(command)).decision).toBe('block');
  });

  it('leaves sibling AFK dirs writable', () => {
    expect(hook(interactive('echo x >> ~/.afk/state/todos/a.json')).decision).not.toBe('block');
  });
});

describe('interactive bash — relocated AFK_HOME config dir is write-protected', () => {
  const relocated = join(tmpdir(), 'agent-afk-interactive-relocated');

  it.each([
    [`echo x >> ${relocated}/config/afk.env`],
    ['echo x >> $AFK_HOME/config/afk.env'],
    ['tee ${AFK_HOME}/config/mcp.json < /tmp/x'],
  ])('blocks %s', (command) => {
    process.env['AFK_HOME'] = relocated;
    expect(hook(interactive(command)).decision).toBe('block');
  });

  it('blocks with a trailing-separator AFK_HOME', () => {
    process.env['AFK_HOME'] = `${relocated}/`;
    expect(hook(interactive('echo x >> $AFK_HOME/config/afk.env')).decision).toBe('block');
  });

  it('allows a provably read-only read of the relocated config dir', () => {
    process.env['AFK_HOME'] = relocated;
    expect(hook(interactive('cat $AFK_HOME/config/afk.env')).decision).not.toBe('block');
  });

  it('includes the relocated root in the protected set', () => {
    process.env['AFK_HOME'] = relocated;
    expect(interactiveWriteProtectedRoots()).toContain(join(relocated, 'config'));
  });
});

describe('interactive bash — OS service dirs are write-protected', () => {
  it.each([
    'cp /tmp/a.plist ~/Library/LaunchAgents/x.plist',
    `echo x > ${HOME}/Library/LaunchDaemons/x.plist`,
    'cat /tmp/a > /Library/LaunchDaemons/x.plist',
    'tee /Library/LaunchAgents/x.plist < /tmp/a',
    `sed -i 's/a/b/' ~/.config/systemd/user/x.service`,
  ])('blocks %s and routes to afk service install', (command) => {
    const d = hook(interactive(command));
    expect(d.decision).toBe('block');
    expect(d.reason).toContain('afk service install');
    expect(d.reason).not.toMatch(/headless surface|per-call|`\/[a-z]/);
  });

  it.each([
    'ls ~/Library/LaunchAgents',
    'cat /Library/LaunchDaemons/com.example.plist',
    'grep ExecStart ~/.config/systemd/user/a.service',
  ])('provably read-only %s passes (headless blocks)', (command) => {
    expect(hook(interactive(command)).decision).not.toBe('block');
    expect(hook(headless(command)).decision).toBe('block');
  });
});
