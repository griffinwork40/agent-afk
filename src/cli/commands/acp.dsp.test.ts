/**
 * `afk acp --dangerously-skip-permissions`: the flag threads permissionMode
 * through AcpServerOptions → HandlerOptions → AcpSessionOptions, overriding
 * the hardcoded 'bypassPermissions' default in buildAcpSession.
 *
 * @module cli/commands/acp.dsp.test
 */
import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./acp.server.js', () => ({
  runAcpServer: vi.fn(async () => undefined),
  exitAfterServer: vi.fn(async () => undefined),
}));

import { runAcpServer } from './acp.server.js';
import { registerAcpCommand } from './acp.js';

function program(): Command {
  const cmd = new Command().exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
  registerAcpCommand(cmd);
  cmd.commands[0]!.exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
  return cmd;
}

beforeEach(() => { vi.clearAllMocks(); });

describe('--dangerously-skip-permissions on afk acp', () => {
  it('passes permissionMode bypassPermissions when flag is set', async () => {
    await program().parseAsync(['node', 'afk', 'acp', '--dangerously-skip-permissions']);
    expect(vi.mocked(runAcpServer).mock.calls[0]![0]).toMatchObject({
      permissionMode: 'bypassPermissions',
    });
  });

  it('omits permissionMode when flag is absent', async () => {
    await program().parseAsync(['node', 'afk', 'acp']);
    const opts = vi.mocked(runAcpServer).mock.calls[0]![0];
    expect(opts).not.toHaveProperty('permissionMode');
  });

  it('combines correctly with --max-turns', async () => {
    await program().parseAsync(['node', 'afk', 'acp', '--dangerously-skip-permissions', '--max-turns', '5']);
    const opts = vi.mocked(runAcpServer).mock.calls[0]![0];
    expect(opts).toMatchObject({ permissionMode: 'bypassPermissions', maxTurns: 5 });
  });
});
