/**
 * Tests for the desktop_mouse_move handler.
 * @module agent/tools/handlers/desktop-mouse-move.test
 */

import { describe, it, expect, vi } from 'vitest';
import { createDesktopMouseMoveHandler } from './desktop-mouse-move.js';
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
    mouseMove: vi.fn().mockResolvedValue({ x: 100, y: 200, display: 0 }),
    mouseClick: vi.fn(),
    mouseDrag: vi.fn(),
    scroll: vi.fn(),
    key: vi.fn(),
    type: vi.fn(),
    cursorPosition: vi.fn(),
    ...overrides,
  } as unknown as DesktopBackend;
}

describe('desktop_mouse_move handler', () => {
  it('pre-abort short-circuit', async () => {
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => makeBackend() });
    const result = await handler({ x: 100, y: 200 }, makeSignal(true), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('desktop disabled', async () => {
    const handler = createDesktopMouseMoveHandler({});
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/AFK_DESKTOP_ENABLED/i);
  });

  it('backend returns aborted sentinel', async () => {
    const backend = makeBackend({
      mouseMove: vi.fn().mockResolvedValue({ aborted: true, reason: 'cancelled' }),
    });
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('backend throws ACCESSIBILITY_DENIED', async () => {
    const backend = makeBackend({
      mouseMove: vi.fn().mockRejectedValue(
        new DesktopBackendError('Accessibility required.', 'ACCESSIBILITY_DENIED'),
      ),
    });
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws DISPLAY_NOT_FOUND', async () => {
    const backend = makeBackend({
      mouseMove: vi.fn().mockRejectedValue(
        new DesktopBackendError('Display not found.', 'DISPLAY_NOT_FOUND'),
      ),
    });
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('happy path', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed).toMatchObject({ x: 100, y: 200, display: 0 });
  });

  it('invalid input — missing x', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => backend });
    const result = await handler({ y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.mouseMove).not.toHaveBeenCalled();
  });

  it('invalid input — x out of range', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => backend });
    const result = await handler({ x: 99999, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.mouseMove).not.toHaveBeenCalled();
  });

  it('invalid input — non-integer coordinate', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseMoveHandler({ getBackend: async () => backend });
    const result = await handler({ x: 1.5, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.mouseMove).not.toHaveBeenCalled();
  });
});
