/**
 * Files copied in Finder, for the macOS clipboard reader.
 *
 * History: Cmd+C on a file in Finder puts a file URL (`«class furl»`) and the
 * file's ICON on the pasteboard, not the file's contents. The reader used to
 * go straight to the `«class PNGf»` / `«class TIFF»` coercion, so pasting a
 * copied photo attached the generic JPG document icon.
 *
 * Contract: {@link readClipboardFilePath} returns null whenever the pasteboard
 * names no existing regular file, and the caller then runs the bitmap path
 * unchanged. Once a file is named, {@link imageFromCopiedFile} decides the
 * outcome from that file alone (attach it, convert it, or reject it); it
 * returns null, sending the caller on to the bitmap path, only when the file
 * cannot be read. This module only reads the pasteboard.
 *
 * @module cli/input/clipboard-image.file-url
 */

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { readFile, stat, unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import type { ClipboardImageProbeResult } from './clipboard-image-result.js';
import { normalizeClipboardImage, sipsToJpeg } from './clipboard-image.shrink.js';
import { detectMediaType } from './detect-media-type.js';

/** A copied file larger than this is rejected without being read into memory. */
export const COPIED_FILE_MAX_BYTES = 64 * 1024 * 1024;

/** Formats the API does not accept but `sips` converts; iPhone photos are often HEIC. */
const SIPS_CONVERTIBLE_EXTENSIONS = new Set(['.heic', '.heif', '.tif', '.tiff']);

const FURL_SCRIPT = 'POSIX path of (the clipboard as «class furl»)';

const UNSUPPORTED_FILE: ClipboardImageProbeResult = {
  ok: false,
  reason: 'unsupported-file',
  message: '[clipboard: the copied file is not a supported image]',
};

/**
 * POSIX path of the file the pasteboard names, or null. The coercion raises
 * when the pasteboard holds no file URL, so osascript exits non-zero for an
 * ordinary copied bitmap or text.
 */
export async function readClipboardFilePath(): Promise<string | null> {
  const stdout = await new Promise<string | null>((resolve) => {
    const child = spawn('osascript', ['-e', FURL_SCRIPT], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out : null));
  });
  if (stdout === null) return null;
  // osascript appends exactly one newline to the result.
  const filePath = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (filePath.length === 0) return null;
  try {
    return (await stat(filePath)).isFile() ? filePath : null;
  } catch {
    return null;
  }
}

/**
 * Build the probe result for a copied file: PNG/JPEG/GIF/WebP contents are
 * used as they are, HEIC/HEIF/TIFF files are converted to JPEG, anything else
 * is rejected. The ingestion limits apply to whichever bytes result. Returns
 * null only when the file cannot be read. Never rejects.
 */
export async function imageFromCopiedFile(filePath: string): Promise<ClipboardImageProbeResult | null> {
  try {
    const { size } = await stat(filePath);
    if (size > COPIED_FILE_MAX_BYTES) {
      const mb = (size / (1024 * 1024)).toFixed(0);
      return { ok: false, reason: 'over-size', message: `[clipboard: the copied file is ${mb} MB, too large to attach]` };
    }
    const bytes = await readFile(filePath);
    const mediaType = detectMediaType(bytes);
    if (mediaType !== null) return await normalizeClipboardImage(bytes, mediaType);
  } catch {
    return null;
  }

  if (!SIPS_CONVERTIBLE_EXTENSIONS.has(extname(filePath).toLowerCase())) return UNSUPPORTED_FILE;

  // Full-size conversion first: whether it then needs shrinking is decided by
  // the same limits as every other image, on the JPEG's own size.
  const outPath = join(tmpdir(), `afk-clipboard-${randomUUID()}.jpg`);
  try {
    const jpeg = await sipsToJpeg(filePath, outPath);
    if (jpeg === null || detectMediaType(jpeg) !== 'image/jpeg') return UNSUPPORTED_FILE;
    return await normalizeClipboardImage(jpeg, 'image/jpeg');
  } finally {
    unlink(outPath).catch(() => undefined);
  }
}
