/**
 * Tests for the desktop_type handler.
 * @module agent/tools/handlers/desktop-type.test
 */

import { describe, it, expect, vi } from 'vitest';
import { createDesktopTypeHandler } from './desktop-type.js';
import { DesktopBackendError } from '../../../desktop/types.js';
import type { DesktopBackend } from '../../../desktop/types.js';

function makeSignal(aborted = false): AbortSignal {
  const ctrl = new AbortController();
  if (aborted) ctrl.abort('test-abort');
  return ctrl.signal;
}

function makeBackend(overrides: Partial<DesktopBackend> = {}): DesktopBackend {
  return {
    screenshot: vi.fn(),
    mouseMove: vi.fn(),
    mouseClick: vi.fn(),
    mouseDrag: vi.fn(),
    scroll: vi.fn(),
    key: vi.fn(),
    type: vi.fn().mockResolvedValue({ charCount: 5 }),
    cursorPosition: vi.fn(),
    ...overrides,
  } as unknown as DesktopBackend;
}

describe('desktop_type handler', () => {
  it('pre-abort short-circuit', async () => {
    const handler = createDesktopTypeHandler({ getBackend: async () => makeBackend() });
    const result = await handler({ text: 'hello' }, makeSignal(true), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('desktop disabled', async () => {
    const handler = createDesktopTypeHandler({});
    const result = await handler({ text: 'hello' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/AFK_DESKTOP_ENABLED/i);
  });

  it('backend returns aborted sentinel', async () => {
    const backend = makeBackend({
      type: vi.fn().mockResolvedValue({ aborted: true, reason: 'cancelled' }),
    });
    const handler = createDesktopTypeHandler({ getBackend: async () => backend });
    const result = await handler({ text: 'hello' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws ACCESSIBILITY_DENIED', async () => {
    const backend = makeBackend({
      type: vi.fn().mockRejectedValue(
        new DesktopBackendError('Accessibility required.', 'ACCESSIBILITY_DENIED'),
      ),
    });
    const handler = createDesktopTypeHandler({ getBackend: async () => backend });
    const result = await handler({ text: 'hello' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws DISPLAY_NOT_FOUND', async () => {
    const backend = makeBackend({
      type: vi.fn().mockRejectedValue(
        new DesktopBackendError('Display not found.', 'DISPLAY_NOT_FOUND'),
      ),
    });
    const handler = createDesktopTypeHandler({ getBackend: async () => backend });
    const result = await handler({ text: 'hello' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('happy path', async () => {
    const backend = makeBackend();
    const handler = createDesktopTypeHandler({ getBackend: async () => backend });
    const result = await handler({ text: 'hello' }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed).toMatchObject({ charCount: 5 });
  });

  it('invalid input — empty text', async () => {
    const backend = makeBackend();
    const handler = createDesktopTypeHandler({ getBackend: async () => backend });
    const result = await handler({ text: '' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.type).not.toHaveBeenCalled();
  });

  it('invalid input — text exceeds max length (10001 chars)', async () => {
    const backend = makeBackend();
    const handler = createDesktopTypeHandler({ getBackend: async () => backend });
    const result = await handler({ text: 'a'.repeat(10_001) }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.type).not.toHaveBeenCalled();
  });

  it('invalid input — missing text field', async () => {
    const backend = makeBackend();
    const handler = createDesktopTypeHandler({ getBackend: async () => backend });
    const result = await handler({}, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.type).not.toHaveBeenCalled();
  });
});
