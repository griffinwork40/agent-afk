import { readFile } from 'node:fs/promises';
import { readPresenceFiles } from '../../agent/awareness/presence.js';
import { getDaemonLockPath } from '../../agent/daemon-instance.lock.js';
import { isProcessAlive } from '../../agent/process-liveness.js';
import { usesCachedNativeBinding } from '../../agent/storage/native-binding.marker.js';
import { serviceManagerFor, SERVICE_NAMES } from '../../service/index.js';
import { readServiceStartupSidecar } from '../../service/version-skew.js';
import { getManagerPaths } from '../../telegram/manager.js';

/**
 * No stop/start side effects: inspect existing per-user registries only.
 *
 * A live process is NOT a blocker when it is known to load better-sqlite3 from
 * the cached copy outside node_modules (per-PID marker written by
 * `agent/storage/open-database.ts`). Anything not known to — older versions,
 * processes that never opened a DB, unknown PIDs — still blocks.
 */
export async function findWindowsUpdateBlockers(
  platform: NodeJS.Platform = process.platform,
  ownPid: number = process.pid,
  usesCachedBinding: (pid: number) => boolean = usesCachedNativeBinding,
): Promise<string[]> {
  if (platform !== 'win32') return [];
  const blockers = new Set<string>();
  const safe = (pid: unknown): boolean => typeof pid === 'number' && usesCachedBinding(pid);
  for (const record of await readPresenceFiles()) {
    if (record.liveness !== 'dead' && record.pid !== ownPid && !safe(record.pid)) {
      blockers.add(`afk session (PID ${record.pid}) — close its terminal/session`);
    }
  }
  const manager = serviceManagerFor('win32');
  for (const name of SERVICE_NAMES) {
    try {
      const status = manager?.status(name);
      // schtasks reports no PID; the service's startup sidecar supplies it.
      const pid = status?.pid ?? readServiceStartupSidecar(name)?.pid;
      if (status?.running === true && pid !== ownPid && !safe(pid)) {
        blockers.add(`${name} service — stop AFK-${name} in Windows Task Scheduler`);
      }
    } catch {
      // Status is best-effort; npm's EBUSY fallback covers missed processes.
    }
  }
  const markers = [
    { path: getManagerPaths().pidFile, name: 'Telegram bot', action: 'run `afk telegram stop`' },
    { path: getDaemonLockPath(), name: 'daemon', action: 'stop its terminal or AFK-daemon task' },
  ];
  for (const marker of markers) {
    try {
      const raw = (await readFile(marker.path, 'utf8')).trim();
      if (!/^\d+$/.test(raw)) continue;
      const pid = Number(raw);
      if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff && pid !== ownPid && isProcessAlive(pid) && !safe(pid)) {
        blockers.add(`${marker.name} PID marker (${pid}) — ${marker.action}`);
      }
    } catch {
      // Absent/unreadable markers do not prove that no process is running.
    }
  }
  return [...blockers];
}

export const WINDOWS_UPDATE_LOCK_GUIDANCE =
  'Windows cannot replace a loaded native binary (such as better-sqlite3). ' +
  'Close other afk sessions, stop the Telegram bot (`afk telegram stop`), and stop ' +
  'AFK-telegram / AFK-daemon tasks in Windows Task Scheduler before retrying. ' +
  'For a foreground bot or daemon, stop its terminal process. Restart services after the update.';

/** One bounded matcher per output stream; handles EBUSY split across chunks. */
export function createEbusyDetector(): (chunk: Buffer) => boolean {
  let tail = Buffer.alloc(0);
  return (chunk) => {
    const text = Buffer.concat([tail, chunk]);
    tail = Buffer.from(text.subarray(-4));
    return text.includes(Buffer.from('EBUSY'));
  };
}
