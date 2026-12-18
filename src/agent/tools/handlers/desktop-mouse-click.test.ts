/**
 * Tests for the desktop_mouse_click handler.
 * @module agent/tools/handlers/desktop-mouse-click.test
 */

import { describe, it, expect, vi } from 'vitest';
import { createDesktopMouseClickHandler } from './desktop-mouse-click.js';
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
    mouseClick: vi.fn().mockResolvedValue({ x: 50, y: 60, display: 0, button: 'left', clickCount: 1 }),
    mouseDrag: vi.fn(),
    scroll: vi.fn(),
    key: vi.fn(),
    type: vi.fn(),
    cursorPosition: vi.fn(),
    ...overrides,
  } as unknown as DesktopBackend;
}

describe('desktop_mouse_click handler', () => {
  it('pre-abort short-circuit', async () => {
    const handler = createDesktopMouseClickHandler({ getBackend: async () => makeBackend() });
    const result = await handler({ x: 50, y: 60 }, makeSignal(true), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('desktop disabled', async () => {
    const handler = createDesktopMouseClickHandler({});
    const result = await handler({ x: 50, y: 60 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/AFK_DESKTOP_ENABLED/i);
  });

  it('backend returns aborted sentinel', async () => {
    const backend = makeBackend({
      mouseClick: vi.fn().mockResolvedValue({ aborted: true, reason: 'cancelled' }),
    });
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    const result = await handler({ x: 50, y: 60 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws ACCESSIBILITY_DENIED', async () => {
    const backend = makeBackend({
      mouseClick: vi.fn().mockRejectedValue(
        new DesktopBackendError('Accessibility required.', 'ACCESSIBILITY_DENIED'),
      ),
    });
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    const result = await handler({ x: 50, y: 60 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('backend throws DISPLAY_NOT_FOUND', async () => {
    const backend = makeBackend({
      mouseClick: vi.fn().mockRejectedValue(
        new DesktopBackendError('Display not found.', 'DISPLAY_NOT_FOUND'),
      ),
    });
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    const result = await handler({ x: 50, y: 60 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('happy path — defaults button=left clickCount=1', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    const result = await handler({ x: 50, y: 60 }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed).toMatchObject({ x: 50, y: 60, display: 0, button: 'left', clickCount: 1 });
  });

  it('button defaults to left when omitted', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    await handler({ x: 10, y: 10 }, makeSignal(), undefined);
    const call = (backend.mouseClick as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call.button).toBe('left');
  });

  it('clickCount defaults to 1 when omitted', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    await handler({ x: 10, y: 10 }, makeSignal(), undefined);
    const call = (backend.mouseClick as ReturnType<typeof vi.fn>).mock.calls[0]![0]!;
    expect(call.clickCount).toBe(1);
  });

  it('double-click clickCount=2', async () => {
    const backend = makeBackend({
      mouseClick: vi.fn().mockResolvedValue({ x: 10, y: 10, display: 0, button: 'left', clickCount: 2 }),
    });
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    const result = await handler({ x: 10, y: 10, clickCount: 2 }, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed.clickCount).toBe(2);
  });

  it('invalid input — invalid button value', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    const result = await handler({ x: 50, y: 60, button: 'center' }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.mouseClick).not.toHaveBeenCalled();
  });

  it('invalid input — missing x', async () => {
    const backend = makeBackend();
    const handler = createDesktopMouseClickHandler({ getBackend: async () => backend });
    const result = await handler({ y: 60 }, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(backend.mouseClick).not.toHaveBeenCalled();
  });
});
