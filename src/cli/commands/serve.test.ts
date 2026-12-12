/**
 * Tests for src/cli/commands/serve.ts
 *
 * Exercises:
 *   1. AFK_BASH_SANDBOX is set to 'workspace-write' when unset
 *   2. AFK_BASH_SANDBOX is preserved when already set by the operator
 *   3. --token is required (commander throws when absent, via .exitOverride())
 *
 * Contract: heavy runtime dependencies (SessionOwner, startWebServer) are
 * mocked; the test stays in-process and needs no real filesystem or network.
 * serve.ts reads AFK_BASH_SANDBOX via env.AFK_BASH_SANDBOX (mocked here) and
 * writes it back via process.env directly (Node global, not via env.ts).
 * We observe that write by swapping process.env to a copy in beforeEach and
 * restoring after — the same pattern used by bash-sandbox.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// ---------------------------------------------------------------------------
// env mock — controls what serve.ts sees when it reads env.AFK_BASH_SANDBOX
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-var
var _sandboxValue: string | undefined = undefined;

vi.mock('../../config/env.js', () => ({
  get env() { return { AFK_BASH_SANDBOX: _sandboxValue }; },
}));

// ---------------------------------------------------------------------------
// SessionOwner mock — must be a proper class (arrow fn is not constructable)
// ---------------------------------------------------------------------------

vi.mock('../../web-server/session-owner.js', () => {
  class SessionOwner {
    closeAll = vi.fn().mockResolvedValue(undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(_opts: any) {}
  }
  return { SessionOwner };
});

// ---------------------------------------------------------------------------
// startWebServer — rejects early so the action exits before the infinite hold
// ---------------------------------------------------------------------------

const mockStartWebServer = vi.fn();

vi.mock('../../web-server/server.js', () => ({
  startWebServer: (...args: unknown[]) => mockStartWebServer(...args),
}));

vi.mock('../web-options.js', () => ({
  resolveWebPort: (v: string) => parseInt(v, 10) || 8080,
  resolveWebHost: (v: string) => v ?? '0.0.0.0',
  resolveWebToken: (v: string) => ({ token: v, explicit: true }),
}));

vi.mock('../config.js', () => ({
  loadConfig: vi.fn().mockReturnValue({ model: 'claude-haiku' }),
}));

vi.mock('../palette.js', () => ({
  palette: { success: (s: string) => s, warning: (s: string) => s, meta: (s: string) => s },
}));

vi.mock('../errors/index.js', () => ({
  handleCommandError: vi.fn((err: unknown) => { throw err; }),
}));

// ---------------------------------------------------------------------------
// Import under test
// ---------------------------------------------------------------------------

import { registerServeCommand } from './serve.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProgram(): Command {
  return new Command().exitOverride();
}

// ---------------------------------------------------------------------------
// AFK_BASH_SANDBOX behaviour
// ---------------------------------------------------------------------------

describe('registerServeCommand — AFK_BASH_SANDBOX', () => {
  // History: bash-sandbox.test.ts uses the same OLD_ENV swap pattern to avoid
  // permanent process.env mutation leaking between test files.
  const OLD_ENV = process.env; // audit-env-access: allow — test env isolation

  beforeEach(() => {
    process.env = { ...OLD_ENV }; // audit-env-access: allow — test env isolation
    mockStartWebServer.mockRejectedValue(new Error('__stop_early__'));
  });

  afterEach(() => {
    process.env = OLD_ENV; // audit-env-access: allow — test env isolation
  });

  it('sets AFK_BASH_SANDBOX=workspace-write when not already set', async () => {
    _sandboxValue = undefined;
    delete process.env['AFK_BASH_SANDBOX']; // audit-env-access: allow — test env isolation

    const program = makeProgram();
    registerServeCommand(program);

    await expect(
      program.parseAsync(['node', 'afk', 'serve', '--token', 'tok']),
    ).rejects.toThrow('__stop_early__');

    expect(process.env['AFK_BASH_SANDBOX']).toBe('workspace-write'); // audit-env-access: allow — test env isolation
  });

  it('preserves AFK_BASH_SANDBOX when already set by the operator', async () => {
    _sandboxValue = 'custom-policy';
    process.env['AFK_BASH_SANDBOX'] = 'custom-policy'; // audit-env-access: allow — test env isolation

    const program = makeProgram();
    registerServeCommand(program);

    await expect(
      program.parseAsync(['node', 'afk', 'serve', '--token', 'tok']),
    ).rejects.toThrow('__stop_early__');

    expect(process.env['AFK_BASH_SANDBOX']).toBe('custom-policy'); // audit-env-access: allow — test env isolation
  });
});

// ---------------------------------------------------------------------------
// --token required
// ---------------------------------------------------------------------------

describe('registerServeCommand — --token required', () => {
  it('exits (throws CommanderError) when --token is not supplied', () => {
    const program = makeProgram();
    registerServeCommand(program);
    expect(() => program.parse(['node', 'afk', 'serve'])).toThrow();
  });
});
