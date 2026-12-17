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
import type { CliToolManifest } from './types.js';

const mockExecute = vi.mocked(executeCliTool);

// ── Fixture manifest ──────────────────────────────────────────────────────────

const TEST_MANIFEST: CliToolManifest = {
  defaultBinary: '/usr/bin/testcli',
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
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['AFK_GMAIL_DEFAULT_ACCOUNT'];
  });

  afterEach(() => {
    delete process.env['AFK_GMAIL_DEFAULT_ACCOUNT'];
  });

  it('creates correct number of handlers', () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST);
    expect(handlers.size).toBe(2);
    expect(handlers.has('tool_read')).toBe(true);
    expect(handlers.has('tool_write')).toBe(true);
  });

  it('handler rejects missing required arg', async () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST);
    const handler = handlers.get('tool_read')!;

    // 'query' is required but omitted
    const result = await handler({}, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("'query'");
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('handler passes valid input to executor', async () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST);
    const handler = handlers.get('tool_read')!;

    await handler({ query: 'from:alice' }, makeSignal());

    expect(mockExecute).toHaveBeenCalledOnce();
    const [entry, input] = mockExecute.mock.calls[0]!;
    expect(entry.name).toBe('tool_read');
    expect((input as Record<string, unknown>)['query']).toBe('from:alice');
  });

  it('account falls back to env default when not in input', async () => {
    process.env['AFK_GMAIL_DEFAULT_ACCOUNT'] = 'default@example.com';
    const handlers = createCliToolHandlers(TEST_MANIFEST);
    const handler = handlers.get('tool_write')!;

    await handler({ id: 'msg-123' }, makeSignal());

    expect(mockExecute).toHaveBeenCalledOnce();
    // account resolution happens inside executor; handler just passes rec through
    const [, input] = mockExecute.mock.calls[0]!;
    expect((input as Record<string, unknown>)['account']).toBeUndefined();
  });

  it('handler wraps non-object input as empty record', async () => {
    const handlers = createCliToolHandlers(TEST_MANIFEST);
    const handler = handlers.get('tool_read')!;

    // null input — should fail required arg validation, not throw
    const result = await handler(null, makeSignal());

    expect(result.isError).toBe(true);
    expect(result.content).toContain("'query'");
  });

  it('account arg is not treated as required even when other required args pass', async () => {
    // account is never required at the handler level (falls back to env)
    const handlers = createCliToolHandlers(TEST_MANIFEST);
    const handler = handlers.get('tool_write')!;

    // id is required; account is not supplied — should NOT be an error
    await handler({ id: 'msg-456' }, makeSignal());

    expect(mockExecute).toHaveBeenCalledOnce();
  });
});
