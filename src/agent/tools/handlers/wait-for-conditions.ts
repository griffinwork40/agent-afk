/**
 * Condition evaluators for the `wait_for` tool.
 *
 * Each evaluator takes a condition and an AbortSignal, then returns a
 * WaitResult indicating whether the condition is currently met. The poll
 * loop in `wait-for-poller.ts` calls these repeatedly until met or timeout.
 *
 * @module agent/tools/handlers/wait-for-conditions
 */

import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolveShell } from '../../../utils/resolve-shell.js';
import { guardedFetch } from '../../../http-client/egress-guard.js';
import { analyzeCommand } from '../../command-classifier.js';
import { pollRefusalReason } from './wait-for-command-policy.js';
import { resolveAndContain } from './_cwd-utils.js';
import type { SpawnedPidRegistry } from './pid-registry.js';
import { errorMessage, extractEgressBlockedError, fetchFailedMessage, isErrnoCode } from '../../../utils/errors.js';

/** Union of all condition shapes. */
export type WaitCondition =
  | UrlCondition
  | FileCondition
  | ProcessCondition
  | CommandCondition;

export interface UrlCondition {
  type: 'url';
  url: string;
  method?: 'HEAD' | 'GET';
  expected_status?: number;
  body_contains?: string;
}

export interface FileCondition {
  type: 'file';
  path: string;
  content_contains?: string;
  /** Workspace root used for denylist check and containment. Set by the handler context. */
  workspaceRoot?: string;
}

export interface ProcessCondition {
  type: 'process';
  pid: number;
}

export interface CommandCondition {
  type: 'command';
  command: string;
  cwd?: string;
  /** Condition is met when the command exits 0 AND stdout contains this substring. */
  stdout_contains?: string;
  /** Condition is met when the command exits 0 AND stdout (trimmed) equals this string exactly. */
  stdout_equals?: string;
}

