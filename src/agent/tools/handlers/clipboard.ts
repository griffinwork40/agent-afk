/**
 * Handler for the `clipboard_write` built-in tool.
 *
 * clipboard_write — copies text to the system clipboard, reusing the
 * `copyToClipboard` primitive from `src/cli/clipboard.ts` (platform
 * detection: pbcopy / clip / wl-copy / xclip / xsel, OSC 52 fallback).
 * Best-effort: headless / SSH / CI boxes where no clipboard utility is
 * available return a graceful failure instead of throwing.
 *
 * env-access note: the clipboard utilities do not read process.env directly.
 * spawnSync is used to probe available system utilities; graceful-failure
 * behaviour covers headless, SSH-only, and CI environments without needing
 * env-variable detection.
 *
 * @module agent/tools/handlers/clipboard
 */

import { copyToClipboard } from '../../../cli/clipboard.js';
import type { ToolHandler } from '../types.js';
import { errorMessage } from '../../../utils/errors.js';

// ── Types ────────────────────────────────────────────────────────────────────

/** Seam for writing the system clipboard. Injected in tests. */
export type ClipboardWriteFn = (text: string) => boolean;

export interface ClipboardHandlerOpts {
  writeFn?: ClipboardWriteFn;
}

// ── clipboard_write handler ───────────────────────────────────────────────────

export function createClipboardWriteHandler(
  opts: ClipboardHandlerOpts = {},
): ToolHandler {
  const writeFn: ClipboardWriteFn =
    opts.writeFn ?? ((text: string) => copyToClipboard(text));

  return async (input, _signal) => {
    if (!input || typeof input !== 'object') {
      return { content: 'Invalid input: expected an object', isError: true };
    }
    const obj = input as Record<string, unknown>;
    const text = obj['text'];
    if (typeof text !== 'string') {
      return { content: 'Invalid input: text must be a string', isError: true };
    }
    let succeeded: boolean;
    try {
      succeeded = writeFn(text);
    } catch (err) {
      const msg = errorMessage(err);
      return { content: `Clipboard write threw an error: ${msg}`, isError: true };
    }
    if (!succeeded) {
      return {
        content:
          'Clipboard write failed: no clipboard utility available in this environment ' +
          '(headless, SSH-only, or CI). The text was not written to the clipboard.',
        isError: true,
      };
    }
    return { content: 'Text copied to clipboard successfully.' };
  };
}

/** Default singleton — uses the real copyToClipboard. */
export const clipboardWriteHandler: ToolHandler =
  createClipboardWriteHandler();
