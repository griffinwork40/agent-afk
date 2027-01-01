/**
 * Spawn-options builder for the bash handler.
 *
 * Assembles the `spawn` call arguments from per-session context (cwd, env,
 * shell resolution, platform) so `createBashHandler` stays under the 200-line
 * function ceiling. All inputs are explicit parameters — no module-scope
 * singletons, no `process.env` direct reads.
 *
 * When `AFK_BASH_SANDBOX` is set, the command is wrapped in an OS-level
 * sandbox via {@link buildSandboxedCommand} before spawning, and an unavailable
 * sandbox refuses the spawn. Read-only agents (`context.readOnlyBash`) use the
 * sandbox by default without that setting; see {@link resolveSandbox} for the
 * one case in which their command runs unconfined, with a warning.
 *
 * @module agent/tools/handlers/bash.spawn
 */

import { spawn } from 'child_process';
import * as path from 'node:path';
import type { ChildProcess } from 'child_process';
import type { ToolHandlerContext } from '../types.js';
import { reportSandboxUnavailable } from '../../_lib/sandbox-notice.js';
import { buildChildEnv } from './bash-env-scrub.js';
import { resolveShell } from '../../../utils/resolve-shell.js';
import { parseSandboxPolicy, buildSandboxedCommand, sandboxDescription } from './bash-sandbox.js';
import type { SandboxedCommand, SandboxPolicy } from './bash-sandbox.js';
import { SandboxUnavailableError, sandboxUnavailableWarning } from './bash-sandbox.unavailable.js';
import { debugLog } from '../../../utils/debug.js';
import {
  isE2Big,
  isWindowsCommandTooLong,
  spawnViaScriptFile,
  e2bigActionableError,
} from './bash.spawn.e2big.js';

type SandboxDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'sandboxed'; readonly policy: SandboxPolicy; readonly built: SandboxedCommand }
  | { readonly kind: 'unconfined'; readonly cause: SandboxUnavailableError };

/**
 * Decide how one command runs, before anything is spawned.
 *
 * // Invariant: `unconfined` needs ALL of these. The policy was forced by
 * // `readOnlyBash`; AFK_BASH_SANDBOX is unset or "off", so nobody explicitly
 * // required a sandbox (`afk serve` sets it, which counts as required); and the
 * // builder threw SandboxUnavailableError, i.e. the host has no mechanism.
 * // Every other error propagates and refuses the spawn. This runs once per
 * // command and before the spawn, so a command that failed inside a sandbox is
 * // never retried outside one.
 */
function resolveSandbox(
  command: string,
  readOnlyBash: boolean,
  effectiveCwd: string,
  childTemp: string,
): SandboxDecision {
  // Throws on an unrecognised value, for read-only agents too.
  const envPolicy = parseSandboxPolicy();
  const explicitlyRequired = envPolicy !== undefined && envPolicy !== 'off';
  const policy = readOnlyBash ? 'read-only' : envPolicy;
  if (policy === undefined || policy === 'off') return { kind: 'none' };
  try {
    return { kind: 'sandboxed', policy, built: buildSandboxedCommand(command, policy, effectiveCwd, childTemp) };
  } catch (err) {
    if (readOnlyBash && !explicitlyRequired && err instanceof SandboxUnavailableError) {
      return { kind: 'unconfined', cause: err };
    }
    throw err;
  }
}

/**
 * Assemble `spawn` options and launch the child process.
 *
 * The command is wrapped in an OS-level sandbox when `AFK_BASH_SANDBOX` is
 * configured or the caller is a read-only agent. The function throws if a
 * required sandbox cannot be applied; {@link resolveSandbox} defines the one
 * exception.
 *
 * When `spawn()` fails synchronously with `E2BIG` (command string exceeds the
 * OS per-argument limit), the unsandboxed POSIX path falls back to writing the
 * command to a private temp script file (via {@link spawnViaScriptFile}) and
 * invoking the shell on that file. The file is deleted on the child's `'close'`
 * event. Sandbox, background, and Windows paths return an actionable error
 * instead (see {@link e2bigActionableError}).
 *
 * @param command   Raw shell command string from the model.
 * @param context   Optional per-call handler context (resolveBase, env, …).
 * @param cwd       Factory-level session cwd (worktree isolation anchor).
 * @param onUnconfined  Called before the spawn when a read-only agent's command
 *   runs without the OS sandbox, so the handler can tell the model.
 * @returns The spawned {@link ChildProcess}.
 * @throws An `Error` with a human-readable `message` (not a bare `E2BIG`) when
 *   the command is too large for sandbox or Windows execution modes.
 */
