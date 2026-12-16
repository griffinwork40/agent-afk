/**
 * Paste and clipboard helpers for the readWithAutocompleteTty keypress handler.
 *
 * Bracketed paste (RFC 2068 / XTerm private mode 2004): the terminal wraps
 * pasted text in ESC [ 200 ~ ... ESC [ 201 ~ markers. The handler here detects
 * both the start and end markers and speculatively probes the clipboard for
 * image data (Cmd+V on macOS places both text and image data on the pasteboard).
 *
 * Ctrl+V (literal) also probes for a clipboard image without triggering the
 * bracketed paste path at all — it is the explicit "attach image" binding.
 *
 * Invariant: no closure over `let` bindings from readWithAutocompleteTty.
 * All mutable state is threaded through `ReaderState`; all immutable
 * dependencies come through the `PasteCtx`.
 */

import { readClipboardImageProbe } from './clipboard-image.js';
import type { ReaderState } from './reader.state.js';
import type { RepaintCtx, schedulePaint as _schedulePaint, repaint as _repaint } from './reader.repaint.js';

/**
 * Probe the clipboard for an image and attach it. One probe runs at a time,
 * so key repeats cannot spawn concurrent clipboard readers. When nothing is
 * attached, 'flag-missing' shows the reader's reason; 'silent' shows nothing
 * (a speculative probe alongside pasted text). A result that arrives after
 * the read has settled is dropped.
 */
function probeClipboardImage(
  st: ReaderState,
  repaintCtx: RepaintCtx,
  schedulePaintFn: typeof _schedulePaint,
  onMissing: 'silent' | 'flag-missing',
): void {
  if (st.clipboardInFlight) return;
  st.clipboardInFlight = true;
  readClipboardImageProbe().then((result) => {
    if (st.settled) return;
    if (result.ok) {
      st.clipboardFailureMsg = null;
      st.attachments.push(result.attachment);
      schedulePaintFn(st, repaintCtx);
    } else if (onMissing === 'flag-missing') {
      st.clipboardFailureMsg = result.message;
      schedulePaintFn(st, repaintCtx);
    }
  }).catch(() => { /* ignore */ }).finally(() => {
    st.clipboardInFlight = false;
  });
}

/**
 * Handle a bracketed-paste START marker (ESC [ 200 ~).
 * Saves the buffer length so the end handler can detect zero-character pastes.
 */
export function handlePasteStart(st: ReaderState): void {
  st.pasting = true;
  st.pasteStartBufferLen = st.input.buffer.length;
}

/**
 * Handle a bracketed-paste END marker (ESC [ 201 ~).
 *
 * Two cases:
 *  - Zero characters pasted → speculatively probe clipboard for an image
 *    (Cmd+V on a clipboard image sends an empty bracketed paste on macOS).
 *  - Non-empty paste → repaint to show the text, then speculatively probe
 *    for a parallel clipboard image (Finder copies text+image simultaneously).
 */
export function handlePasteEnd(
  st: ReaderState,
  repaintCtx: RepaintCtx,
  repaintFn: typeof _repaint,
  schedulePaintFn: typeof _schedulePaint,
): void {
  st.pasting = false;
  if (st.input.buffer.length === st.pasteStartBufferLen) {
    // Zero characters pasted — probe for image.
    probeClipboardImage(st, repaintCtx, schedulePaintFn, 'flag-missing');
  } else {
    // Non-empty paste: repaint text, speculatively probe for image.
    repaintFn(st, repaintCtx);
    probeClipboardImage(st, repaintCtx, schedulePaintFn, 'silent');
  }
}

/**
 * Handle Ctrl+V (explicit clipboard-image attach).
 *
 * The in-flight guard prevents concurrent osascript spawns from rapid key
 * repetition. schedulePaint() is used so that if the user typed during the
 * async probe, the repaint reflects the latest buffer state.
 */
export function handleCtrlV(
  st: ReaderState,
  repaintCtx: RepaintCtx,
  schedulePaintFn: typeof _schedulePaint,
): void {
  probeClipboardImage(st, repaintCtx, schedulePaintFn, 'flag-missing');
}
