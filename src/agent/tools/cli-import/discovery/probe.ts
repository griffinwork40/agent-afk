/**
 * Single bounded probe: no shell, closed stdin, minimal env, empty temp cwd,
 * per-probe timeout and byte cap. Callers must restrict argv to the plan.
 *
 * @module agent/tools/cli-import/discovery/probe
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROBE_ENV, sanitizeText } from './grammar.js';
import type { ProbeRecord } from './types.js';

export interface ProbeRequest {
  readonly canonicalPath: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly interpreter?: string;
}

export async function runProbe(req: ProbeRequest): Promise<ProbeRecord> {
  // Neutral cwd: a fresh empty directory, removed afterwards (teardown in finally).
  const cwd = await mkdtemp(join(tmpdir(), 'afk-cli-discovery-'));
  try {
    return await spawnBounded(req, cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Starts synchronously. The import driver must call inside the final trust lock. */
export function spawnBounded(req: ProbeRequest, cwd: string, signal?: AbortSignal): Promise<ProbeRecord> {
  const command = req.interpreter ?? req.canonicalPath;
  const args = req.interpreter ? [req.canonicalPath, ...req.argv] : [...req.argv];
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      const stdout = sanitizeText(Buffer.concat(chunks).toString('utf8'), req.maxOutputBytes);
      resolve({ argv: [...req.argv], exitCode, timedOut, truncated, bytes, stdout });
    };
    const child = spawn(command, args, {
      shell: false,
      cwd,
      env: { ...PROBE_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stop = () => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      finish(null);
    };
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, req.timeoutMs);
    const onData = (isStdout: boolean) => (data: Buffer) => {
      bytes += data.length;
      if (bytes > req.maxOutputBytes) {
        truncated = true;
        stop();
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
