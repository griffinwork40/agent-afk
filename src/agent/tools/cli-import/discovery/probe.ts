/**
 * Single bounded probe: no shell, closed stdin, minimal env, empty temp cwd,
 * per-probe timeout and byte cap. On timeout or byte-cap, kills the entire
 * process group (detached spawn) and enforces a hard settle deadline so
 * descendant-held pipes cannot stall the traversal budget.
 *
 * Known limits:
 *   - Windows: `taskkill /F /T` is asynchronous — a descendant that exits the
 *     process tree between the kill call and tree enumeration can outlive the
 *     probe.  The 250 ms hard-settle deadline still bounds the traversal budget.
 *   - POSIX: a descendant that calls `setsid()` escapes the process group and
 *     is not reached by the `kill(-pgid, SIGKILL)` group kill.  It too is
 *     bounded only by the hard-settle deadline, not by the signal.
 *
 * @module agent/tools/cli-import/discovery/probe
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killProcessGroup } from '../../../../utils/kill-process-group.js';
import { isDebugEnabled } from '../../../../utils/debug.js';
import { PROBE_ENV, sanitizeText } from './grammar.js';
import type { ProbeRecord } from './types.js';

export interface ProbeRequest {
  readonly canonicalPath: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly interpreter?: string;
}

/** How long after a kill we force-settle even if 'close' hasn't fired. */
const HARD_SETTLE_MS = 250;

export async function runProbe(req: ProbeRequest): Promise<ProbeRecord> {
  // Neutral cwd: a fresh empty directory, removed afterwards (teardown in finally).
  const cwd = await mkdtemp(join(tmpdir(), 'afk-cli-discovery-'));
  try {
    return await spawnBounded(req, cwd);
  } finally {
    // Best-effort: on Windows a surviving descendant (taskkill /T is async) can hold the cwd (EBUSY).
    // A leaked empty temp dir must not turn a settled probe into a rejected one.
    await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((err: unknown) => {
      if (isDebugEnabled()) console.error('[probe] temp-dir cleanup failed for', cwd, '—', err);
    });
  }
}

function spawnBounded(req: ProbeRequest, cwd: string): Promise<ProbeRecord> {
  const command = req.interpreter ?? req.canonicalPath;
  const args = req.interpreter ? [req.canonicalPath, ...req.argv] : [...req.argv];
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(deadlineTimer);
      // Destroy pipes so lingering descriptors don't hold the event loop.
      child.stdout?.destroy();
      child.stderr?.destroy();
      // sanitizeText takes a character limit. We pass maxOutputBytes here: for
      // ASCII-dominant CLI help text the byte count is a safe proxy for the char
      // count, and the byte cap already stopped accumulation above this value.
      const stdout = sanitizeText(Buffer.concat(chunks).toString('utf8'), req.maxOutputBytes);
      resolve({ argv: [...req.argv], exitCode, timedOut, truncated, bytes, stdout });
    };

    /** Kill the whole group then start the hard-settle deadline. */
    const killGroup = () => {
      if (child.pid !== undefined) {
        killProcessGroup(child.pid);
      }
      deadlineTimer = setTimeout(() => finish(null), HARD_SETTLE_MS);
    };

    const child = spawn(command, args, {
      shell: false,
      cwd,
      env: { ...PROBE_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    });

    killTimer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, req.timeoutMs);

    const onData = (isStdout: boolean) => (data: Buffer) => {
      bytes += data.length;
      if (bytes > req.maxOutputBytes) {
        if (!truncated) {
          truncated = true;
          killGroup();
        }
        return;
      }
      if (isStdout) chunks.push(data);
    };

    child.stdout.on('data', onData(true));
    child.stderr.on('data', onData(false));
    child.on('error', () => finish(null));
    child.on('close', code => finish(code));
  });
}