/** Result of a single condition evaluation. */
export interface WaitResult {
  /** True when the condition has been satisfied. */
  met: boolean;
  /** Human-readable detail for the response message. */
  detail: string;
  /** Condition-specific metadata (HTTP status, file stat, exit code, etc). */
  data?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// URL evaluator
// ---------------------------------------------------------------------------

export async function evaluateUrl(
  cond: UrlCondition,
  signal: AbortSignal,
): Promise<WaitResult> {
  // guardedFetch validates the URL before the first request AND re-validates
  // every redirect hop, closing the TOCTOU gap where a public URL 302s to a
  // private IP after the initial check. The separate assertEgressAllowed call
  // is intentionally removed: guardedFetch performs that check internally.
  const method = cond.method ?? 'HEAD';
  let response: Response;
  try {
    response = await guardedFetch(globalThis.fetch, cond.url, { method, signal });
  } catch (err) {
    // EgressBlockedError surfaces as "SSRF blocked:" to preserve the existing
    // detail prefix callers may match on. Also handles the connect-time case
    // where undici wraps EgressBlockedError as TypeError('fetch failed', {cause}).
    const blocked = extractEgressBlockedError(err);
    if (blocked !== null) {
      return {
        met: false,
        detail: `SSRF blocked: ${blocked.message}`,
        data: { blocked: true },
      };
    }
    const msg = fetchFailedMessage(err);
    return { met: false, detail: `fetch error: ${msg}` };
  }

  const { status } = response;
  const data: Record<string, unknown> = { status };

  // Status check: default = any 2xx.
  const statusOk = cond.expected_status !== undefined
    ? status === cond.expected_status
    : status >= 200 && status < 300;

  if (!statusOk) {
    return { met: false, detail: `HTTP ${status} (want ${cond.expected_status ?? '2xx'})`, data };
  }

  // Optional body substring match — only applies when method allows body.
  if (cond.body_contains !== undefined) {
    const body = await response.text().catch(() => '');
    data['bodyLength'] = body.length;
    if (!body.includes(cond.body_contains)) {
      return { met: false, detail: `body does not contain "${cond.body_contains}"`, data };
    }
  } else if (method === 'HEAD') {
    // No body to read for HEAD; drain nothing.
    await response.body?.cancel().catch(() => undefined);
  }

  return { met: true, detail: `HTTP ${status}`, data };
}

// ---------------------------------------------------------------------------
// File evaluator
// ---------------------------------------------------------------------------

export async function evaluateFile(cond: FileCondition, signal?: AbortSignal): Promise<WaitResult> {
  // H-2: Apply the same read-denylist and workspace-containment checks used by
  // read_file so the model cannot read /etc/passwd, ~/.aws/credentials, etc. via
  // wait_for. resolveAndContain throws on a denylist hit or a path outside the
  // workspace root, which we surface as a met:false result rather than a thrown
  // error so the poll loop can report it cleanly.
  let safePath: string;
  try {
    // Build a minimal synthetic context carrying workspaceRoot as resolveBase
    // so resolveAndContain applies containment (when set) and the read-denylist
    // floor (always). When workspaceRoot is absent the session is unconfined and
    // only the denylist floor fires, matching read_file's unconfined behaviour.
    const ctx = cond.workspaceRoot
      ? { resolveBase: cond.workspaceRoot }
      : undefined;
    safePath = resolveAndContain(cond.path, ctx, 'read');
  } catch (err) {
    const msg = errorMessage(err);
    return { met: false, detail: `path rejected: ${msg}`, data: { blocked: true } };
  }

  let stat: { mtimeMs: number; size: number };
  try {
    const s = await fs.stat(safePath);
    stat = { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return { met: false, detail: `file not found: ${cond.path}` };
  }

  if (cond.content_contains !== undefined) {
    let content: string;
    try {
      // M-2: pass the per-poll AbortSignal so a stalled read is aborted with
      // the poll deadline, not left hanging past the overall timeout.
      content = await fs.readFile(safePath, { encoding: 'utf8', signal });
    } catch (err) {
      const msg = errorMessage(err);
      return { met: false, detail: `read error: ${msg}`, data: stat };
    }
    if (!content.includes(cond.content_contains)) {
      return {
        met: false,
        detail: `file exists but does not contain "${cond.content_contains}"`,
        data: stat,
      };
    }
  }

  return { met: true, detail: `file exists (${stat.size} bytes)`, data: stat };
}

// ---------------------------------------------------------------------------
// Process evaluator
// ---------------------------------------------------------------------------

/**
 * Evaluate whether a process condition is met (the target PID has exited).
 *
 * @param cond - The process condition, containing the PID to probe.
 * @param registry - Optional session-scoped PID registry. When supplied,
 *   only PIDs registered in it (i.e. processes spawned by this session's
 *   bash tool) are probed. Any PID not in the registry is rejected with
 *   `blocked: true` to prevent the model from leaking process-liveness
 *   information for arbitrary host PIDs (#1430).
 *   When absent (legacy / unconfined callers), any PID > 1 is probed —
 *   the pre-registry behaviour is preserved for back-compat.
 */
export function evaluateProcess(
  cond: ProcessCondition,
  registry?: SpawnedPidRegistry,
): WaitResult {
  // M-1: Restrict PIDs to positive integers > 1. PID 0 and PID 1 are special
  // system processes (PID 0 = scheduler, PID 1 = init/launchd). Probing them
  // via kill(pid, 0) is an information-disclosure channel and serves no
  // legitimate wait_for use case.
  if (!Number.isInteger(cond.pid) || cond.pid <= 1) {
    return {
      met: false,
      detail: `pid ${cond.pid} is not a valid target (must be integer > 1)`,
      data: { pid: cond.pid, blocked: true },
    };
  }

  // #1430: Registry gate — reject PIDs the session did not spawn.
  // When a registry is provided (all new session paths supply one), the PID
  // must appear in it. An unregistered PID returns blocked:true so the model
  // gets a clear, stable signal rather than silently receiving stale info.
  if (registry !== undefined && !registry.has(cond.pid)) {
    return {
      met: false,
      detail: `pid ${cond.pid} is not a session-owned process (not in spawned PID registry)`,
      data: { pid: cond.pid, blocked: true },
    };
  }

  try {
    // Signal 0 tests process existence without sending a real signal.
    process.kill(cond.pid, 0);
    // kill did NOT throw → process is still alive.
    return { met: false, detail: `pid ${cond.pid} is still alive`, data: { pid: cond.pid } };
  } catch (err) {
    // ESRCH = no such process → it has exited (condition met).
    // EPERM = exists but we lack permission to signal it → still alive.
    if (isErrnoCode(err, 'ESRCH')) {
      return { met: true, detail: `pid ${cond.pid} has exited`, data: { pid: cond.pid } };
    }
    const code = (err instanceof Error && 'code' in err) ? String((err as { code: unknown }).code) : undefined;
    return { met: false, detail: `pid ${cond.pid} is alive (${code ?? 'unknown'})`, data: { pid: cond.pid } };
  }
}

// ---------------------------------------------------------------------------
// Command evaluator
// ---------------------------------------------------------------------------

export async function evaluateCommand(
  cond: CommandCondition,
  signal?: AbortSignal,
): Promise<WaitResult> {
  // Invariant: retain the bash classifier's high-risk veto. Only wait_for gets
  // the tokenized read-only supplement; unknown commands still fail closed.
  const cwd = cond.cwd ?? process.cwd();
  const analysis = analyzeCommand(cond.command);
  // `isBackgroundBashLaunch` promotes safe→medium for `run_in_background:true`
  // bash calls, but CommandCondition has no `run_in_background` field, so that
  // path is intentionally dropped here — it can never apply.
  const risk = analysis.risk.level;
  // pollRefusalReason owns the whole gate (background `&`, syntax, mutation,
  // per-command argv, read-only supplement); see its Invariant.
  const reason = pollRefusalReason(cond.command, risk, cwd, analysis);
  if (reason !== undefined) {
    return {
      met: false,
      detail: `command blocked by risk classifier (${risk} risk): ${reason}: ${cond.command}. Use wait_for type=file for file existence/content, type=url for HTTP probes, or a simple read-only command without redirects or substitutions.`,
      data: { command: cond.command, blocked: true },
    };
  }

  // Spawn the command via resolveShell() so Windows (Git Bash / PowerShell)
  // and POSIX use the same shell as the bash tool. stdout is captured into a
  // buffer; stderr is ignored (matching the previous execSync behaviour).
  // The signal here is NOT the per-poll signal from the poller: the handler
  // builds a dedicated per-command signal (session signal OR 30 s timeout,
  // whichever fires first) so the child is not killed after a single
  // poll_interval_ms when the command legitimately takes longer.
  let stdout: Buffer;
  let exitCode: number | null;
  try {
    ({ stdout, exitCode } = await spawnCollect(cond.command, cwd, signal));
  } catch {
    // spawnCollect only rejects when the AbortSignal fires.
    return {
      met: false,
      detail: `command aborted`,
      data: { command: cond.command, timedOut: true },
    };
  }

  if (exitCode !== 0) {
    return {
      met: false,
      detail: `command exited ${exitCode ?? -1}`,
      data: { command: cond.command, exitCode: exitCode ?? -1 },
    };
  }

  // Output condition checks — evaluated in Node after the allowlisted command runs.
  // Both stdout_contains and stdout_equals operate on the decoded stdout string.
  if (cond.stdout_contains !== undefined || cond.stdout_equals !== undefined) {
    const out = stdout.toString('utf8');
    if (cond.stdout_contains !== undefined && !out.includes(cond.stdout_contains)) {
      return {
        met: false,
        detail: `command exited 0 but stdout does not contain "${cond.stdout_contains}"`,
        data: { command: cond.command, exitCode: 0 },
      };
    }
    if (cond.stdout_equals !== undefined && out.trim() !== cond.stdout_equals) {
      return {
        met: false,
        detail: `command exited 0 but stdout (trimmed) does not equal "${cond.stdout_equals}"`,
        data: { command: cond.command, exitCode: 0 },
      };
    }
  }

  return { met: true, detail: `command exited 0`, data: { command: cond.command } };
}

// ---------------------------------------------------------------------------
// Internal helper — spawn shell and collect stdout
// ---------------------------------------------------------------------------

/** `execSync`'s default `maxBuffer`: more stdout than this is a condition miss. */
const MAX_STDOUT_BYTES = 1024 * 1024;

interface SpawnResult {
  stdout: Buffer;
  /** `null` when there is no exit code: spawn failure, stdout overflow, or signal death. */
  exitCode: number | null;
}

/**
 * Run `command` via the platform shell (resolveShell) and collect stdout.
 *
 * Resolves with `{ stdout, exitCode }` on normal exit (including non-zero).
 * Resolves with `exitCode: null` when the child cannot be spawned or writes
 * more than {@link MAX_STDOUT_BYTES}, which the caller reports as
 * `command exited -1`, as it did when this was `execSync`.
 * Rejects only when `signal` is aborted before the child exits, after sending
 * SIGTERM to the child.
 */
function spawnCollect(
  command: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }

    // Guard against double-settlement: `error` or a stdout overflow can fire
    // before `close`, so without this flag `finish` would be called twice.
    // A second `resolve` is a no-op today, but any future side effect added
    // to `finish` would run twice without the guard.
    let settled = false;

    function onAbort(): void {
      stop();
      reject(signal?.reason ?? new Error('aborted'));
    }

    const finish = (exitCode: number | null, stdout: Buffer = Buffer.alloc(0)): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({ stdout, exitCode });
    };

