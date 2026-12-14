/**
 * Tests for the desktop_mouse_drag handler.
 * @module agent/tools/handlers/desktop-mouse-drag.test
 */

import { describe, it, expect, vi } from 'vitest';
import { createDesktopMouseDragHandler, MAX_DRAG_DURATION_MS } from './desktop-mouse-drag.js';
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
    mouseDrag: vi.fn().mockResolvedValue({ startX: 0, startY: 0, endX: 100, endY: 100, display: 0, durationMs: 300 }),
    scroll: vi.fn(),
    key: vi.fn(),
    type: vi.fn(),
    cursorPosition: vi.fn(),
    ...overrides,
  } as unknown as DesktopBackend;
}

const VALID_INPUT = { startX: 0, startY: 0, endX: 100, endY: 100 };

describe('desktop_mouse_drag handler', () => {
  it('pre-abort short-circuit', async () => {
    const handler = createDesktopMouseDragHandler({ getBackend: async () => makeBackend() });
    const result = await handler(VALID_INPUT, makeSignal(true), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('desktop disabled', async () => {
    const handler = createDesktopMouseDragHandler({});
    const result = await handler(VALID_INPUT, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/AFK_DESKTOP_ENABLED/i);
  });

  it('backend returns aborted sentinel', async () => {
    const backend = makeBackend({
      mouseDrag: vi.fn().mockResolvedValue({ aborted: true, reason: 'cancelled' }),
    });
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler(VALID_INPUT, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws ACCESSIBILITY_DENIED', async () => {
    const backend = makeBackend({
      mouseDrag: vi.fn().mockRejectedValue(
        new DesktopBackendError('Accessibility required.', 'ACCESSIBILITY_DENIED'),
      ),
    });
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler(VALID_INPUT, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws DISPLAY_NOT_FOUND', async () => {
    const backend = makeBackend({
      mouseDrag: vi.fn().mockRejectedValue(
        new DesktopBackendError('Display not found.', 'DISPLAY_NOT_FOUND'),
      ),
    });
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler(VALID_INPUT, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('happy path', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler(VALID_INPUT, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed).toMatchObject({ startX: 0, startY: 0, endX: 100, endY: 100, display: 0, durationMs: 300 });
  });

  it('durationMs default is applied when omitted', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    await handler(VALID_INPUT, makeSignal(), undefined);
    const call = (backend.mouseDrag as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call.durationMs).toBe(300);
  });

  it('rejects durationMs above the cap without calling the backend', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler({ ...VALID_INPUT, durationMs: MAX_DRAG_DURATION_MS + 1 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toContain(`at most ${MAX_DRAG_DURATION_MS}`);
    expect(backend.mouseDrag).not.toHaveBeenCalled();
  });

  it('accepts durationMs exactly at the cap', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler({ ...VALID_INPUT, durationMs: MAX_DRAG_DURATION_MS }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const call = (backend.mouseDrag as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call.durationMs).toBe(MAX_DRAG_DURATION_MS);
  });

  it('invalid input — missing startX', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler({ startY: 0, endX: 100, endY: 100 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.mouseDrag).not.toHaveBeenCalled();
  });

  it('invalid input — coordinate out of range', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseDragHandler({ getBackend: async () => backend });
    const result = await handler({ startX: 0, startY: 0, endX: 99999, endY: 100 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.mouseDrag).not.toHaveBeenCalled();
  });
});
