/**
 * Tests that `runPreDispatchGates` normalizes `path`→`file_path` on
 * `read_file` and `extract_document` BEFORE PreToolUse hooks run.
 *
 * Uses `SessionToolDispatcher` (same pattern as denial-circuit-breaker.test.ts)
 * so the full gate chain is exercised without constructing `PreDispatchGateDeps`
 * by hand. The hook captures the `input` it receives and asserts that it always
 * sees `file_path`, never `path`.
 */

import { describe, expect, it } from 'vitest';
import { SessionToolDispatcher } from './dispatcher.js';
import { builtinToolSchemas } from './schemas.js';
import { createHookRegistry } from '../hook-registry.js';
import type { HookContext } from '../hooks.js';
import type { ToolHandler } from './types.js';

/** Stub handler that always succeeds — content doesn't matter for these tests. */
function stubHandler(): ToolHandler {
  return async () => ({ content: 'ok' });
}

/**
 * Build a dispatcher wired with a capturing PreToolUse hook. The hook records
 * every `input` it sees for `toolName` and returns `{}` (allow). After the
 * dispatcher runs, inspect `captured` to assert the normalised key.
 */
function makeCapturingDispatcher(toolName: string): {
  dispatcher: SessionToolDispatcher;
  captured: Array<Record<string, unknown>>;
} {
  const captured: Array<Record<string, unknown>> = [];
  const registry = createHookRegistry();
  registry.register('PreToolUse', async (ctx: HookContext) => {
    if (ctx.event === 'PreToolUse' && ctx.toolName === toolName) {
      captured.push({ ...(ctx.input as Record<string, unknown>) });
    }
    return {};
  });

  const dispatcher = new SessionToolDispatcher({
    handlers: new Map<string, ToolHandler>([
      ['read_file', stubHandler()],
      ['extract_document', stubHandler()],
    ]),
    schemas: [...builtinToolSchemas],
    permissions: { allowedTools: ['read_file', 'extract_document'] },
    hookRegistry: registry,
  });

  return { dispatcher, captured };
}

function makeCall(name: string, input: Record<string, unknown>) {
  return {
    id: `${name}-1`,
    name,
    input,
    signal: new AbortController().signal,
  };
}

describe('path→file_path alias normalization before PreToolUse hooks', () => {
  it('read_file: hook receives file_path (not path) when model sends path alias', async () => {
    const { dispatcher, captured } = makeCapturingDispatcher('read_file');

    // Dispatch with the path alias — the model's mis-keyed call.
    await dispatcher.execute(makeCall('read_file', { path: '/tmp/test.txt' }));

    expect(captured).toHaveLength(1);
    // The hook must see the canonical key.
    expect(captured[0]).toHaveProperty('file_path', '/tmp/test.txt');
    // The alias key must have been removed.
    expect(captured[0]).not.toHaveProperty('path');
  });

  it('read_file: hook receives file_path unchanged when model sends canonical key', async () => {
    const { dispatcher, captured } = makeCapturingDispatcher('read_file');

    await dispatcher.execute(makeCall('read_file', { file_path: '/tmp/canonical.txt' }));

    expect(captured).toHaveLength(1);
    expect(captured[0]).toHaveProperty('file_path', '/tmp/canonical.txt');
    expect(captured[0]).not.toHaveProperty('path');
  });

  it('read_file: file_path wins when both keys present (no silent clobber)', async () => {
    const { dispatcher, captured } = makeCapturingDispatcher('read_file');

    await dispatcher.execute(
      makeCall('read_file', { file_path: '/tmp/winner.txt', path: '/tmp/loser.txt' }),
    );

    expect(captured).toHaveLength(1);
    // file_path wins — path alias is NOT promoted over an existing file_path.
    expect(captured[0]).toHaveProperty('file_path', '/tmp/winner.txt');
  });

  it('extract_document: hook receives file_path when model sends path alias', async () => {
    const { dispatcher, captured } = makeCapturingDispatcher('extract_document');

    await dispatcher.execute(makeCall('extract_document', { path: '/tmp/doc.docx' }));

    expect(captured).toHaveLength(1);
    expect(captured[0]).toHaveProperty('file_path', '/tmp/doc.docx');
    expect(captured[0]).not.toHaveProperty('path');
  });
});
