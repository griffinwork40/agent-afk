import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { IMAGE_MAX_DIMENSION } from './_image-limits.js';
import { runSips } from './_sips.js';

const MAX_IMAGE_DIMENSION = IMAGE_MAX_DIMENSION;
// Base64 byte cap for the attachment: 2 MiB — intentionally smaller than
// IMAGE_MAX_BYTES (5 MiB house cap) because the attachment rides in the
// conversation context window, not just a sidecar.
const MAX_BASE64_BYTES = 2 * 1024 * 1024;
// See desktop-screenshot.ts for the long-side derivation. Full-res sidecars are preserved.
export const ATTACHED_LONG_SIDE = 1092;

export type DesktopDownscale = (
  sourcePath: string, outPath: string, longSide: number, signal: AbortSignal,
) => Promise<Buffer | null>;

/** Best-effort macOS resize via sips; aborts propagate to the handler via its signal check. */
export const downscaleWithSips: DesktopDownscale = (sourcePath, outPath, longSide, signal) =>
  runSips(['--resampleHeightWidthMax', String(longSide), sourcePath, '--out', outPath], outPath, signal, 15_000);

interface AttachedImage {
  dataBase64: string;
  attachedWidth: number;
  attachedHeight: number;
}

/** Downscale only the attachment; temporary copies stay in the private directory. */
export async function buildAttachedImage(
  capturedBase64: string,
  capturedWidth: number,
  capturedHeight: number,
  sidecarPath: string,
  signal: AbortSignal,
  downscale?: DesktopDownscale,
): Promise<AttachedImage | null> {
  const needsResize = capturedWidth > MAX_IMAGE_DIMENSION ||
    capturedHeight > MAX_IMAGE_DIMENSION || capturedBase64.length > MAX_BASE64_BYTES;
  if (!needsResize) {
    return { dataBase64: capturedBase64, attachedWidth: capturedWidth, attachedHeight: capturedHeight };
  }
  if (!downscale && process.platform !== 'darwin') return null;
  const tmpOut = join(dirname(sidecarPath), `attach-${Date.now()}-${randomUUID()}.png`);
  const buf = await (downscale ?? downscaleWithSips)(sidecarPath, tmpOut, ATTACHED_LONG_SIDE, signal);
  if (!buf || buf.length < 24) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const dataBase64 = buf.toString('base64');
  if (dataBase64.length > MAX_BASE64_BYTES || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return null;
  }
  return { dataBase64, attachedWidth: width, attachedHeight: height };
}
