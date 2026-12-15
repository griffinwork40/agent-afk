import { access } from 'node:fs/promises';
import { execFileAsync } from '../../../utils/exec-file.js';
import type { ToolResult } from '../../providers/shared/tool-result.js';
import { headAndTail } from '../handlers/_output-cap.js';
import type { CliDriver, CliToolManifestEntry } from './types.js';

const CLI_OUTPUT_CAP_BYTES = 50_000;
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

/** Drivers supply data only. Subprocess options, lifetime and output limits stay here. */
export async function executeCliTool(
  driver: CliDriver,
  entry: CliToolManifestEntry,
  input: Record<string, unknown>,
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

async function run(
  driver: CliDriver,
  entry: CliToolManifestEntry,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolResult> {
  signal.throwIfAborted();
  if (!driver.isEnabled()) return failure('CLI tool is disabled.');
  const args = driver.buildArgs(entry, input);
  if ('error' in args) return failure(args.error);
  const binary = driver.resolveBinary();
  try {
    await access(binary);
  } catch {
    const hint = driver.binaryHint ? ` ${driver.binaryHint}` : '';
    return failure(`CLI binary not found at '${binary}'.${hint}`);
  }

  signal.throwIfAborted();
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(binary, args.argv, {
      shell: false,
      signal,
      timeout: CLI_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 10 * 1024 * 1024,
    }));
  } catch (err) {
    return processFailure(err);
  }
  signal.throwIfAborted();
  return { content: driver.parseOutput(stdout, entry), exitCode: 0, truncated: false };
}
