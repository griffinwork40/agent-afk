import { readFile } from 'node:fs/promises';
import { readPresenceFiles } from '../../agent/awareness/presence.js';
import { getDaemonLockPath } from '../../agent/daemon-instance.lock.js';
import { isProcessAlive } from '../../agent/process-liveness.js';
import { probeWindowsStartTimes } from '../../agent/process-liveness.start-time.win32.js';
import { usesCachedNativeBinding } from '../../agent/storage/native-binding.marker.js';
import { serviceManagerFor, SERVICE_NAMES } from '../../service/index.js';
import { readServiceStartupSidecar } from '../../service/version-skew.js';
import { getManagerPaths } from '../../telegram/manager.js';

/** A live process that blocks the update unless proven to use the cached binding. */
interface Candidate {
  pid: number | undefined;
  message: string;
}

/** Injection seams for {@link findWindowsUpdateBlockers}. */
export interface WindowsUpdateBlockerDeps {
  usesCachedBinding?: (pid: number, osStartedAtMs: number | undefined) => boolean;
  probeStartTimes?: (pids: readonly number[]) => Promise<Map<number, number | undefined>>;
}

async function collectCandidates(ownPid: number): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const record of await readPresenceFiles()) {
    if (record.liveness !== 'dead' && record.pid !== ownPid) {
      out.push({ pid: record.pid, message: `afk session (PID ${record.pid}) — close its terminal/session` });
    }
  }
  const manager = serviceManagerFor('win32');
  for (const name of SERVICE_NAMES) {
    try {
      const status = manager?.status(name);
      // schtasks reports no PID; the service's startup sidecar supplies it.
      const pid = status?.pid ?? readServiceStartupSidecar(name)?.pid;
      if (status?.running === true && pid !== ownPid) {
        out.push({ pid, message: `${name} service — stop AFK-${name} in Windows Task Scheduler` });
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
      if (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff && pid !== ownPid && isProcessAlive(pid)) {
        out.push({ pid, message: `${marker.name} PID marker (${pid}) — ${marker.action}` });
      }
    } catch {
      // Absent/unreadable markers do not prove that no process is running.
    }
  }
  return out;
}

/**
 * No stop/start side effects: inspect existing per-user registries only.
 *
 * A live process is NOT a blocker when it is known to load better-sqlite3 from
 * the cached copy outside node_modules: its per-PID marker (written by
 * `agent/storage/open-database.ts`) must carry a start time matching the one
 * the OS reports for that PID now, so a marker left by a hard-killed process
 * never vouches for a different process that inherited the PID. Anything not
 * proven — older versions, unknown start time, no marker — still blocks.
 */
export async function findWindowsUpdateBlockers(
  platform: NodeJS.Platform = process.platform,
  ownPid: number = process.pid,
  deps: WindowsUpdateBlockerDeps = {},
): Promise<string[]> {
  if (platform !== 'win32') return [];
  const usesCached = deps.usesCachedBinding ?? usesCachedNativeBinding;
  const candidates = await collectCandidates(ownPid);
  const pids = candidates.flatMap((c) => (typeof c.pid === 'number' ? [c.pid] : []));
  const startTimes = pids.length > 0 ? await (deps.probeStartTimes ?? probeWindowsStartTimes)(pids) : new Map<number, number | undefined>();
  const blockers = new Set<string>();
  for (const c of candidates) {
    if (typeof c.pid === 'number' && usesCached(c.pid, startTimes.get(c.pid))) continue;
    blockers.add(c.message);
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