    let child: ReturnType<typeof spawnShell>;
    try {
      child = spawnShell(command, cwd);
    } catch {
      // spawn throws synchronously for some failures (e.g. ENOTDIR, E2BIG).
      resolve({ stdout: Buffer.alloc(0), exitCode: null });
      return;
    }

    // Destroying the pipe also stops pipeline members that outlive the shell.
    const stop = (): void => {
      child.kill('SIGTERM');
      child.stdout?.destroy();
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    // Attach before touching stdout: on EMFILE/ENFILE Node returns a child with
    // no stdout and emits `error` on the next tick. `close` may follow `error`;
    // the settled guard above ensures only the first call wins.
    child.on('error', () => finish(null));

    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_STDOUT_BYTES) {
        chunks.length = 0;
        stop();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });

    child.on('close', (code) => finish(code, Buffer.concat(chunks)));
  });
}

/**
 * When `shell` is true (POSIX), Node routes the command string through the
 * platform default shell. When it is a path (Windows Git Bash / PowerShell),
 * invoke it explicitly with the resolver-supplied args prefix.
 */
function spawnShell(command: string, cwd: string) {
  const { shell, args = [] } = resolveShell();
  return shell === true
    ? spawn(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'ignore'] })
    : spawn(shell, [...args, command], { cwd, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
}
