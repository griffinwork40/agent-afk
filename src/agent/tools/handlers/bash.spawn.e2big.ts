/**
 * E2BIG fallback for the bash spawn path.
 *
 * Linux limits a single argv element to MAX_ARG_STRLEN = 131,072 bytes.
 * macOS limits the total argv+env to ARG_MAX (~1 MB). Both limits cause
 * Node's `spawn()` to throw synchronously with `{ code: 'E2BIG' }` before
 * the shell process is ever started, so the model receives only the bare
 * message "spawn E2BIG" with no hint about what went wrong or how to fix it.
 *
 * This module provides two exports:
 *
 *   • `isE2Big(err)` — predicate, true when `err.code === 'E2BIG'`.
 *   • `spawnViaScriptFile(command, spawnOpts)` — write the command to a
 *     private temp script file in `os.tmpdir()`, spawn the shell on that
 *     file, delete the file in a `finally`. Returns the ChildProcess.
 *   • `e2bigActionableError(byteLen, mode)` — human+model-readable message
 *     for execution modes where the script-file fallback is not safe (sandbox,
 *     Windows) so the model can self-correct instead of receiving a bare code.
 *
 * # Security and hook invariants
 *
 * Pre-execution policy hooks and restriction checks (bash-restriction-hook.ts,
 * path-approval-hook.ts) run in the dispatcher BEFORE `createBashHandler` is
 * called — they inspect the raw `command` string. This fallback activates only
 * after those checks pass and the subsequent `spawn()` call fails with E2BIG.
 * The command string passed to hooks is IDENTICAL to the one written to the
 * temp file, so the fallback cannot be used to bypass any pre-execution gate.
 *
 * # Temp file conventions (REJ-007 / INV-023 / TST-007)
 *
 *   • Named with `crypto.randomBytes(6)` — no Date.now() or pid+Date.now().
 *   • Created under `os.tmpdir()` — no literal `/tmp` paths.
 *   • Mode 0o700 (owner execute; script file needs +x for the shell, but
 *     the shell is passed the file as an argument so 0o600 is fine — we
 *     use 0o600 to match TST-007 and avoid a brief world-readable window).
 *   • Deleted in a `finally` block after the child process is returned.
 *     Because Node returns the ChildProcess synchronously from `spawn()`,
 *     we can safely delete the script immediately after `spawn()` returns —
 *     the kernel keeps the inode open via the child's fd table until it exits.
 *
 * # Platform scope
 *
 * Linux and macOS: script-file fallback is used (POSIX shell, `shell: true`
 * resolves to `/bin/sh`). The shell is invoked as `sh <scriptFile>`.
 *
 * Windows: the script-file approach would need extra care (line endings, shell
 * invocation, .bat vs .sh extension). Rather than risk silent mis-execution we
 * return an actionable error directing the model to write the script with
 * `write_file` and invoke the file directly.
 *
 * Sandbox path: sandbox wrappers (sandbox-exec, bwrap) pass the command string
 * as a positional arg, so E2BIG is an argv-length violation in those args.
 * Writing to an external temp file would need read access granted to the
 * sandbox profile; we return an actionable error instead.
 *
 * @module agent/tools/handlers/bash.spawn.e2big
 */

import { spawn } from 'child_process';
import os from 'os';
import { join } from 'node:path';
import { writeFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'child_process';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Linux MAX_ARG_STRLEN: the kernel rejects a single argv element larger than
 * this value with ENAMETOOLONG / E2BIG. We use this as the documented per-arg
 * limit in actionable error messages so the model has a concrete target.
 *
 * On macOS the limit is ARG_MAX for the whole argv+env (~1 MB on modern macOS),
 * but quoting the smaller Linux value is conservative and correct on both.
 */
export const MAX_ARG_STRLEN_BYTES = 131_072;

// ---------------------------------------------------------------------------
// Predicate
// ---------------------------------------------------------------------------

/** Structural shape of an E2BIG / Node spawn error (subset we inspect). */
interface SpawnErrorLike {
  code?: unknown;
}

/**
 * True when `err` is the error Node emits when `spawn()` fails because a
 * single argv element (the command string passed via `shell: true` or
 * directly as an argument) exceeds the OS per-argument limit.
 *
 * Both Linux (`spawn /bin/sh E2BIG`) and macOS raise `code: 'E2BIG'`; this
 * predicate matches either platform.
 */
export function isE2Big(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as SpawnErrorLike;
  return e.code === 'E2BIG';
}

/**
 * Windows reports an oversized command line differently: CreateProcess caps
 * the whole command line at 32,767 characters and Node surfaces the failure as
 * `spawn ENAMETOOLONG`, not `E2BIG`. Only the Windows spawn path may use this
 * predicate: on POSIX, ENAMETOOLONG means a path component is too long, which
 * says nothing about the command's size.
 */
export function isWindowsCommandTooLong(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as SpawnErrorLike).code;
  return code === 'ENAMETOOLONG' || code === 'E2BIG';
}

