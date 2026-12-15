/**
 * Result contract for one clipboard-image probe.
 *
 * Contract: the probe returns either the attachment or the reason nothing was
 * attached, with the exact bracketed status line the caller shows. Callers do
 * not compose their own failure text, so a size rejection and an unsupported
 * copied file each read differently from "no image found".
 *
 * @module cli/input/clipboard-image-result
 */

import type { ImageAttachment } from './attachments.js';

export type ClipboardImageProbeResult =
  | { readonly ok: true; readonly attachment: ImageAttachment }
  | {
      readonly ok: false;
      readonly reason: 'no-image' | 'over-size' | 'unsupported-file';
      /** Status line to show the user, already bracketed. */
      readonly message: string;
    };

/** The pasteboard held nothing usable as an image. */
export const NO_CLIPBOARD_IMAGE: ClipboardImageProbeResult = {
  ok: false,
  reason: 'no-image',
  message: '[clipboard: no image found]',
};
