/**
 * Handler for the `desktop_scroll` tool.
 *
 * @module agent/tools/handlers/desktop-scroll
 */

import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { DesktopHandlerOptions } from './desktop-provider.js';
import { acquireDesktopBackend } from './desktop-provider.js';
import { emitDesktopEvent } from '../../trace/emit.js';
import { abortReason, errorMessage } from '../../../utils/errors.js';
import type { DesktopScrollInput } from '../../../desktop/types.js';
import { DesktopBackendError } from '../../../desktop/types.js';

const MAX_COORD_VALUE = 32768; // mirrors desktop-screenshot.ts
/** Clamp scroll deltas to prevent absurd values reaching the backend. */
const MAX_DELTA = 100;

interface ParsedInput {
  x: number;
  y: number;
  display: number;
  deltaX: number;
  deltaY: number;
}

function parseInput(raw: unknown): ParsedInput | { error: string } {
  if (!raw || typeof raw !== 'object') {
    return { error: 'desktop_scroll: input must be an object' };
  }
  const obj = raw as Record<string, unknown>;

  for (const field of ['x', 'y'] as const) {
    const v = obj[field];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
      return { error: `desktop_scroll: "${field}" must be a finite integer` };
    }
    if (v < 0 || v > MAX_COORD_VALUE) {
      return { error: `desktop_scroll: "${field}" must be in [0, ${MAX_COORD_VALUE}]` };
    }
  }

  let display = 0;
  if (obj['display'] !== undefined) {
    const d = obj['display'];
    if (typeof d !== 'number' || !Number.isFinite(d) || !Number.isInteger(d) || d < 0 || d > 255) {
      return { error: 'desktop_scroll: "display" must be a small non-negative integer (0–255)' };
    }
    display = d;
  }

  let deltaX = 0;
  if (obj['deltaX'] !== undefined) {
    const v = obj['deltaX'];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
      return { error: 'desktop_scroll: "deltaX" must be a finite integer' };
    }
    deltaX = Math.max(-MAX_DELTA, Math.min(MAX_DELTA, v));
  }

  // Default to a 3-tick vertical scroll only when BOTH deltas are omitted;
  // a horizontal-only request must not also scroll vertically.
  let deltaY = obj['deltaX'] === undefined ? 3 : 0;
  if (obj['deltaY'] !== undefined) {
    const v = obj['deltaY'];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
      return { error: 'desktop_scroll: "deltaY" must be a finite integer' };
    }
    deltaY = Math.max(-MAX_DELTA, Math.min(MAX_DELTA, v));
  }

  return { x: obj['x'] as number, y: obj['y'] as number, display, deltaX, deltaY };
}

export function createDesktopScrollHandler(opts: DesktopHandlerOptions = {}): ToolHandler {
  return async (input, signal, context?: ToolHandlerContext) => {
    if (signal.aborted) {
      return { content: `desktop_scroll aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const parsed = parseInput(input);
    if ('error' in parsed) {
      return { content: parsed.error, isError: true };
    }

    const acquired = await acquireDesktopBackend('desktop_scroll', opts);
    if (!acquired.ok) return acquired;
    const { backend } = acquired;

    if (signal.aborted) {
      return { content: `desktop_scroll aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const t0 = Date.now();
    const backendInput: DesktopScrollInput = {
      x: parsed.x,
      y: parsed.y,
      display: parsed.display,
      deltaX: parsed.deltaX,
      deltaY: parsed.deltaY,
      signal,
    };

    try {
      const result = await backend.scroll(backendInput);
      const durationMs = Date.now() - t0;

      if ('aborted' in result) {
        return { content: `desktop_scroll aborted: ${result.reason}`, isError: true };
      }

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_scroll',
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
        return { content: `desktop_scroll aborted: ${abortReason(signal.reason)}`, isError: true };
      }
      const durationMs = Date.now() - t0;
      const msg = err instanceof DesktopBackendError ? err.message : errorMessage(err);
      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_scroll',
        toolUseId: context?.toolUseId ?? '',
        status: 'error',
        durationMs,
        error: { reason: msg, recoverable: false },
      });
      return { content: `desktop_scroll failed: ${msg}`, isError: true };
    }
  };
}

export const desktopScrollHandler: ToolHandler = createDesktopScrollHandler();
