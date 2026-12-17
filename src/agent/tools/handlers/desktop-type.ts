/**
 * Handler for the `desktop_type` tool.
 *
 * @module agent/tools/handlers/desktop-type
 */

import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { DesktopHandlerOptions } from './desktop-provider.js';
import { acquireDesktopBackend } from './desktop-provider.js';
import { emitDesktopEvent } from '../../trace/emit.js';
import { abortReason, errorMessage } from '../../../utils/errors.js';
import type { DesktopTypeInput } from '../../../desktop/types.js';
import { DesktopBackendError } from '../../../desktop/types.js';

const MAX_TEXT_LENGTH = 10_000;

interface ParsedInput {
  text: string;
}

function parseInput(raw: unknown): ParsedInput | { error: string } {
  if (!raw || typeof raw !== 'object') {
    return { error: 'desktop_type: input must be an object' };
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj['text'] !== 'string' || obj['text'].length === 0) {
    return { error: 'desktop_type: "text" must be a non-empty string' };
  }
  if (obj['text'].length > MAX_TEXT_LENGTH) {
    return { error: `desktop_type: "text" must not exceed ${MAX_TEXT_LENGTH} characters` };
  }

  return { text: obj['text'] };
}

export function createDesktopTypeHandler(opts: DesktopHandlerOptions = {}): ToolHandler {
  return async (input, signal, context?: ToolHandlerContext) => {
    if (signal.aborted) {
      return { content: `desktop_type aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const parsed = parseInput(input);
    if ('error' in parsed) {
      return { content: parsed.error, isError: true };
    }

    const acquired = await acquireDesktopBackend('desktop_type', opts);
    if (!acquired.ok) return acquired;
    const { backend } = acquired;

    if (signal.aborted) {
      return { content: `desktop_type aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const t0 = Date.now();
    const backendInput: DesktopTypeInput = { text: parsed.text, signal };

    try {
      const result = await backend.type(backendInput);
      const durationMs = Date.now() - t0;

      if ('aborted' in result) {
        return { content: `desktop_type aborted: ${result.reason}`, isError: true };
      }

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_type',
        toolUseId: context?.toolUseId ?? '',
        charCount: result.charCount,
        status: 'ok',
        durationMs,
      });

      return { content: JSON.stringify(result, null, 2) };
    } catch (err) {
      if (signal.aborted) {
        return { content: `desktop_type aborted: ${abortReason(signal.reason)}`, isError: true };
      }
      const durationMs = Date.now() - t0;
      const msg = err instanceof DesktopBackendError ? err.message : errorMessage(err);
      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_type',
        toolUseId: context?.toolUseId ?? '',
        status: 'error',
        durationMs,
        error: { reason: msg, recoverable: false },
      });
      return { content: `desktop_type failed: ${msg}`, isError: true };
    }
  };
}

export const desktopTypeHandler: ToolHandler = createDesktopTypeHandler();
