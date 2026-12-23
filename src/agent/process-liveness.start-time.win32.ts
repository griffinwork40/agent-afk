/**
 * Windows process start-time probe, used by `afk update`'s Windows guard to
 * tie a native-binding marker to the live process instance at its PID.
 *
 * Contract: one batched `powershell Get-Process` call; never throws or
 * rejects. A PID whose start time cannot be read (gone, access denied,
 * PowerShell unavailable, timeout, unparseable output) maps to `undefined`,
 * which callers must treat as "unknown → still a blocker". Kept separate from
 * `probeProcessStartTimes` (which deliberately reports win32 as unknown) so
 * presence display semantics are unchanged.
 *
 * @module agent/process-liveness.start-time.win32
 */

import { execFile } from 'child_process';

/** Exec seam: resolves stdout even when the command fails. */
export type Win32StartTimeExec = (file: string, args: string[]) => Promise<{ stdout: string }>;

const PROBE_TIMEOUT_MS = 10_000;

const defaultExec: Win32StartTimeExec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: PROBE_TIMEOUT_MS, encoding: 'utf8', windowsHide: true }, (_err, stdout) => {
      resolve({ stdout: typeof stdout === 'string' ? stdout : '' });
    });
  });

/** PowerShell script printing `<pid> <start epoch ms>` per readable process. */
export function buildWin32StartTimeScript(pids: readonly number[]): string {
  return (
    `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { ` +
    `try { '{0} {1}' -f $_.Id, ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds() } catch {} }`
  );
}

/** Parse `<pid> <epoch ms>` lines; malformed lines are skipped. */
export function parseWin32StartTimes(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m?.[1] === undefined || m[2] === undefined) continue;
    const pid = Number(m[1]);
    const ms = Number(m[2]);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(ms) && ms > 0) out.set(pid, ms);
  }
  return out;
}

/** Best-effort OS start epoch ms for each PID on Windows. Unknown → `undefined`. */
export async function probeWindowsStartTimes(
  pids: readonly number[],
  exec: Win32StartTimeExec = defaultExec,
): Promise<Map<number, number | undefined>> {
  const unique = [...new Set(pids.filter((p) => Number.isSafeInteger(p) && p > 0))];
  const out = new Map<number, number | undefined>(unique.map((p) => [p, undefined]));
  if (unique.length === 0) return out;
  try {
    const { stdout } = await exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', buildWin32StartTimeScript(unique)]);
    const parsed = parseWin32StartTimes(stdout);
    for (const pid of unique) out.set(pid, parsed.get(pid));
  } catch {
    // Never throw — every pid stays unknown (blocker).
  }
  return out;
}
