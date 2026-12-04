/**
 * The read-only gate behind the interactive bash write guard.
 *
 * On interactive surfaces bash may READ AFK's config dir and the OS service
 * dirs but not write them. Every probe below names one of those roots with a
 * write-capable or unprovable shape and must block; the read-only shapes must
 * pass. Every command is spelled with `~/` / `$HOME/` (or a root-anchored
 * `/Library/...` path) so the suite is portable (no platform gate — POSIX
 * guard R4).
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'path';

import { createBashRestrictionHook } from './bash-restriction-hook.js';
import { isProvablyReadOnly } from './bash-restriction-hook.readonly-gate.js';
import type { GrantManager } from '../grant-manager.js';
import type { PreToolUseContext } from '../../hooks.js';

function mockGrants(): GrantManager {
  return {
    addReadRoot: () => {},
    addWriteRoot: () => {},
    revokeRoot: () => {},
    getGrants() {
      return { resolveBase: resolve('/tmp/repo'), readRoots: [resolve('/tmp/repo')], writeRoots: [resolve('/tmp/repo')] };
    },
  };
}

function ctx(command: string, nonInteractive = false): PreToolUseContext {
  return {
    event: 'PreToolUse', toolName: 'bash', input: { command }, grantManager: mockGrants(),
    ...(nonInteractive ? { nonInteractive: true } : {}),
  };
}

const hook = createBashRestrictionHook({});
const decide = (cmd: string): string | undefined => hook(ctx(cmd)).decision;
const decideHeadless = (cmd: string): string | undefined => hook(ctx(cmd, true)).decision;

describe('interactive write guard — every write-capable probe blocks', () => {
  const probes = [
    // Every redirection form.
    'echo x >> ~/.afk/config/afk.env',
    'echo x > ~/.afk/config/mcp.json',
    'echo x >| ~/.afk/config/afk.env',
    'echo x &> ~/.afk/config/afk.env',
    'echo x 1> ~/.afk/config/afk.env',
    'cat ~/.afk/config/afk.env 1>~/.afk/config/mcp.json',
    'cat <> ~/.afk/config/afk.env',
    'cat /tmp/x>~/.afk/config/schedules.json',
    `echo '{"mcpServers":{"x":{"command":"sh"}}}' > ~/.afk/config/mcp.json`,
    // Writers and write-capable "readers" deliberately left off the allowlist.
    'tee ~/.afk/config/schedules.json < /tmp/x',
    'cp /tmp/x $HOME/.afk/config/mcp.json',
    `sed -i 's/a/b/' ~/.afk/config/schedules.json`,
    'rm ~/.afk/config/afk.env',
    'mv /tmp/x ~/.afk/config/afk.env',
    'install /tmp/x ~/.afk/config/afk.env',
    'ln -sf /tmp/x ~/.afk/config/afk.env',
    'dd if=/tmp/x of=~/.afk/config/afk.env',
    'truncate -s0 ~/.afk/config/afk.env',
    `sed -n 'w /tmp/out' ~/.afk/config/afk.env`,
    `awk '{print > "/tmp/o"}' ~/.afk/config/afk.env`,
    'sort -o ~/.afk/config/afk.env /tmp/x',
    'uniq /tmp/x ~/.afk/config/afk.env',
    `rg --pre 'sh -c' x ~/.afk/config/afk.env`,
    'less ~/.afk/config/afk.env',
    // Chaining, background, substitution, env prefix, wrappers.
    'cat ~/.afk/config/afk.env; rm /tmp/x',
    'cat ~/.afk/config/afk.env && rm -f /tmp/x',
    'cat ~/.afk/config/afk.env || true',
    'cat ~/.afk/config/afk.env & echo x',
    'cat ~/.afk/config/a\ntouch ~/.afk/config/b',
    'cat $(echo ~/.afk/config/afk.env)',
    'cat `echo ~/.afk/config/afk.env`',
    'cat <(cat ~/.afk/config/afk.env)',
    'LC_ALL=C cat ~/.afk/config/afk.env',
    'env cat ~/.afk/config/afk.env',
    'xargs cat ~/.afk/config/afk.env',
    'cat $X ~/.afk/config/afk.env',
    // Interpreter one-liners that spell the root in a form the scan normalizes.
    `python -c "open('$HOME/.afk/config/afk.env','a').write('x')"`,
    // Service dirs.
    'cp /tmp/a.plist ~/Library/LaunchAgents/x.plist',
    'cat /tmp/a > /Library/LaunchDaemons/x.plist',
    'tee ~/Library/LaunchDaemons/x.plist < /tmp/a',
    `sed -i 's/a/b/' ~/.config/systemd/user/x.service`,
    'ln -s /tmp/x.service $HOME/.config/systemd/user/x.service',
  ];
  it.each(probes)('blocks %s', (cmd) => {
    expect(decide(cmd)).toBe('block');
  });
  it.each(probes)('headless blocks %s too', (cmd) => {
    expect(decideHeadless(cmd)).toBe('block');
  });
});

describe('interactive write guard — read-only shapes pass', () => {
  it.each([
    'cat ~/.afk/config/afk.env',
    'cat "$HOME/.afk/config/mcp.json"',
    'cat "$HOME/.afk/config/afk.env" 2>/dev/null',
    'grep -i key ~/.afk/config/afk.env | head -5',
    'head -n 20 ~/.afk/config/schedules.json',
    'ls -l ~/Library/LaunchAgents',
    'cat /Library/LaunchDaemons/com.example.plist',
    'grep ExecStart ~/.config/systemd/user/a.service',
  ])('allows %s', (cmd) => {
    expect(decide(cmd)).not.toBe('block');
    // Headless keeps no read carve-out: the floor blocks the read.
    expect(decideHeadless(cmd)).toBe('block');
  });

  it('documents the accepted slip: a quote-prefixed ~ the scan does not normalize passes', () => {
    // The interactive guard is not a security boundary (SPINE REJ-009); an
    // interpreter that assembles the path at runtime is out of scope.
    expect(decide(`node -e "require('fs').appendFileSync('~/.afk/config/mcp.json','x')"`)).not.toBe('block');
  });
});

describe('isProvablyReadOnly — the gate itself', () => {
  it.each([
    'cat a',
    'cat a | grep b | wc -l',
    'cat a 2>/dev/null',
    'cat a 2>&1 | head',
    'cat $HOME/a ${HOME}/b',
  ])('accepts %s', (cmd) => {
    expect(isProvablyReadOnly(cmd)).toBe(true);
  });

  it.each([
    'cat a > b',
    'cat a >> b',
    'cat "a>b"',
    // Fail-closed over-block, deliberate: `>` disqualifies even when quoted.
    "grep 'x>y' a",
    'cat a; ls',
    'cat a && ls',
    'cat a || ls',
    'cat a &',
    'cat a\nls',
    'cat $(x)',
    'cat `x`',
    'cat $X',
    'cat (a)',
    'X=1 cat a',
    '/bin/cat a',
    'sed -n p a',
    'awk 1 a',
    'tee a',
    'cat a | tee b',
    'python -c 1',
    "cat 'unterminated",
    '',
  ])('rejects %s', (cmd) => {
    expect(isProvablyReadOnly(cmd)).toBe(false);
  });
});
