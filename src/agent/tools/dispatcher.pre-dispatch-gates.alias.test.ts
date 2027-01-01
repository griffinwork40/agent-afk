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

  it('read_file: normalization does not mutate the original input object (#5902)', async () => {
    const { dispatcher } = makeCapturingDispatcher('read_file');

    const originalInput = { path: '/tmp/original.txt' };
    const call = makeCall('read_file', originalInput);
    await dispatcher.execute(call);

    // The original object passed as input must be unchanged.
    expect(originalInput).toHaveProperty('path', '/tmp/original.txt');
    expect(originalInput).not.toHaveProperty('file_path');
  });
});

describe('path→file_path alias normalization — executeBatch', () => {
  it('both calls in a batch receive file_path after alias normalization', async () => {
    const capturedRead: Array<Record<string, unknown>> = [];
    const capturedExtract: Array<Record<string, unknown>> = [];

    const registry = createHookRegistry();
    registry.register('PreToolUse', async (ctx: HookContext) => {
      if (ctx.event !== 'PreToolUse') return {};
      if (ctx.toolName === 'read_file') {
        capturedRead.push({ ...(ctx.input as Record<string, unknown>) });
      }
      if (ctx.toolName === 'extract_document') {
        capturedExtract.push({ ...(ctx.input as Record<string, unknown>) });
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

    const readInput = { path: '/tmp/batch-read.txt' };
    const extractInput = { path: '/tmp/batch-doc.docx' };
    const calls = [
      { id: 'read-batch-1', name: 'read_file', input: readInput, signal: new AbortController().signal },
      { id: 'extract-batch-1', name: 'extract_document', input: extractInput, signal: new AbortController().signal },
    ];

    await dispatcher.executeBatch!(calls, () => {});

    expect(capturedRead).toHaveLength(1);
    expect(capturedRead[0]).toHaveProperty('file_path', '/tmp/batch-read.txt');
    expect(capturedRead[0]).not.toHaveProperty('path');

    expect(capturedExtract).toHaveLength(1);
    expect(capturedExtract[0]).toHaveProperty('file_path', '/tmp/batch-doc.docx');
    expect(capturedExtract[0]).not.toHaveProperty('path');

    // The original input objects must not have been mutated (#5902).
    expect(readInput).toHaveProperty('path', '/tmp/batch-read.txt');
    expect(readInput).not.toHaveProperty('file_path');
    expect(extractInput).toHaveProperty('path', '/tmp/batch-doc.docx');
    expect(extractInput).not.toHaveProperty('file_path');
  });
});
