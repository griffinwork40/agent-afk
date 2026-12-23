/**
 * Filesystem half of the attach server: the owner-only socket directory and
 * safe removal of stale socket files left by a crashed REPL.
 *
 * Invariant: a socket path is unlinked only when it is not a directory AND
 * nothing answers on it. A live peer listening on the same path (the same
 * session open in two processes) keeps its socket; the caller gives up.
 *
 * @module agent/attach/server.socket
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { isErrnoCode } from '../../utils/errors.js';

/** Create (or verify) the 0o700 directory holding `socketPath`. False = unusable. */
export function ensurePrivateSocketDir(socketPath: string): boolean {
  if (process.platform === 'win32') return true; // named pipe: no directory
  const dir = path.dirname(socketPath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid) return false;
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/** Whether something accepts connections on `socketPath`. */
function probeLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(socketPath);
    const done = (live: boolean): void => { sock.destroy(); resolve(live); };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * Clear the way for `listen(socketPath)`. Returns false when a live server
 * already owns the path (the caller must not steal it).
 */
export async function clearStaleSocket(socketPath: string): Promise<boolean> {
  if (process.platform === 'win32') return true; // pipes vanish with their owner
  let st: fs.Stats;
  try {
    st = fs.lstatSync(socketPath);
  } catch (err) {
    return isErrnoCode(err, 'ENOENT');
  }
  if (st.isDirectory()) return false;
  if (st.isSocket() && await probeLive(socketPath)) return false;
  try {
    fs.unlinkSync(socketPath); // unlink never follows a symlink
    return true;
  } catch (err) {
    return isErrnoCode(err, 'ENOENT');
  }
}

/** Best-effort unlink at shutdown. Never throws. */
export function unlinkSocket(socketPath: string): void {
  if (process.platform === 'win32') return;
  try { fs.unlinkSync(socketPath); } catch { /* already gone */ }
}
