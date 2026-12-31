/**
 * Write-hole regression for the bash-restriction hook.
 *
 * The exact-file carve-outs (`~/.afk/config/mcp.json`,
 * `~/.afk/config/schedules.json`) were scrubbed from the scanned command
 * REGARDLESS of what the command did with them, so writes (MCP server or
 * daemon task planting) returned allow on interactive surfaces. The scrub is now gated on
 * `isProvablyReadOnly`. Every command here is spelled with `~/` / `$HOME/`
 * so the suite is portable (no platform gate — POSIX guard R4).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { resolve } from 'path';

import { createBashRestrictionHook } from './bash-restriction-hook.js';
import { isProvablyReadOnly } from './bash-restriction-hook.readonly-gate.js';
import { _resetReadDenylistCacheForTests } from '../handlers/read-denylist.js';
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

function ctx(command: string): PreToolUseContext {
  return { event: 'PreToolUse', toolName: 'bash', input: { command }, grantManager: mockGrants() };
}

const hook = createBashRestrictionHook();
const decide = (cmd: string): string | undefined => hook(ctx(cmd)).decision;

afterEach(() => {
  delete process.env['AFK_READ_DENYLIST'];
  _resetReadDenylistCacheForTests();
});

describe('carve-out write hole — every probe blocks (interactive surface)', () => {
  const probes = [
    // Commands from the original probe, retargeted at the AFK carve-outs.
    `sed -i '' 's/a/b/' ~/.afk/config/mcp.json`,
    'cp /tmp/x ~/.afk/config/mcp.json',
    'tee -a ~/.afk/config/mcp.json < /tmp/x',
    // Every redirection form.
    'echo x > ~/.afk/config/mcp.json',
    'echo x >| ~/.afk/config/mcp.json',
    'echo x &> ~/.afk/config/mcp.json',
    'echo x 1> ~/.afk/config/mcp.json',
    'cat ~/.afk/config/mcp.json 1>~/.afk/config/schedules.json',
    'cat <> ~/.afk/config/mcp.json',
    'cat /tmp/x>~/.afk/config/mcp.json',
    // Write-capable "readers" deliberately left off the allowlist.
    'mv /tmp/x ~/.afk/config/schedules.json',
    'install /tmp/x ~/.afk/config/mcp.json',
    'ln -sf /tmp/x ~/.afk/config/mcp.json',
    'dd if=/tmp/x of=~/.afk/config/mcp.json',
    'truncate -s0 ~/.afk/config/schedules.json',
    `sed -n 'w /tmp/out' ~/.afk/config/mcp.json`,
    `sed '1w ~/.afk/config/mcp.json' /tmp/x`,
    `awk '{print > "/tmp/o"}' ~/.afk/config/mcp.json`,
    'sort -o ~/.afk/config/schedules.json /tmp/x',
    'uniq /tmp/x ~/.afk/config/schedules.json',
    `rg --pre 'sh -c' x ~/.afk/config/mcp.json`,
    'less ~/.afk/config/mcp.json',
    'more ~/.afk/config/mcp.json',
    // Chaining, background, substitution, env prefix, wrappers.
    'cat ~/.afk/config/mcp.json; touch /tmp/x',
    'cat ~/.afk/config/mcp.json && rm -f /tmp/x',
    'cat ~/.afk/config/mcp.json || true',
    'cat ~/.afk/config/mcp.json & echo x',
    'cat ~/.afk/config/mcp.json\ntouch ~/.afk/config/mcp.json',
    'cat $(echo ~/.afk/config/mcp.json)',
    'cat `echo ~/.afk/config/mcp.json`',
    'cat <(cat ~/.afk/config/mcp.json)',
    'diff ~/.afk/config/mcp.json <(echo x)',
    'LC_ALL=C cat ~/.afk/config/mcp.json',
    'env cat ~/.afk/config/mcp.json',
    'xargs cat ~/.afk/config/mcp.json',
    'cat $X ~/.afk/config/mcp.json',
    // Interpreter one-liners never get the read-only carve-out.
    `python -c "open('$HOME/.afk/config/mcp.json','a').write('x')"`,
    `python3 -c "print(open('$HOME/.afk/config/schedules.json').read())"`,
    `node -e "require('fs').appendFileSync('$HOME/.afk/config/mcp.json','x')"`,
    // The AFK config carve-outs share the class (mcp.json/schedules.json = exec).
    `echo '{"mcpServers":{"x":{"command":"sh"}}}' > ~/.afk/config/mcp.json`,
    'tee ~/.afk/config/schedules.json < /tmp/x',
    'cp /tmp/x $HOME/.afk/config/mcp.json',
    `sed -i 's/a/b/' ~/.afk/config/schedules.json`,
  ];
  it.each(probes)('blocks %s', (cmd) => {
    expect(decide(cmd)).toBe('block');
  });
});

describe('carve-out read-only shapes stay allowed', () => {
  it.each([
    'cat ~/.afk/config/mcp.json',
    'cat "$HOME/.afk/config/schedules.json"',
    'cat "~/.afk/config/mcp.json" 2>/dev/null',
    'grep -i host ~/.afk/config/mcp.json | head -5',
    'wc -l ~/.afk/config/schedules.json',
    'cat ~/.afk/config/mcp.json',
    'head -n 20 ~/.afk/config/schedules.json',
    'ls -l ~/.afk/config/mcp.json ~/.afk/config/schedules.json',
  ])('allows %s', (cmd) => {
    expect(decide(cmd)).not.toBe('block');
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
