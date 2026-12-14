/**
 * Ingestion limits for clipboard image attachments.
 *
 * Invariant: an image within both limits is attached byte-for-byte. Only an
 * image over {@link CLIPBOARD_MAX_RAW_BYTES} (the cap Telegram photos, MCP
 * images and subagent attachments already use) or over
 * {@link CLIPBOARD_MAX_DIMENSION} on a side is re-encoded, and only on macOS,
 * where `sips` is always present. `sips -Z` scales UP an image smaller than
 * the requested long side (checked against the real binary), so it must never
 * run on an image that has not breached a limit.
 *
 * History: a 12 MP iPhone photo copied from Photos or Preview reaches the
 * pasteboard reader as an 11.8 MB PNG. Sent as is, its 15.8 MB of base64
 * breaks Anthropic's 10 MB per-image cap and the turn fails with HTTP 400.
 *
 * @module cli/input/clipboard-image.shrink
 */

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { readFile, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { readImageDimensions } from '../../agent/tools/handlers/_image-dimensions.js';
import type { ImageAttachment } from './attachments.js';
import type { ClipboardImageProbeResult } from './clipboard-image-result.js';

/** Largest raw image attached without re-encoding. */
export const CLIPBOARD_MAX_RAW_BYTES = 5 * 1024 * 1024;
/** Largest pixel side attached without re-encoding (the API's per-side ceiling). */
export const CLIPBOARD_MAX_DIMENSION = 8000;
/** Long side of a re-encoded image. */
export const CLIPBOARD_SHRINK_LONG_SIDE = 2000;

const JPEG_QUALITY = '85';

const DIMENSION_FORMAT: Record<ImageAttachment['mediaType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const toMb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

/**
 * Describe which limit the image breaks, phrased to follow "image", or null
 * when it is within both. Bytes are checked first and do not depend on the
 * header being readable.
 */
export function clipboardLimitBreach(buffer: Buffer, mediaType: ImageAttachment['mediaType']): string | null {
  if (buffer.byteLength > CLIPBOARD_MAX_RAW_BYTES) {
    return `is ${toMb(buffer.byteLength)} MB, over the ${toMb(CLIPBOARD_MAX_RAW_BYTES)} MB limit`;
  }
  const dims = readImageDimensions(buffer, DIMENSION_FORMAT[mediaType]);
  if (dims !== null && (dims.width > CLIPBOARD_MAX_DIMENSION || dims.height > CLIPBOARD_MAX_DIMENSION)) {
    return `is ${dims.width}x${dims.height} px, over the ${CLIPBOARD_MAX_DIMENSION} px per-side limit`;
  }
  return null;
}

/**
 * Re-encode `inPath` as a JPEG at `outPath` with `sips` and return the bytes,
 * or null on any failure. With `longSide` the image is also resampled so its
 * longer side equals `longSide`; pass it only for an image known to be larger.
 * Both paths belong to the caller, which deletes them.
 */
export async function sipsToJpeg(inPath: string, outPath: string, longSide?: number): Promise<Buffer | null> {
  const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', JPEG_QUALITY];
  if (longSide !== undefined) args.push('-Z', String(longSide));
  args.push(inPath, '--out', outPath);
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawn('sips', args, { stdio: ['ignore', 'ignore', 'ignore'] });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  if (!ok) return null;
  try {
    const buf = await readFile(outPath);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

function attach(bytes: Buffer, mediaType: ImageAttachment['mediaType']): ClipboardImageProbeResult {
  return { ok: true, attachment: { id: randomUUID(), mediaType, bytes, sizeBytes: bytes.byteLength } };
}

/**
 * Turn sniffed image bytes into a probe result: attached unchanged when within
 * the limits, attached as a smaller JPEG when over them on macOS, otherwise
 * rejected with a message naming the limit that was broken. Never rejects.
 */
export async function normalizeClipboardImage(
  buffer: Buffer,
  mediaType: ImageAttachment['mediaType'],
): Promise<ClipboardImageProbeResult> {
  const breach = clipboardLimitBreach(buffer, mediaType);
  if (breach === null) return attach(buffer, mediaType);

  const rejected: ClipboardImageProbeResult = {
    ok: false,
    reason: 'over-size',
    message: `[clipboard: image ${breach} and could not be shrunk]`,
  };
  if (process.platform !== 'darwin') return rejected;

  const inPath = join(tmpdir(), `afk-clipboard-${randomUUID()}.src`);
  const outPath = join(tmpdir(), `afk-clipboard-${randomUUID()}.jpg`);
  try {
    await writeFile(inPath, buffer);
    const shrunk = await sipsToJpeg(inPath, outPath, CLIPBOARD_SHRINK_LONG_SIDE);
    if (shrunk === null || shrunk.byteLength > CLIPBOARD_MAX_RAW_BYTES) return rejected;
    return attach(shrunk, 'image/jpeg');
  } catch {
    return rejected;
  } finally {
    unlink(inPath).catch(() => undefined);
    unlink(outPath).catch(() => undefined);
  }
}
