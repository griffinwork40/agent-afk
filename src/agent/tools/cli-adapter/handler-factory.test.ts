/**
 * Tests for the CLI-adapter handler factory.
 *
 * @module agent/tools/cli-adapter/handler-factory.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./executor.js', () => ({
  executeCliTool: vi.fn().mockResolvedValue({ content: '[]', isError: false }),
}));

import { createCliToolHandlers } from './handler-factory.js';
import { executeCliTool } from './executor.js';
import type { CliDriver, CliToolManifest } from './types.js';

const mockExecute = vi.mocked(executeCliTool);

// ── Fixture manifest ──────────────────────────────────────────────────────────

const driver: CliDriver = {
  isEnabled: () => true,
  resolveBinary: () => 'testcli',
  buildArgs: () => ({ argv: [] }),
  parseOutput: stdout => stdout,
};
const TEST_MANIFEST: CliToolManifest = {
  entries: [
    {
      name: 'tool_read',
      description: 'A read tool',
      cmd: ['read'],
      risk: 'read',
      forcedFlags: ['--json'],
      args: {
        query: { type: 'string', required: true, positional: true },
        account: { type: 'string', required: false },
        limit: { type: 'number', required: false, flag: '--limit' },
      },
    },
    {
      name: 'tool_write',
      description: 'A write tool',
      cmd: ['write'],
      risk: 'write',
      forcedFlags: ['--json'],
      args: {
        id: { type: 'string', required: true, flag: '--id' },
        account: { type: 'string', required: false },
      },
    },
  ],
};

function makeSignal(): AbortSignal {
  return new AbortController().signal;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('createCliToolHandlers', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => vi.unstubAllEnvs());

  it('creates correct number of handlers', () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST, driver);
    expect(handlers.size).toBe(2);
    expect(handlers.has('tool_read')).toBe(true);
    expect(handlers.has('tool_write')).toBe(true);
  });

  it('handler rejects missing required arg', async () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST, driver);
    const handler = handlers.get('tool_read')!;

    // 'query' is required but omitted
    const result = await handler({}, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("'query'");
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('handler passes valid input to executor', async () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST, driver);
    const handler = handlers.get('tool_read')!;

    await handler({ query: 'from:alice' }, makeSignal());

    expect(mockExecute).toHaveBeenCalledOnce();
    const [boundDriver, entry, input] = mockExecute.mock.calls[0]!;
    expect(boundDriver).toBe(driver);
    expect(entry.name).toBe('tool_read');
    expect((input as Record<string, unknown>)['query']).toBe('from:alice');
  });

  it('does not inject a Gmail default into the input', async () => {
    vi.stubEnv('AFK_GMAIL_DEFAULT_ACCOUNT', 'default@example.com');
    const handlers = createCliToolHandlers(TEST_MANIFEST, driver);
    const handler = handlers.get('tool_write')!;

    await handler({ id: 'msg-123' }, makeSignal());

    expect(mockExecute).toHaveBeenCalledOnce();
    const [, , input] = mockExecute.mock.calls[0]!;
    expect((input as Record<string, unknown>)['account']).toBeUndefined();
  });

  it('handler wraps non-object input as empty record', async () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST, driver);
    const handler = handlers.get('tool_read')!;

    // null input — should fail required arg validation, not throw
    const result = await handler(null, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("'query'");
  });

  it('honors a required account like any other argument', async () => {
    const entry = TEST_MANIFEST.entries[1]!;
    const handlers = createCliToolHandlers({
      ...TEST_MANIFEST,
      entries: [{ ...entry, args: { account: { type: 'string', required: true, flag: '--user' } } }],
    }, driver);
    const result = await handlers.get('tool_write')!({}, makeSignal());
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining("'account'") });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('allows optional arguments to be omitted', async () => {
    // The manifest explicitly marks account as optional.
    const handlers = createCliToolHandlers(TEST_MANIFEST, driver);
    const handler = handlers.get('tool_write')!;

    // id is required; account is not supplied — should NOT be an error
    await handler({ id: 'msg-456' }, makeSignal());

    expect(mockExecute).toHaveBeenCalledOnce();
  });
});
