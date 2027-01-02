import { Console } from 'node:console';
import type { Writable } from 'node:stream';

/**
 * Console methods that write to stdout themselves. The rest (`table`, `group`,
 * `count`, `time*`) print through `log`, and `warn`/`error`/`trace` already use
 * stderr.
 */
type Redirected = Pick<Console, 'log' | 'info' | 'debug' | 'dir' | 'dirxml'>;

/** Console methods captured by the first live install; restored when the last is released. */
let saved: Redirected | undefined;
let installs = 0;

/**
 * Keep shared code and plugin console diagnostics off a stdout that carries
 * machine output (the ACP protocol stream, `afk chat -f json|stream-json`).
 * Installs nest: the originals are captured on the first install and restored
 * only when the last one is released, in any order. Each release is idempotent.
 *
 * Direct `process.stdout.write` calls are not touched: that is how the machine
 * output itself gets out.
 */
export function installConsoleRedirect(stderr: Writable = process.stderr): () => void {
  if (installs === 0) {
    saved = {
      log: console.log, info: console.info, debug: console.debug,
      dir: console.dir, dirxml: console.dirxml,
    };
  }
  installs++;
  const diagnostics = new Console({ stdout: stderr, stderr });
  console.log = diagnostics.log.bind(diagnostics);
  console.info = diagnostics.info.bind(diagnostics);
  console.debug = diagnostics.debug.bind(diagnostics);
  console.dir = diagnostics.dir.bind(diagnostics);
  console.dirxml = diagnostics.dirxml.bind(diagnostics);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    installs--;
    if (installs === 0 && saved !== undefined) {
      Object.assign(console, saved);
      saved = undefined;
    }
  };
}