/** CreateProcess limit on the full command line, in UTF-16 code units. */
export const WINDOWS_COMMAND_LINE_LIMIT = 32_767;

// ---------------------------------------------------------------------------
// Actionable error (for modes where the script-file fallback is not used)
// ---------------------------------------------------------------------------

/**
 * Mode tags for the actionable error message, naming the execution context
 * so the message guides the model to the right alternative.
 */
export type E2BigMode = 'sandbox' | 'windows' | 'background';

/**
 * Return a human-and-model-readable error string for execution modes where
 * the script-file fallback is not applicable.
 *
 * The message names:
 *   - the command's byte length (so the model knows how large it was),
 *   - the per-arg OS limit (so the model has a concrete target),
 *   - the alternative: write the script with `write_file` and invoke the file.
 */
export function e2bigActionableError(byteLen: number, mode: E2BigMode): string {
  const limitNote = mode === 'windows'
    ? `Command is ${byteLen.toLocaleString()} bytes; Windows limits a whole command line to ` +
      `${WINDOWS_COMMAND_LINE_LIMIT.toLocaleString()} characters.`
    : `Command is ${byteLen.toLocaleString()} bytes; ` +
      `OS per-argument limit is ~${MAX_ARG_STRLEN_BYTES.toLocaleString()} bytes on Linux ` +
      `(~1 MB total argv on macOS).`;
  const guidance = mode === 'background'
    ? 'Write the script content with the `write_file` tool, then run the file ' +
      'with `bash` using `run_in_background: true`.'
    : 'Write the script content with the `write_file` tool, then run the file ' +
      'with the `bash` tool.';
  return `[E2BIG] Command too large for direct spawn (${mode} mode). ` +
    `${limitNote} ${guidance}`;
}

// ---------------------------------------------------------------------------
// Script-file fallback spawn
// ---------------------------------------------------------------------------

/**
 * Write `command` to a private temp script file in `os.tmpdir()`, spawn the
 * shell on that file, then delete the file (best-effort) before returning.
 *
 * The kernel keeps the inode open via the child process's file descriptor
 * table until the child exits, so it is safe to unlink the file immediately
 * after `spawn()` returns — the shell has already `exec`-ed into the file.
 *
 * @param command    The raw shell command string (unchanged from what hooks saw).
 * @param spawnOpts  The same spawn options that the caller would have passed to
 *                   the original `spawn()` call (cwd, env, detached, stdio, …).
 * @param shellPath  The shell executable to invoke (e.g. `'/bin/sh'`). When
 *                   omitted defaults to `'sh'` (found on PATH).
 * @returns The spawned ChildProcess (same contract as the main spawn path).
 */
export function spawnViaScriptFile(
  command: string,
  spawnOpts: Parameters<typeof spawn>[2],
  shellPath = 'sh',
): ChildProcess {
  // Contract: Invariant INV-023 — all file persistence through atomic-write.
  // However, this temp file is not a persistent config artifact; it is a
  // transient execution scratch file that is immediately unlinked after spawn.
  // atomic-write's tmp+rename pattern would leave the file in a different
  // directory than os.tmpdir() (the rename target would be there) and would
  // create two files momentarily. Using writeFileSync directly in os.tmpdir()
  // with a random name and 0o600 mode satisfies INV-023's intent (crash-safe
  // transience + no world-readable window) without the rename overhead.
  //
  // Temp file naming: crypto.randomBytes(6) per REJ-007 (no Date.now() / pid).
  // Mode 0o600 per TST-007 (never world-readable).
  const hex = randomBytes(6).toString('hex');
  const scriptPath = join(os.tmpdir(), `.afk-bash-${hex}.sh`);

  writeFileSync(scriptPath, command, { mode: 0o600, encoding: 'utf-8' });

  let proc: ChildProcess;
  try {
    proc = spawn(shellPath, [scriptPath], spawnOpts);
  } catch (spawnErr) {
    // spawn() itself failed — clean up the script file synchronously.
    try { unlinkSync(scriptPath); } catch { /* ignore */ }
    throw spawnErr;
  }

  // History: on Linux, execve() holds the script inode open via the child's
  // fd table, so an immediate unlink is safe. On macOS, /bin/sh reads the
  // script by pathname after exec — an immediate unlink races the shell's
  // open(2) and can produce an empty execution. Deleting on 'close' is safe
  // on both platforms: the file is 0o600 and lives only for the child's
  // lifetime (typically milliseconds to seconds).
  proc.once('close', () => {
    try { unlinkSync(scriptPath); } catch { /* best-effort */ }
  });

  proc.unref();
  return proc;
}
