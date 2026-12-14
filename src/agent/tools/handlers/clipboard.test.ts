/**
 * Tests for the clipboard_write handler.
 *
 * All clipboard I/O is injected via factory seams —
 * no real clipboard utilities are spawned.
 *
 * @module agent/tools/handlers/clipboard.test
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createClipboardWriteHandler,
  type ClipboardWriteFn,
} from './clipboard.js';

const SIGNAL = new AbortController().signal;

// ── clipboard_write tests ─────────────────────────────────────────────────────

describe('clipboard_write handler', () => {
  it('returns success when writeFn succeeds', async () => {
    const writeFn: ClipboardWriteFn = vi.fn(() => true);
    const handler = createClipboardWriteHandler({ writeFn });

    const result = await handler({ text: 'hello world' }, SIGNAL);

    expect(result.isError).toBeFalsy();
    expect(result.content).toMatch(/success/i);
    expect(writeFn).toHaveBeenCalledWith('hello world');
  });

  it('returns error when writeFn returns false (no utility)', async () => {
    const writeFn: ClipboardWriteFn = vi.fn(() => false);
    const handler = createClipboardWriteHandler({ writeFn });

    const result = await handler({ text: 'hello' }, SIGNAL);

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/no clipboard utility/i);
  });

  it('rejects non-object input', async () => {
    const handler = createClipboardWriteHandler({ writeFn: vi.fn(() => true) });

    const result = await handler('not an object' as unknown, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/expected an object/i);
  });

  it('rejects missing text field', async () => {
    const handler = createClipboardWriteHandler({ writeFn: vi.fn(() => true) });

    const result = await handler({}, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/text must be a string/i);
  });

  it('rejects numeric text field', async () => {
    const handler = createClipboardWriteHandler({ writeFn: vi.fn(() => true) });

    const result = await handler({ text: 42 }, SIGNAL);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/text must be a string/i);
  });

  it('writes an empty string without error', async () => {
    const writeFn: ClipboardWriteFn = vi.fn(() => true);
    const handler = createClipboardWriteHandler({ writeFn });

    const result = await handler({ text: '' }, SIGNAL);
    expect(result.isError).toBeFalsy();
    expect(writeFn).toHaveBeenCalledWith('');
  });

  it('returns error (not unhandled rejection) when writeFn throws', async () => {
    const writeFn: ClipboardWriteFn = vi.fn(() => {
      throw new Error('permission denied');
    });
    const handler = createClipboardWriteHandler({ writeFn });

    // Must resolve, not reject.
    const result = await handler({ text: 'oops' }, SIGNAL);

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/permission denied/i);
  });
});
