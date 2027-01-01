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

/** True for the `--format` values whose stdout is parsed by a program. */
export function isMachineFormat(format: string): boolean {
  return format === 'json' || format === 'stream-json';
}

/**
 * Run a whole `afk chat` action, teardown included, with human output kept off
 * stdout in the machine formats. Text format runs untouched.
 *
 * `run` must not settle before teardown has finished: cancelled background
 * subagents and the worktree notice print while the session is closing.
 */
export async function withMachineStdout(format: string, run: () => Promise<void>): Promise<void> {
  if (!isMachineFormat(format)) return run();
  const release = installConsoleRedirect();
  try {
    await run();
  } finally {
    release();
  }
}

/**
 * Write the `-f json` result document to stdout, past the console redirect.
 *
 * A reader that has already closed the pipe does not fail the run: as with the
 * `console.log` this replaces, the write error is dropped so `--post` and
 * teardown still happen and the exit code is unchanged.
 */
export async function writeJsonResult(result: unknown): Promise<void> {
  const ignore = (): void => {};
  // The stream also emits 'error', before the rejection reaches us; without a
  // listener that would crash the process.
  process.stdout.on('error', ignore);
  try {
    await writeAndDrain(process.stdout, JSON.stringify(result, null, 2) + '\n');
  } catch {
    return; // keep the listener: the 'error' event may still be pending
  }
  process.stdout.removeListener('error', ignore);
}
