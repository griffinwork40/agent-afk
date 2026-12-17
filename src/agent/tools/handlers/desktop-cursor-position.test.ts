/**
 * Tests for the desktop_cursor_position handler.
 *
 * Invariant: NO real subprocess is spawned. Backend is injected via getBackend.
 *
 * @module agent/tools/handlers/desktop-cursor-position.test
 */

import { describe, it, expect, vi } from 'vitest';
import { createDesktopCursorPositionHandler } from './desktop-cursor-position.js';
import { DesktopBackendError } from '../../../desktop/types.js';
import type { DesktopBackend } from '../../../desktop/types.js';

function makeSignal(aborted = false): AbortSignal {
  const ctrl = new AbortController();
  if (aborted) ctrl.abort('test-abort');
  return ctrl.signal;
}

function makeBackend(overrides: Partial<DesktopBackend> = {}): DesktopBackend {
  return {
    screenshot: vi.fn().mockResolvedValue({ aborted: true, reason: 'not used' }),
    mouseMove: vi.fn(),
    mouseClick: vi.fn(),
    mouseDrag: vi.fn(),
    scroll: vi.fn(),
    key: vi.fn(),
    type: vi.fn(),
    cursorPosition: vi.fn().mockResolvedValue({ x: 100, y: 200, display: 0 }),
    ...overrides,
  } as unknown as DesktopBackend;
}

describe('desktop_cursor_position handler', () => {
  it('pre-abort short-circuit — returns isError with "aborted"', async () => {
    const handler = createDesktopCursorPositionHandler({ getBackend: async () => makeBackend() });
    const result = await handler({}, makeSignal(true), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('desktop disabled — no getBackend injection, AFK_DESKTOP_ENABLED unset', async () => {
    const handler = createDesktopCursorPositionHandler({});
    const result = await handler({}, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    // DESKTOP_SETUP_INSTRUCTIONS contains this substring
    expect(result.content).toMatch(/AFK_DESKTOP_ENABLED/i);
  });

  it('backend returns aborted sentinel', async () => {
    const backend = makeBackend({
      cursorPosition: vi.fn().mockResolvedValue({ aborted: true, reason: 'cancelled' }),
    });
    const handler = createDesktopCursorPositionHandler({ getBackend: async () => backend });
    const result = await handler({}, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/aborted/i);
  });

  it('backend throws ACCESSIBILITY_DENIED', async () => {
    const backend = makeBackend({
      cursorPosition: vi.fn().mockRejectedValue(
        new DesktopBackendError('Accessibility permission required.', 'ACCESSIBILITY_DENIED'),
      ),
    });
    const handler = createDesktopCursorPositionHandler({ getBackend: async () => backend });
    const result = await handler({}, makeSignal(), undefined);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/ACCESSIBILITY_DENIED|Accessibility/i);
  });

  it('backend throws DISPLAY_NOT_FOUND', async () => {
    const backend = makeBackend({
      cursorPosition: vi.fn().mockRejectedValue(
        new DesktopBackendError('Display not found.', 'DISPLAY_NOT_FOUND'),
      ),
    });
    const handler = createDesktopCursorPositionHandler({ getBackend: async () => backend });
    const result = await handler({}, makeSignal(), undefined);
    expect(result.isError).toBe(true);
  });

  it('happy path — returns JSON with x, y, display', async () => {
    const backend = makeBackend();
    const handler = createDesktopCursorPositionHandler({ getBackend: async () => backend });
    const result = await handler({}, makeSignal(), undefined);
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content as string);
    expect(parsed).toMatchObject({ x: 100, y: 200, display: 0 });
  });
});
