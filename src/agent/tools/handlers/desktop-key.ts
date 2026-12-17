/**
 * Handler for the `desktop_key` tool.
 *
 * @module agent/tools/handlers/desktop-key
 */

import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { DesktopHandlerOptions } from './desktop-provider.js';
import { acquireDesktopBackend } from './desktop-provider.js';
import { emitDesktopEvent } from '../../trace/emit.js';
import { abortReason, errorMessage } from '../../../utils/errors.js';
import type { DesktopKeyInput } from '../../../desktop/types.js';
import { DesktopBackendError } from '../../../desktop/types.js';

const MAX_KEYS_LENGTH = 200;

interface ParsedInput {
  keys: string;
}

function parseInput(raw: unknown): ParsedInput | { error: string } {
  if (!raw || typeof raw !== 'object') {
    return { error: 'desktop_key: input must be an object' };
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj['keys'] !== 'string' || obj['keys'].length === 0) {
    return { error: 'desktop_key: "keys" must be a non-empty string' };
  }
  if (obj['keys'].length > MAX_KEYS_LENGTH) {
    return { error: `desktop_key: "keys" must not exceed ${MAX_KEYS_LENGTH} characters` };
  }

  return { keys: obj['keys'] };
}

export function createDesktopKeyHandler(opts: DesktopHandlerOptions = {}): ToolHandler {
  return async (input, signal, context?: ToolHandlerContext) => {
    if (signal.aborted) {
      return { content: `desktop_key aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const parsed = parseInput(input);
    if ('error' in parsed) {
      return { content: parsed.error, isError: true };
    }

    const acquired = await acquireDesktopBackend('desktop_key', opts);
    if (!acquired.ok) return acquired;
    const { backend } = acquired;

    if (signal.aborted) {
      return { content: `desktop_key aborted: ${abortReason(signal.reason)}`, isError: true };
    }

    const t0 = Date.now();
    const backendInput: DesktopKeyInput = { keys: parsed.keys, signal };

    try {
      const result = await backend.key(backendInput);
      const durationMs = Date.now() - t0;

      if ('aborted' in result) {
        return { content: `desktop_key aborted: ${result.reason}`, isError: true };
      }

      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_key',
        toolUseId: context?.toolUseId ?? '',
        keys: result.keys,
        status: 'ok',
        durationMs,
      });

      return { content: JSON.stringify(result, null, 2) };
    } catch (err) {
      if (signal.aborted) {
        return { content: `desktop_key aborted: ${abortReason(signal.reason)}`, isError: true };
      }
      const durationMs = Date.now() - t0;
      const msg = err instanceof DesktopBackendError ? err.message : errorMessage(err);
      void emitDesktopEvent(context?.traceWriter, {
        tool: 'desktop_key',
        toolUseId: context?.toolUseId ?? '',
        status: 'error',
        durationMs,
        error: { reason: msg, recoverable: false },
      });
      return { content: `desktop_key failed: ${msg}`, isError: true };
    }
  };
}

export const desktopKeyHandler: ToolHandler = createDesktopKeyHandler();
