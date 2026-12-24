/**
 * Shared `sips` helper used by the desktop screenshot handler and the CLI
 * clipboard reader.
 *
 * Before this module the same shell-out pattern appeared in three places:
 *   - `transcodeTiffToPng`     in `src/cli/input/clipboard-image.ts`
 *   - `sipsToJpeg`             in `src/cli/input/clipboard-image.shrink.ts`
 *   - `downscaleWithSips`      in `src/agent/tools/handlers/desktop-screenshot.downscale.ts`
 *
 * All three are consolidated here. Each caller keeps its own wrapper when it
 * needs caller-specific argument construction (format, optional long-side) —
 * this module provides the primitive that actually spawns sips and returns the
 * output bytes.
 *
 * @module agent/tools/handlers/_sips
 */

import { spawn } from 'node:child_process';
import { readFile, unlink } from 'node:fs/promises';

/**
 * Invoke `sips` with `args`, write output to `outPath`, read the result back,
 * and best-effort delete `outPath` before returning.
 *
 * Returns the output buffer on success, or `null` on any failure (sips
 * missing, non-zero exit, empty output, read error).
 *
 * The optional `signal` is forwarded to the child process so callers can
 * abort in-flight sips invocations (e.g. when the tool handler's AbortSignal
 * fires). Abort is treated as a failure — `null` is returned and `outPath`
 * is still cleaned up.
 *
 * The optional `timeoutMs`, when > 0, sets a wall-clock deadline. If the
 * child process has not exited by then it is sent SIGTERM and the call
 * resolves `null`. The timer is always cleared on close/error so it never
 * leaks into subsequent tests or calls.
 */
export async function runSips(
  args: string[],
  outPath: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<Buffer | null> {
  const ok = await new Promise<boolean>((resolve) => {
    const spawnOpts: Parameters<typeof spawn>[2] = {
      stdio: ['ignore', 'ignore', 'ignore'],
      ...(signal !== undefined ? { signal } : {}),
    };
    const child = spawn('sips', args, spawnOpts);

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill();
        resolve(false);
      }, timeoutMs);
    }

    const done = (result: boolean): void => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };

    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });

  if (!ok) {
    unlink(outPath).catch(() => undefined);
    return null;
  }

  try {
    const buf = await readFile(outPath);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  } finally {
    unlink(outPath).catch(() => undefined);
  }
}
