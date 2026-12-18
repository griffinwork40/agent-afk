/**
 * Handler for the `desktop_mouse_move` tool.
 *
 * @module agent/tools/handlers/desktop-mouse-move
 */

import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { DesktopHandlerOptions } from './desktop-provider.js';
import { acquireDesktopBackend } from './desktop-provider.js';
import { emitDesktopEvent } from '../../trace/emit.js';
import { abortReason, errorMessage } from '../../../utils/errors.js';
import type { DesktopMouseMoveInput } from '../../../desktop/types.js';
import { DesktopBackendError } from '../../../desktop/types.js';

// No physical display exceeds 32768px on a side.
const MAX_COORD_VALUE = 32768; // mirrors desktop-screenshot.ts

interface ParsedInput {
  x: number;
  y: number;
  display: number;
}

function parseInput(raw: unknown): ParsedInput | { error: string } {
  if (!raw || typeof raw !== 'object') {
    return { error: 'desktop_mouse_move: input must be an object' };
  }
  const obj = raw as Record<string, unknown>;

  for (const field of ['x', 'y'] as const) {
    const v = obj[field];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
      return { error: `desktop_mouse_move: "${field}" must be a finite integer` };
    }
    if (v < 0 || v > MAX_COORD_VALUE) {
      return { error: `desktop_mouse_move: "${field}" must be in [0, ${MAX_COORD_VALUE}]` };
    }
  }

  let display = 0;
  if (obj['display'] !== undefined) {
    const d = obj['display'];
    if (typeof d !== 'number' || !Number.isFinite(d) || !Number.isInteger(d) || d < 0 || d > 255) {
      return { error: 'desktop_mouse_move: "display" must be a small non-negative integer (0–255)' };
    }
    display = d;
  }

  return { x: obj['x'] as number, y: obj['y'] as number, display };
}

export function createDesktopMouseMoveHandler(opts: DesktopHandlerOptions = {}): ToolHandler {
  return async (input, signal, context?: ToolHandlerContext) => {
    if (signal.aborted) {
      return { content: `desktop_mouse_move aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const parsed = parseInput(input);
    if ('error' in parsed) {
      return { content: parsed.error, isError: true };
    }

    const acquired = await acquireDesktopBackend('desktop_mouse_move', opts);
    if (!acquired.ok) return acquired;
    const { backend } = acquired;

    if (signal.aborted) {
      return { content: `desktop_mouse_move aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const t0 = Date.now();
    const backendInput: DesktopMouseMoveInput = { x: parsed.x, y: parsed.y, display: parsed.display, signal };

    try {
      const result = await backend.mouseMove(backendInput);
      const durationMs = Date.now() - t0;

      if ('aborted' in result) {
        return { content: `desktop_mouse_move aborted: ${result.reason}`, isError: true };
      }

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_mouse_move',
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
        return { content: `desktop_mouse_move aborted: ${abortReason(signal.reason)}`, isError: true };
      }
      const durationMs = Date.now() - t0;
      const msg = err instanceof DesktopBackendError ? err.message : errorMessage(err);
      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_mouse_move',
        toolUseId: context?.toolUseId ?? '',
        status: 'error',
        durationMs,
        error: { reason: msg, recoverable: false },
      });
      return { content: `desktop_mouse_move failed: ${msg}`, isError: true };
    }
  };
}

export const desktopMouseMoveHandler: ToolHandler = createDesktopMouseMoveHandler();
