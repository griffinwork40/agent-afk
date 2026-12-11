/**
 * Zod schemas for `desktop_event` trace payloads.
 *
 * Mirrors the shape of `events.browser.ts` for the desktop tool group.
 * Re-exported from `./events` — import from there.
 *
 * Invariant: these schemas are wire-projected out of the `desktop` category
 * field before the API boundary (the same `category` stripping that browser
 * tools use in `toWireToolDef`).
 *
 * @module agent/trace/events.desktop
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// desktop_event
// ---------------------------------------------------------------------------

export const DesktopEventToolSchema = z.enum([
  'desktop_screenshot',
  'desktop_mouse_move',
  'desktop_mouse_click',
  'desktop_mouse_drag',
  'desktop_scroll',
  'desktop_key',
  'desktop_type',
  'desktop_cursor_position',
]);

export const DesktopEventPayloadSchema = z.object({
  tool: DesktopEventToolSchema,
  toolUseId: z.string(),
  /** Zero-based display index actually captured. */
  displayIndex: z.number().int().nonnegative().optional(),
  /** Pixel width of the captured image. */
  captureWidth: z.number().int().positive().optional(),
  /** Pixel height of the captured image. */
  captureHeight: z.number().int().positive().optional(),
  /** Display scale factor (e.g. 2 on Retina). */
  scaleFactor: z.number().positive().optional(),
  /** Absolute path to the written sidecar PNG. */
  screenshotPath: z.string().optional(),
  // ── Input tool payload fields (Tranche 3M) ────────────────────────────
  /** Target X coordinate (logical pixels) for input tools. */
  targetX: z.number().optional(),
  /** Target Y coordinate (logical pixels) for input tools. */
  targetY: z.number().optional(),
  /** Target display index for input tools. */
  targetDisplay: z.number().int().nonnegative().optional(),
  /** Key chord string for desktop_key. */
  keys: z.string().optional(),
  /** Character count for desktop_type. */
  charCount: z.number().int().nonnegative().optional(),
  status: z.enum(['ok', 'error', 'disabled', 'unsupported_platform']),
  error: z
    .object({
      reason: z.string(),
      recoverable: z.boolean(),
    })
    .optional(),
  durationMs: z.number().nonnegative(),
});

export type DesktopEventPayload = z.infer<typeof DesktopEventPayloadSchema>;
