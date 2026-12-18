import { access } from 'node:fs/promises';
import { execFileAsync } from '../../../utils/exec-file.js';
import type { ToolResult } from '../../providers/shared/tool-result.js';
import { headAndTail } from '../handlers/_output-cap.js';
import type { CliDriver, CliInvoke, CliToolManifestEntry } from './types.js';

export const CLI_OUTPUT_CAP_BYTES = 50_000;
const CLI_TIMEOUT_MS = 30_000;

function failure(content: string): ToolResult {
  return { content, isError: true };
}

function processFailure(err: unknown): ToolResult {
  // execFile's message may contain the complete argv. Only return child output.
  const e = err as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string } | null;
  if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return { ...failure('CLI output exceeded the process buffer limit.'), truncated: true };
  }
  if (e?.killed || e?.code === 'ETIMEDOUT') return failure('Tool execution timed out.');
  const exitCode = typeof e?.code === 'number' ? e.code : undefined;
  const text = (e?.stderr || e?.stdout || '').trim();
  if (exitCode === undefined) return failure(text || 'CLI execution failed.');
  return { ...failure(text || `CLI exited with code ${exitCode}`), exitCode };
}

/** One bounded launch path for both single commands and driver-orchestrated calls. */
function bindInvoke(driver: CliDriver, entry: CliToolManifestEntry, signal: AbortSignal): CliInvoke {
  return async (argv, authorize) => {
    signal.throwIfAborted();
    const binary = driver.resolveBinary();
    if (!binary) throw Object.assign(new Error('Missing binary'), { code: 'ENOENT' });
    await access(binary);
    signal.throwIfAborted();
    // Policy may have changed during access or between calls in a batch.
    if (!driver.isEnabled() || driver.isVisible?.(entry) === false || authorize?.() === false) {
      throw new Error('CLI tool is disabled.');
    }
    const { stdout } = await execFileAsync(binary, argv, {
      shell: false,
      env: driver.childEnv?.(),
      signal,
      timeout: CLI_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 10 * 1024 * 1024,
    });
    signal.throwIfAborted();
    return stdout;
  };
}

async function run(driver: CliDriver, entry: CliToolManifestEntry, input: unknown, signal: AbortSignal): Promise<ToolResult> {
  signal.throwIfAborted();
  if (!driver.isEnabled()) return failure('CLI tool is disabled.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) return failure('Expected tool arguments.');
  const rec = input as Record<string, unknown>;
  const invoke = bindInvoke(driver, entry, signal);
  if ('execute' in driver) return driver.execute(entry, rec, invoke, signal);
  const args = driver.buildArgs(entry, rec);
  if ('error' in args) return failure(args.error);
  let stdout: string;
  try {
    stdout = await invoke(args.argv);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return failure(`CLI binary not found. ${driver.binaryHint ?? ''}`.trim());
    }
    return processFailure(err);
  }
  return { content: driver.parseOutput(stdout, entry), exitCode: 0, truncated: false };
}

export async function executeCliTool(
  driver: CliDriver,
  entry: CliToolManifestEntry,
  input: unknown,
  signal: AbortSignal,
): Promise<ToolResult> {
  const start = Date.now();
  let result: ToolResult;
  try {
    result = await run(driver, entry, input, signal);
  } catch {
    // A driver exception may expose configuration or untrusted input.
    result = failure('CLI driver failed.');
  }
  if (signal.aborted) result = failure('Tool execution was cancelled.');
  const content = headAndTail(result.content, CLI_OUTPUT_CAP_BYTES);
  if (content !== result.content) result = { ...result, content, truncated: true };
  return { ...result, durationMs: Date.now() - start };
}
