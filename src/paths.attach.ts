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
 * Windows uses a named pipe (`\\.\pipe\afk-attach-<user>-<16hex>`). There is
 * no directory, and Node cannot set a pipe ACL: the pipe gets Node's default
 * security descriptor, which grants read access beyond the owner (see
 * `agent/attach/protocol.ts`). Residual risk, accepted: on Windows the ONLY
 * gate is the per-server 256-bit `attachToken`, compared in constant time and
 * stored in the owner-only presence file. A client without it receives zero
 * bytes and is dropped before any message is processed.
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

/**
 * Owner-only (0o700) directory holding every attach socket of this OS user.
 *
 * On macOS the socket dir is rooted at the fixed `/tmp` path rather than
 * `os.tmpdir()` (which resolves to a lengthy `/var/folders/…` path that would
 * exceed the 104-byte `sun_path` limit for unix domain sockets).
 *
 * On Linux `os.tmpdir()` honours the `TMPDIR` environment variable. If a REPL
 * and `afk web` are launched with different `TMPDIR` values they will compute
 * different socket dirs and the web process will not discover the REPL's
 * socket. Keep `TMPDIR` consistent across processes — or leave it unset so
 * both resolve to `/tmp` — to ensure attach works as expected.
 */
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

/**
 * Whether `socketPath` is an attach endpoint this module would have minted:
 * a direct child of {@link getAttachSocketDir} (POSIX), or a pipe under this
 * user's `afk-attach-<user>-` prefix (Windows). Clients refuse anything else,
 * so a tampered presence record cannot point them (and their token) at an
 * arbitrary socket.
 */
export function isAttachSocketPath(socketPath: string): boolean {
  if (process.platform === 'win32') {
    const prefix = `\\\\.\\pipe\\afk-attach-${ownerTag()}-`;
    const rest = socketPath.startsWith(prefix) ? socketPath.slice(prefix.length) : '';
    return /^[0-9A-Za-z_-]+$/.test(rest);
  }
  // Reject trailing slashes explicitly: path.normalize preserves them on Node,
  // so `dirname`/`basename` would still return the expected values and the check
  // below would incorrectly accept a path like `/tmp/afk-attach-N/abc.sock/`.
  if (socketPath.endsWith('/') || socketPath.endsWith(path.sep)) return false;
  if (!path.isAbsolute(socketPath) || path.normalize(socketPath) !== socketPath) return false;
  return path.dirname(socketPath) === getAttachSocketDir() && path.basename(socketPath).endsWith('.sock');
}
