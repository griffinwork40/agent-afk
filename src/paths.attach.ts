/**
 * Path helpers for the REPL attach socket (see `agent/attach/protocol.ts`).
 *
 * Invariant (sun_path budget): unix socket paths must fit in 104 bytes on
 * macOS (108 on Linux). On darwin `os.tmpdir()` is a ~50-char var-folders
 * path, so the socket dir is rooted at the 4-char `/tmp` there instead, the
 * same choice `agent/session/session-tmpdir.ts` makes. The leaf is a 16-hex
 * hash of the session id, so the full path is ~45 chars:
 * `/tmp/afk-attach-<uid>/<16hex>.sock`.
 *
 * Windows uses a named pipe (`\\.\pipe\afk-attach-<user>-<16hex>`); there is
 * no directory, so the owner-only guarantee comes from the pipe's default ACL.
 *
 * @module paths.attach
 */

import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

function ownerTag(): string {
  if (typeof process.getuid === 'function') return String(process.getuid());
  try {
    const cleaned = os.userInfo().username.replace(/[^A-Za-z0-9_-]/g, '-');
    return cleaned.length > 0 ? cleaned : 'user';
  } catch {
    return 'user';
  }
}

/** Owner-only (0o700) directory holding every attach socket of this OS user. */
export function getAttachSocketDir(): string {
  const base = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  return path.join(base, `afk-attach-${ownerTag()}`);
}

/** Socket path (named pipe on Windows) for one REPL session's attach server. */
export function getAttachSocketPath(sessionId: string): string {
  const leaf = createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\afk-attach-${ownerTag()}-${leaf}`;
  return path.join(getAttachSocketDir(), `${leaf}.sock`);
}
