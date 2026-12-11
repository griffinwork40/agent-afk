/**
 * Handler for the `desktop_mouse_click` tool.
 *
 * @module agent/tools/handlers/desktop-mouse-click
 */

import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { DesktopHandlerOptions } from './desktop-provider.js';
import { acquireDesktopBackend } from './desktop-provider.js';
import { emitDesktopEvent } from '../../trace/emit.js';
import { abortReason, errorMessage } from '../../../utils/errors.js';
import type { DesktopMouseClickInput, DesktopMouseButton } from '../../../desktop/types.js';
import { DesktopBackendError } from '../../../desktop/types.js';

const MAX_COORD_VALUE = 32768; // mirrors desktop-screenshot.ts
const VALID_BUTTONS: DesktopMouseButton[] = ['left', 'right', 'middle'];
const VALID_CLICK_COUNTS = [1, 2, 3] as const;

interface ParsedInput {
  x: number;
  y: number;
  display: number;
  button: DesktopMouseButton;
  clickCount: 1 | 2 | 3;
}

function parseInput(raw: unknown): ParsedInput | { error: string } {
  if (!raw || typeof raw !== 'object') {
    return { error: 'desktop_mouse_click: input must be an object' };
  }
  const obj = raw as Record<string, unknown>;

  for (const field of ['x', 'y'] as const) {
    const v = obj[field];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
      return { error: `desktop_mouse_click: "${field}" must be a finite integer` };
    }
    if (v < 0 || v > MAX_COORD_VALUE) {
      return { error: `desktop_mouse_click: "${field}" must be in [0, ${MAX_COORD_VALUE}]` };
    }
  }

  let display = 0;
  if (obj['display'] !== undefined) {
    const d = obj['display'];
    if (typeof d !== 'number' || !Number.isFinite(d) || !Number.isInteger(d) || d < 0 || d > 255) {
      return { error: 'desktop_mouse_click: "display" must be a small non-negative integer (0–255)' };
    }
    display = d;
  }

  let button: DesktopMouseButton = 'left';
  if (obj['button'] !== undefined) {
    if (!VALID_BUTTONS.includes(obj['button'] as DesktopMouseButton)) {
      return { error: `desktop_mouse_click: "button" must be one of ${VALID_BUTTONS.join(', ')}` };
    }
    button = obj['button'] as DesktopMouseButton;
  }

  let clickCount: 1 | 2 | 3 = 1;
  if (obj['clickCount'] !== undefined) {
    if (!VALID_CLICK_COUNTS.includes(obj['clickCount'] as 1 | 2 | 3)) {
      return { error: `desktop_mouse_click: "clickCount" must be 1, 2, or 3` };
    }
    clickCount = obj['clickCount'] as 1 | 2 | 3;
  }

  return { x: obj['x'] as number, y: obj['y'] as number, display, button, clickCount };
}

export function createDesktopMouseClickHandler(opts: DesktopHandlerOptions = {}): ToolHandler {
  return async (input, signal, context?: ToolHandlerContext) => {
    if (signal.aborted) {
      return { content: `desktop_mouse_click aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const parsed = parseInput(input);
    if ('error' in parsed) {
      return { content: parsed.error, isError: true };
    }

    const acquired = await acquireDesktopBackend('desktop_mouse_click', opts);
    if (!acquired.ok) return acquired;
    const { backend } = acquired;

    if (signal.aborted) {
      return { content: `desktop_mouse_click aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const t0 = Date.now();
    const backendInput: DesktopMouseClickInput = {
      x: parsed.x,
      y: parsed.y,
      display: parsed.display,
      button: parsed.button,
      clickCount: parsed.clickCount,
      signal,
    };

    try {
      const result = await backend.mouseClick(backendInput);
      const durationMs = Date.now() - t0;

      if ('aborted' in result) {
        return { content: `desktop_mouse_click aborted: ${result.reason}`, isError: true };
      }

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_mouse_click',
        toolUseId: context?.toolUseId ?? '',
        targetX: result.x,
        targetY: result.y,
        targetDisplay: result.display,
        status: 'ok',
        durationMs,
      });

      return { content: JSON.stringify(result, null, 2) };
    } catch (err) {
      if (signal.aborted) {
        return { content: `desktop_mouse_click aborted: ${abortReason(signal.reason)}`, isError: true };
      }
      const durationMs = Date.now() - t0;
      const msg = err instanceof DesktopBackendError ? err.message : errorMessage(err);
      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_mouse_click',
        toolUseId: context?.toolUseId ?? '',
        status: 'error',
        durationMs,
        error: { reason: msg, recoverable: false },
      });
      return { content: `desktop_mouse_click failed: ${msg}`, isError: true };
    }
  };
}

export const desktopMouseClickHandler: ToolHandler = createDesktopMouseClickHandler();
