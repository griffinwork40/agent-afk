/**
 * Stdout ownership for the machine formats of `afk chat`.
 *
 * In `json` and `stream-json` stdout belongs to the machine output alone, so a
 * program can parse it without filtering. The output itself is written straight
 * to `process.stdout`; everything printed through `console.*` (subagent
 * completion lines, worktree notices, debug logs, plugins) is for humans and
 * goes to stderr.
 */

import { installConsoleRedirect } from '../_lib/console-redirect.js';
import { writeAndDrain } from './chat.stdin-stream.js';

/** Undoes the redirect of this process; set by the first run in a machine format. */
let releaseConsole: (() => void) | undefined;

/** True for the `--format` values whose stdout is parsed by a program. */
export function isMachineFormat(format: string): boolean {
  return format === 'json' || format === 'stream-json';
}

/**
 * Run a whole `afk chat` action with human output kept off stdout in the
 * machine formats. Text format runs untouched.
 *
 * The redirect is never released in production. Code can still print after
 * `run` has settled: a cancelled background subagent that outlives the bounded
 * drain at close, a plugin's timer, a `process.on('exit')` handler. Such a line
 * would land behind the JSON document, so stdout stays machine-only until the
 * process ends. `afk chat` runs once per process, so nothing needs it back.
 */
export async function withMachineStdout(format: string, run: () => Promise<void>): Promise<void> {
  if (isMachineFormat(format)) releaseConsole ??= installConsoleRedirect();
  await run();
}

/** Test-only: give the console back between cases that share one process. */
export function _restoreConsoleForTests(): void {
  releaseConsole?.();
  releaseConsole = undefined;
}

/**
 * True when a stdout write failed because its reader closed the pipe. Node never
 * destroys `process.stdout`, so later writes report `EPIPE` again rather than
 * `ERR_STREAM_DESTROYED`.
 */
function isReaderGone(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'EPIPE';
}

/**
 * Write the `-f json` result document to stdout, past the console redirect.
 *
 * A reader that has already closed the pipe does not fail the run: nobody is
 * left to read the result, and `--post` and teardown must still happen. Any
 * other error (a full disk behind `> result.json`) is thrown, so a lost result
 * never ends in exit 0.
 */
export async function writeJsonResult(result: unknown): Promise<void> {
  const ignore = (): void => {};
  // The stream also emits 'error' for a failed write; without a listener that
  // would crash the process before the rejection below is handled.
  process.stdout.on('error', ignore);
  let readerGone = false;
  try {
    await writeAndDrain(process.stdout, JSON.stringify(result, null, 2));
    // On its own: when stdout is a file, Node reports a write cut short by a
    // full disk as complete. Only the next write fails.
    await writeAndDrain(process.stdout, '\n');
  } catch (err) {
    readerGone = isReaderGone(err);
    if (!readerGone) throw err;
  } finally {
    // With the reader gone every later write fails too, so the listener stays.
    if (!readerGone) process.stdout.removeListener('error', ignore);
  }
}
