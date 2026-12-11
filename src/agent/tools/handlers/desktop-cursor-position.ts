/**
 * Handler for the `desktop_cursor_position` tool.
 *
 * Queries the current mouse cursor position on the host desktop and returns
 * `{ x, y, display }` as JSON.
 *
 * @module agent/tools/handlers/desktop-cursor-position
 */

import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { DesktopHandlerOptions } from './desktop-provider.js';
import { acquireDesktopBackend } from './desktop-provider.js';
import { emitDesktopEvent } from '../../trace/emit.js';
import { abortReason, errorMessage } from '../../../utils/errors.js';
import type { DesktopCursorPositionInput } from '../../../desktop/types.js';
import { DesktopBackendError } from '../../../desktop/types.js';

function parseInput(_raw: unknown): Record<string, never> | { error: string } {
  // cursor_position takes no input fields — just validate it's an object or omitted.
  return {};
}

export function createDesktopCursorPositionHandler(opts: DesktopHandlerOptions = {}): ToolHandler {
  return async (input, signal, context?: ToolHandlerContext) => {
    if (signal.aborted) {
      const msg = abortReason(signal.reason);
      return { content: `desktop_cursor_position aborted: ${msg}`, isError: true };
    }

    const parsed = parseInput(input);
    if ('error' in parsed) {
      return { content: (parsed as { error: string }).error, isError: true };
    }

    const acquired = await acquireDesktopBackend('desktop_cursor_position', opts);
    if (!acquired.ok) return acquired;
    const { backend } = acquired;

    if (signal.aborted) {
      return { content: `desktop_cursor_position aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const t0 = Date.now();
    const backendInput: DesktopCursorPositionInput = { signal };

    try {
      const result = await backend.cursorPosition(backendInput);
      const durationMs = Date.now() - t0;

      if ('aborted' in result) {
        return { content: `desktop_cursor_position aborted: ${result.reason}`, isError: true };
      }

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_cursor_position',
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
        return { content: `desktop_cursor_position aborted: ${abortReason(signal.reason)}`, isError: true };
      }
      const durationMs = Date.now() - t0;
      const msg = err instanceof DesktopBackendError ? err.message : errorMessage(err);

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_cursor_position',
        toolUseId: context?.toolUseId ?? '',
        status: 'error',
        durationMs,
        error: { reason: msg, recoverable: false },
      });

      return { content: `desktop_cursor_position failed: ${msg}`, isError: true };
    }
  };
}

export const desktopCursorPositionHandler: ToolHandler = createDesktopCursorPositionHandler();
