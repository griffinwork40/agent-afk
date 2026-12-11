/**
 * Tests for the desktop_key handler.
 * @module agent/tools/handlers/desktop-key.test
 */

import { describe, it, expect, vi } from 'vitest';
import { createDesktopKeyHandler } from './desktop-key.js';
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
    key: vi.fn().mockResolvedValue({ keys: 'cmd+c' }),
    type: vi.fn(),
    cursorPosition: vi.fn(),
    ...overrides,
  } as unknown as DesktopBackend;
}

describe('desktop_key handler', () => {
  it('pre-abort short-circuit', async () => {
    const handler = createDesktopKeyHandler({ getBackend: async () => makeBackend() });
    const result = await handler({ keys: 'cmd+c' }, makeSignal(true), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('desktop disabled', async () => {
    const handler = createDesktopKeyHandler({});
    const result = await handler({ keys: 'cmd+c' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/AFK_DESKTOP_ENABLED/i);
  });

  it('backend returns aborted sentinel', async () => {
    const backend = makeBackend({
      key: vi.fn().mockResolvedValue({ aborted: true, reason: 'cancelled' }),
    });
    const handler = createDesktopKeyHandler({ getBackend: async () => backend });
    const result = await handler({ keys: 'cmd+c' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws ACCESSIBILITY_DENIED', async () => {
    const backend = makeBackend({
      key: vi.fn().mockRejectedValue(
        new DesktopBackendError('Accessibility required.', 'ACCESSIBILITY_DENIED'),
      ),
    });
    const handler = createDesktopKeyHandler({ getBackend: async () => backend });
    const result = await handler({ keys: 'cmd+c' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws DISPLAY_NOT_FOUND', async () => {
    const backend = makeBackend({
      key: vi.fn().mockRejectedValue(
        new DesktopBackendError('Display not found.', 'DISPLAY_NOT_FOUND'),
      ),
    });
    const handler = createDesktopKeyHandler({ getBackend: async () => backend });
    const result = await handler({ keys: 'cmd+c' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('happy path', async () => {
    const backend = makeBackend();
    const handler = createDesktopKeyHandler({ getBackend: async () => backend });
    const result = await handler({ keys: 'cmd+c' }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed).toMatchObject({ keys: 'cmd+c' });
  });

  it('invalid input — empty keys string', async () => {
    const backend = makeBackend();
    const handler = createDesktopKeyHandler({ getBackend: async () => backend });
    const result = await handler({ keys: '' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.key).not.toHaveBeenCalled();
  });

  it('invalid input — missing keys field', async () => {
    const backend = makeBackend();
    const handler = createDesktopKeyHandler({ getBackend: async () => backend });
    const result = await handler({}, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.key).not.toHaveBeenCalled();
  });
});
