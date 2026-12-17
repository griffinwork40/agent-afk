/**
 * Handler for the `desktop_mouse_drag` tool.
 *
 * @module agent/tools/handlers/desktop-mouse-drag
 */

import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { DesktopHandlerOptions } from './desktop-provider.js';
import { acquireDesktopBackend } from './desktop-provider.js';
import { emitDesktopEvent } from '../../trace/emit.js';
import { abortReason, errorMessage } from '../../../utils/errors.js';
import type { DesktopMouseDragInput } from '../../../desktop/types.js';
import { DesktopBackendError } from '../../../desktop/types.js';

const MAX_COORD_VALUE = 32768; // mirrors desktop-screenshot.ts
/**
 * Upper bound on drag duration. The mouse button is held for the whole drag,
 * so an unbounded value would hold it past the 10s Swift-helper timeout.
 * Mirrors `maxDragDurationMs` in `desktop/swift/afk-desktop-input.swift`.
 */
export const MAX_DRAG_DURATION_MS = 5000;

interface ParsedInput {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  display: number;
  durationMs: number;
}

function parseInput(raw: unknown): ParsedInput | { error: string } {
  if (!raw || typeof raw !== 'object') {
    return { error: 'desktop_mouse_drag: input must be an object' };
  }
  const obj = raw as Record<string, unknown>;

  for (const field of ['startX', 'startY', 'endX', 'endY'] as const) {
    const v = obj[field];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
      return { error: `desktop_mouse_drag: "${field}" must be a finite integer` };
    }
    if (v < 0 || v > MAX_COORD_VALUE) {
      return { error: `desktop_mouse_drag: "${field}" must be in [0, ${MAX_COORD_VALUE}]` };
    }
  }

  let display = 0;
  if (obj['display'] !== undefined) {
    const d = obj['display'];
    if (typeof d !== 'number' || !Number.isFinite(d) || !Number.isInteger(d) || d < 0 || d > 255) {
      return { error: 'desktop_mouse_drag: "display" must be a small non-negative integer (0–255)' };
    }
    display = d;
  }

  let durationMs = 300;
  if (obj['durationMs'] !== undefined) {
    const d = obj['durationMs'];
    if (typeof d !== 'number' || !Number.isFinite(d) || !Number.isInteger(d) || d <= 0) {
      return { error: 'desktop_mouse_drag: "durationMs" must be a positive integer' };
    }
    if (d > MAX_DRAG_DURATION_MS) {
      return { error: `desktop_mouse_drag: "durationMs" must be at most ${MAX_DRAG_DURATION_MS}` };
    }
    durationMs = d;
  }

  return {
    startX: obj['startX'] as number,
    startY: obj['startY'] as number,
    endX: obj['endX'] as number,
    endY: obj['endY'] as number,
    display,
    durationMs,
  };
}

export function createDesktopMouseDragHandler(opts: DesktopHandlerOptions = {}): ToolHandler {
  return async (input, signal, context?: ToolHandlerContext) => {
    if (signal.aborted) {
      return { content: `desktop_mouse_drag aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const parsed = parseInput(input);
    if ('error' in parsed) {
      return { content: parsed.error, isError: true };
    }

    const acquired = await acquireDesktopBackend('desktop_mouse_drag', opts);
    if (!acquired.ok) return acquired;
    const { backend } = acquired;

    if (signal.aborted) {
      return { content: `desktop_mouse_drag aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const t0 = Date.now();
    const backendInput: DesktopMouseDragInput = {
      startX: parsed.startX,
      startY: parsed.startY,
      endX: parsed.endX,
      endY: parsed.endY,
      display: parsed.display,
      durationMs: parsed.durationMs,
      signal,
    };

    try {
      const result = await backend.mouseDrag(backendInput);
      const durationMs = Date.now() - t0;

      if ('aborted' in result) {
        return { content: `desktop_mouse_drag aborted: ${result.reason}`, isError: true };
      }

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_mouse_drag',
        toolUseId: context?.toolUseId ?? '',
        targetX: result.endX,
        targetY: result.endY,
        targetDisplay: result.display,
        status: 'ok',
        durationMs,
      });

      return { content: JSON.stringify(result, null, 2) };
    } catch (err) {
      if (signal.aborted) {
        return { content: `desktop_mouse_drag aborted: ${abortReason(signal.reason)}`, isError: true };
      }
      const durationMs = Date.now() - t0;
      const msg = err instanceof DesktopBackendError ? err.message : errorMessage(err);
      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_mouse_drag',
        toolUseId: context?.toolUseId ?? '',
        status: 'error',
        durationMs,
        error: { reason: msg, recoverable: false },
      });
      return { content: `desktop_mouse_drag failed: ${msg}`, isError: true };
    }
  };
}

export const desktopMouseDragHandler: ToolHandler = createDesktopMouseDragHandler();
