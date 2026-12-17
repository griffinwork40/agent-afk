/**
 * Tests for the desktop_scroll handler.
 * @module agent/tools/handlers/desktop-scroll.test
 */

import { describe, it, expect, vi } from 'vitest';
import { createDesktopScrollHandler } from './desktop-scroll.js';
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
    scroll: vi.fn().mockResolvedValue({ x: 100, y: 200, display: 0, deltaX: 0, deltaY: 3 }),
    key: vi.fn(),
    type: vi.fn(),
    cursorPosition: vi.fn(),
    ...overrides,
  } as unknown as DesktopBackend;
}

describe('desktop_scroll handler', () => {
  it('pre-abort short-circuit', async () => {
    const handler = createDesktopScrollHandler({ getBackend: async () => makeBackend() });
    const result = await handler({ x: 100, y: 200 }, makeSignal(true), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('desktop disabled', async () => {
    const handler = createDesktopScrollHandler({});
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/AFK_DESKTOP_ENABLED/i);
  });

  it('backend returns aborted sentinel', async () => {
    const backend = makeBackend({
      scroll: vi.fn().mockResolvedValue({ aborted: true, reason: 'cancelled' }),
    });
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws ACCESSIBILITY_DENIED', async () => {
    const backend = makeBackend({
      scroll: vi.fn().mockRejectedValue(
        new DesktopBackendError('Accessibility required.', 'ACCESSIBILITY_DENIED'),
      ),
    });
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws DISPLAY_NOT_FOUND', async () => {
    const backend = makeBackend({
      scroll: vi.fn().mockRejectedValue(
        new DesktopBackendError('Display not found.', 'DISPLAY_NOT_FOUND'),
      ),
    });
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('happy path', async () => {
    const backend = makeBackend();
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed).toMatchObject({ x: 100, y: 200, display: 0, deltaX: 0, deltaY: 3 });
  });

  it('deltaY default is applied when both deltas omitted', async () => {
    const backend = makeBackend();
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    await handler({ x: 100, y: 200 }, makeSignal(), undefined);
    const call = (backend.scroll as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call.deltaY).toBe(3);
    expect(call.deltaX).toBe(0);
  });

  it('horizontal-only scroll does not also scroll vertically', async () => {
    const backend = makeBackend();
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    await handler({ x: 100, y: 200, deltaX: 4 }, makeSignal(), undefined);
    const call = (backend.scroll as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call.deltaX).toBe(4);
    expect(call.deltaY).toBe(0);
  });

  it('explicit deltaY is kept alongside deltaX', async () => {
    const backend = makeBackend();
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    await handler({ x: 100, y: 200, deltaX: 2, deltaY: -1 }, makeSignal(), undefined);
    const call = (backend.scroll as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call).toMatchObject({ deltaX: 2, deltaY: -1 });
  });

  it('negative deltaX accepted', async () => {
    const backend = makeBackend({
      scroll: vi.fn().mockResolvedValue({ x: 100, y: 200, display: 0, deltaX: -5, deltaY: 0 }),
    });
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    const result = await handler({ x: 100, y: 200, deltaX: -5, deltaY: 0 }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const call = (backend.scroll as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call.deltaX).toBe(-5);
  });

  it('invalid input — missing x', async () => {
    const backend = makeBackend();
    const handler = createDesktopScrollHandler({ getBackend: async () => backend });
    const result = await handler({ y: 200 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.scroll).not.toHaveBeenCalled();
  });
});