export function spawnBashProcess(
  command: string,
  context: ToolHandlerContext | undefined,
  cwd: string | undefined,
  onUnconfined?: (cause: SandboxUnavailableError) => void,
): ChildProcess {
  const isWin32 = process.platform === 'win32';

  // Effective cwd priority:
  // 1. context?.resolveBase — permission-system anchor (from dispatcher)
  // 2. factory-level cwd   — session worktree isolation (from createBashHandler)
  // Falls back to process.cwd() implicitly when both are undefined.
  const effectiveCwd = context?.resolveBase ?? cwd ?? process.cwd();

  const spawnBaseOpts = {
    // detached: true places the shell in its own process group (PGID = proc.pid).
    // Combined with process.kill(-proc.pid, 'SIGKILL') below, this lets us kill
    // the entire group atomically — including backgrounded grandchildren — so no
    // orphan processes leak after a timeout or abort (process-group orphan fix).
    // On Windows, detached does not create a process group so we disable it.
    detached: !isWin32,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
    // Always scrub episode-revealing vars (issue #2425) regardless of
    // whether context.env is set. buildChildEnv also materialises the
    // session's private TMPDIR.
    env: buildChildEnv(context?.env),
  };

  // When readOnlyBash is true, inject git-safe env vars to prevent interactive
  // prompts, system-config code execution, and optional lock file writes. This
  // holds with and without the sandbox.
  if (context?.readOnlyBash === true) {
    spawnBaseOpts.env = {
      ...spawnBaseOpts.env,
      GIT_CONFIG_NOSYSTEM: '1',   // prevents system git config from running arbitrary code
      GIT_TERMINAL_PROMPT: '0',   // prevents interactive credential prompts
      GIT_OPTIONAL_LOCKS: '0',    // prevents git from taking optional locks (.git/index.lock)
    };
  }

  // ── Sandbox path ───────────────────────────────────────────────────────
  // A read-only agent's command always asks for the 'read-only' policy, even
  // when the env says 'off' or 'workspace-write', so writes are refused at the
  // kernel level and cannot be evaded by obfuscated shell commands.
  const childEnv = spawnBaseOpts.env;
  const childTemp = childEnv['TMPDIR'] || childEnv['TMP'] || childEnv['TEMP'] || path.posix.join('/', 'tmp');
  const decision = resolveSandbox(command, context?.readOnlyBash === true, effectiveCwd, childTemp);
  if (decision.kind === 'unconfined') {
    // Warn before spawning, then run exactly like ordinary bash below.
    debugLog(`[bash] OS sandbox unavailable (${decision.cause.reason}): spawning WITHOUT filesystem isolation`);
    reportSandboxUnavailable(sandboxUnavailableWarning(decision.cause));
    onUnconfined?.(decision.cause);
  }
  if (decision.kind === 'sandboxed') {
    const { built: sandboxed, policy: sandboxPolicy } = decision;
    debugLog(
      `[bash] sandbox spawn: ${sandboxDescription(sandboxPolicy)}` +
        ` backend=${sandboxed.shell} policy=${sandboxPolicy}` +
        ` cwd=${effectiveCwd} temp=${childTemp}`,
    );
    // sandboxed.shell is the sandbox binary (sandbox-exec / bwrap).
    // sandboxed.args are the pre-command arguments.
    // sandboxed.command is the original shell command string, passed last.
    let proc: ChildProcess;
    try {
      proc = spawn(
        sandboxed.shell,
        [...sandboxed.args, sandboxed.command],
        spawnBaseOpts,
      );
    } catch (err) {
      if (isE2Big(err)) {
        // Sandbox profiles would need explicit read access to the temp file;
        // return an actionable error instead of a silent script-file bypass.
        throw new Error(e2bigActionableError(Buffer.byteLength(command, 'utf-8'), 'sandbox'));
      }
      throw err;
    }
    proc.unref();
    return proc;
  }

  // ── Unsandboxed path (also read-only agents on a host with no sandbox) ──
  // Cross-platform shell: on POSIX `resolveShell()` returns `{ shell: true }`
  // so Node picks `/bin/sh` as before. On Windows it returns a path to Git
  // Bash or PowerShell with the appropriate `-c`/`-Command` prefix arg so
  // POSIX-style commands the model emits actually work (cmd.exe would not).
  const shellResolution = resolveShell();

  // ── E2BIG fallback (POSIX only) ────────────────────────────────────────
  // On Linux, a single argv element > MAX_ARG_STRLEN (131,072 bytes) causes
  // spawn() to throw synchronously with { code: 'E2BIG' }. macOS raises the
  // same code when the total argv+env exceeds ARG_MAX (~1 MB). Both platforms
  // are fixed by writing the command to a temp script file and invoking the
  // shell on the file — the kernel keeps the inode open via the child's fd
  // table, so the file can be safely unlinked before the process exits.
  //
  // Windows: Git Bash / PowerShell have different invocation conventions and
  // line-ending semantics; we return an actionable error directing the model
  // to use write_file + bash instead of silently mis-executing the script.
  if (shellResolution.shell !== true) {
    // Windows path: explicit shell binary (Git Bash / PowerShell).
    let proc: ChildProcess;
    try {
      proc = spawn(shellResolution.shell, [...(shellResolution.args ?? []), command], spawnBaseOpts);
    } catch (err) {
      // Windows surfaces an oversized command line as ENAMETOOLONG.
      if (isWindowsCommandTooLong(err)) {
        throw new Error(e2bigActionableError(Buffer.byteLength(command, 'utf-8'), 'windows'));
      }
      throw err;
    }
    proc.unref();
    return proc;
  }

  // POSIX path: shell: true means Node will exec `/bin/sh -c <command>`.
  // Try the direct spawn first (fast path, works for the vast majority of
  // commands); fall back to the script-file approach only on E2BIG.
  let proc: ChildProcess;
  try {
    proc = spawn(command, { shell: true, ...spawnBaseOpts });
  } catch (err) {
    if (!isE2Big(err)) throw err;
    // E2BIG fallback: write the command to a temp script and run the same
    // shell on it. `shell: true` means /bin/sh on POSIX (Node's own choice),
    // so name it explicitly: a bare `sh` would be looked up on the child's
    // PATH and could be a different shell. The script file is deleted on the
    // child's 'close' event (safe on both Linux and macOS — see
    // spawnViaScriptFile for the rationale).
    debugLog(`[bash] E2BIG fallback: command ${Buffer.byteLength(command, 'utf-8')} bytes → script file`);
    proc = spawnViaScriptFile(command, spawnBaseOpts, '/bin/sh');
  }

  // unref() so Node's event loop doesn't hold open the process handle after
  // detach — belt-and-suspenders alongside detached: true.
  proc.unref();
  return proc;
}
