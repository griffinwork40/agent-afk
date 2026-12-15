/**
 * Shared execution engine for CLI-adapter tools.
 *
 * Takes a driver, a manifest entry, parsed model input and an AbortSignal and
 * returns a ToolResult. Everything here is CLI-agnostic; per-binary policy,
 * argv shaping and output parsing come from the `CliDriver`.
 *
 * Contract:
 *   - A disabled driver, or a driver `prepare` refusal, returns before spawn.
 *   - Subprocesses run via `execFile` (never a shell), so argv is never subject
 *     to word-splitting or injection.
 *   - Binary existence is checked via `fs.access` before spawning.
 *   - The AbortSignal is wired to the child; a timeout kills it.
 *   - Raw output is buffered up to 10 MB; model-facing output is capped at
 *     50 KB (head+tail).
 *
 * @module agent/tools/cli-adapter/executor
 */

import { access } from 'node:fs/promises';
import { execFileAsync } from '../../../utils/exec-file.js';
import { headAndTail } from '../handlers/_output-cap.js';
import { buildArgv } from './argv.js';
import type { CliDriver, CliToolManifestEntry } from './types.js';
import type { ToolResult } from '../../providers/shared/tool-result.js';

/** Output cap for CLI tool results fed back to the model (50 KB). */
export const CLI_OUTPUT_CAP_BYTES = 50_000;

/** Hard buffer for raw child stdout/stderr (10 MB). */
export const CLI_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

/** Default per-invocation timeout when the driver sets none (2 minutes). */
export const CLI_DEFAULT_TIMEOUT_MS = 120_000;

type ExecError = Error & {
  stdout?: string;
  stderr?: string;
  code?: unknown;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
};

/** Map a rejected `execFile` call to a ToolResult. */
function spawnFailure(
  driver: CliDriver,
  err: unknown,
  signal: AbortSignal,
  timeoutMs: number,
  durationMs: number,
): ToolResult {
  if (signal.aborted) {
    return { content: 'Tool execution was cancelled.', isError: true, durationMs };
  }
  const e = err as ExecError;
  if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return {
      content: `${driver.displayName} output exceeded the ${CLI_MAX_BUFFER_BYTES} byte limit and was discarded.`,
      isError: true,
      durationMs,
    };
  }
  if (e.killed === true && e.signal) {
    return {
      content: `${driver.displayName} timed out after ${timeoutMs}ms and was terminated.`,
      isError: true,
      durationMs,
    };
  }
  const exitCode = typeof e.code === 'number' ? e.code : 1;
  const errText = (e.stderr || e.stdout || String(err)).trim();
  return {
    content: errText || `${driver.displayName} exited with code ${exitCode}`,
    isError: true,
    exitCode,
    durationMs,
  };
}

/** Cap model-facing text at {@link CLI_OUTPUT_CAP_BYTES}. */
function capOutput(text: string): { content: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') > CLI_OUTPUT_CAP_BYTES) {
    return { content: headAndTail(text, CLI_OUTPUT_CAP_BYTES), truncated: true };
  }
  return { content: text, truncated: false };
}

/**
 * Execute a single CLI-adapter manifest entry through its driver.
 *
 * @param driver - The binary-specific driver paired with the entry's manifest.
 * @param entry  - The manifest entry to run.
 * @param input  - Raw decoded JSON input from the model.
 * @param signal - Per-turn cancellation signal.
 */
export async function executeCliTool(
  driver: CliDriver,
  entry: CliToolManifestEntry,
  input: unknown,
  signal: AbortSignal,
): Promise<ToolResult> {
  const start = Date.now();
  const elapsed = (): number => Date.now() - start;
  const fail = (content: string): ToolResult => ({ content, isError: true, durationMs: elapsed() });

  const rec = (typeof input === 'object' && input !== null && !Array.isArray(input))
    ? (input as Record<string, unknown>)
    : {};

  if (!driver.isEnabled()) {
    return fail(`${driver.displayName} tools are not enabled. ${driver.enableHint}`);
  }

  // Driver policy runs before anything touches the filesystem or a process.
  const prepared = driver.prepare(entry, rec);
  if (!prepared.ok) return fail(prepared.error);

  const binary = driver.resolveBinary();
  try {
    await access(binary);
  } catch {
    return fail(`CLI binary not found at '${binary}'. ${driver.binaryHint}`);
  }

  const argvResult = buildArgv(entry, rec, driver.driverArgs);
  if ('error' in argvResult) return fail(argvResult.error);

  const args: string[] = [
    ...prepared.invocation.cmd,
    ...entry.forcedFlags,
    ...prepared.invocation.extraArgs,
    ...argvResult.argv,
  ];

  if (signal.aborted) return fail('Tool execution was cancelled.');

  const timeoutMs = driver.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS;
  let stdout: string;
  try {
    const result = await execFileAsync(binary, args, {
      signal,
      timeout: timeoutMs,
      maxBuffer: CLI_MAX_BUFFER_BYTES,
    } as Parameters<typeof execFileAsync>[2]);
    stdout = result.stdout;
  } catch (err: unknown) {
    return spawnFailure(driver, err, signal, timeoutMs, elapsed());
  }

  const { content, truncated } = capOutput(driver.parseOutput(stdout.trim()));
  return { content, truncated, exitCode: 0, durationMs: elapsed() };
}
