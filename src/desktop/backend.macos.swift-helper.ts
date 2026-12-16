/**
 * Swift input helper for the macOS desktop backend (Tranche 3M).
 *
 * Compiles `swift/afk-desktop-input.swift` on first use, caches the binary at
 * `~/.afk/bin/afk-desktop-input` keyed by source hash, and invokes it with a
 * JSON action payload on stdin. Split out of `backend.macos.ts` to keep that
 * file under the 350-code-line ceiling.
 *
 * @module desktop/backend.macos.swift-helper
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdir, writeFile, stat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DesktopBackendError } from './types.js';
import type { DesktopInputAborted } from './types.js';
import { getAfkBinDir } from '../paths.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Swift helper — compile-on-demand, cached by source hash
// ---------------------------------------------------------------------------

/** Resolved once per process; subsequent calls skip compilation. */
let helperReadyPromise: Promise<string> | null = null;

/** Options for `ensureSwiftHelper` — primarily for test injection. */
export interface SwiftHelperOptions {
  /** Override the Swift source path (for tests). Defaults to the bundled source. */
  sourcePath?: string;
}

/**
 * Ensure the Swift helper binary is compiled and up-to-date.
 * Returns the path to the binary.
 * Cached: only the first successful call compiles; a rejected compile is
 * evicted so the next call retries.
 */
export function ensureSwiftHelper(opts: SwiftHelperOptions = {}): Promise<string> {
  if (!helperReadyPromise) {
    const pending = compileSwiftHelper(opts);
    helperReadyPromise = pending;
    // Do not cache a failure: a transient compile error must not disable
    // every desktop input tool until the process restarts.
    pending.catch(() => {
      if (helperReadyPromise === pending) helperReadyPromise = null;
    });
  }
  return helperReadyPromise;
}

/** Reset the cache (for tests that need to force recompilation). */
export function resetSwiftHelperCache(): void {
  helperReadyPromise = null;
}

/** Directory holding the bundled Swift sources; the only place `swiftc` may compile from. */
const SWIFT_SOURCE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'swift');

/**
 * Resolve `candidate` (following symlinks) and assert it is a `.swift` file
 * inside this package's own `swift/` directory. Prevents an injected
 * `sourcePath` from pointing `swiftc` at arbitrary code elsewhere on disk.
 */
export async function resolveSwiftSourcePath(candidate: string): Promise<string> {
  let resolved: string;
  let root: string;
  try {
    resolved = await realpath(candidate);
    root = await realpath(SWIFT_SOURCE_DIR);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DesktopBackendError(
      `Could not read Swift helper source at ${candidate}: ${msg}`,
      'INPUT_FAILED',
    );
  }
  const rel = relative(root, resolved);
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  if (!inside || extname(resolved) !== '.swift') {
    throw new DesktopBackendError(
      `Refusing to compile Swift helper source outside ${root}: ${resolved}`,
      'INPUT_FAILED',
    );
  }
  return resolved;
}

async function compileSwiftHelper(opts: SwiftHelperOptions = {}): Promise<string> {
  const sourcePath = await resolveSwiftSourcePath(
    opts.sourcePath ?? join(SWIFT_SOURCE_DIR, 'afk-desktop-input.swift'),
  );

  const binDir = getAfkBinDir();
  const binaryPath = join(binDir, 'afk-desktop-input');
  const hashPath = join(binDir, 'afk-desktop-input.sha256');

  // Read Swift source and compute hash.
  let sourceBytes: Buffer;
  try {
    sourceBytes = await readFile(sourcePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DesktopBackendError(
      `Could not read Swift helper source at ${sourcePath}: ${msg}`,
      'INPUT_FAILED',
    );
  }
  const sourceHash = createHash('sha256').update(sourceBytes).digest('hex');

  // Check whether the cached binary matches the source hash.
  try {
    await stat(binaryPath);
    const cachedHash = (await readFile(hashPath, 'utf8')).trim();
    if (cachedHash === sourceHash) {
      return binaryPath;
    }
  } catch {
    // Binary or hash file missing — fall through to compile.
  }

  // Create ~/.afk/bin/ if needed.
  await mkdir(binDir, { recursive: true });

  // Compile the Swift helper.
  try {
    await execFileAsync('swiftc', ['-O', '-o', binaryPath, sourcePath], {
      timeout: 60_000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DesktopBackendError(
      `Swift compilation failed: ${msg}\n` +
      `Install Xcode Command Line Tools: xcode-select --install`,
      'INPUT_FAILED',
    );
  }

  // Write hash file so the next call can skip compilation.
  await writeFile(hashPath, sourceHash, 'utf8');

  return binaryPath;
}

/**
 * Invoke the Swift helper binary with a JSON action payload.
 * Maps exit codes and stderr error codes to `DesktopBackendError`.
 * Returns the parsed stdout JSON on success.
 * Returns `DesktopInputAborted` when the signal fires.
 */
export async function invokeSwiftHelper(
  action: Record<string, unknown>,
  signal?: AbortSignal,
  opts: SwiftHelperOptions = {},
): Promise<Record<string, unknown> | DesktopInputAborted> {
  if (signal?.aborted) {
    return { aborted: true as const, reason: String(signal.reason ?? 'aborted') };
  }

  const binaryPath = await ensureSwiftHelper(opts);
  // First-use compilation can take up to 60s; honour a cancel that arrived
  // meanwhile instead of performing the input action anyway.
  if (signal?.aborted) {
    return { aborted: true as const, reason: String(signal.reason ?? 'aborted') };
  }
  const inputJson = JSON.stringify(action);

  let stdout = '';
  let stderr = '';
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Desktop input helper timed out after 10s'));
      }, 10_000);

      child.on('close', (code) => {
        clearTimeout(timer);
        stdout = Buffer.concat(stdoutChunks).toString('utf8');
        stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (code === 0) {
          resolve();
        } else {
          const err = new Error(`Helper exited with code ${code}`);
          (err as NodeJS.ErrnoException & { stderr?: string; stdout?: string }).stderr = stderr;
          (err as NodeJS.ErrnoException & { stderr?: string; stdout?: string }).stdout = stdout;
          reject(err);
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      if (signal) {
        signal.addEventListener('abort', () => { child.kill(); }, { once: true });
      }

      child.stdin.write(inputJson, 'utf8');
      child.stdin.end();
    });
  } catch (err) {
    if (signal?.aborted) {
      return { aborted: true as const, reason: String(signal.reason ?? 'aborted') };
    }
    // Extract stderr from the error object when available.
    const errObj = err as Record<string, unknown>;
    stderr = typeof errObj['stderr'] === 'string' ? errObj['stderr'] : stderr;
    stdout = typeof errObj['stdout'] === 'string' ? errObj['stdout'] : stdout;
    const combined = (stderr || stdout || (err instanceof Error ? err.message : String(err))).trim();

    // Parse structured JSON error from stderr.
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    try {
      const parsed = JSON.parse(combined) as Record<string, unknown>;
      errorCode = typeof parsed['error'] === 'string' ? parsed['error'] : undefined;
      errorMessage = typeof parsed['message'] === 'string' ? parsed['message'] : undefined;
    } catch {
      // Not JSON — use raw stderr.
    }

    if (errorCode === 'DISPLAY_NOT_FOUND') {
      throw new DesktopBackendError(
        errorMessage ?? 'Display not found.',
        'DISPLAY_NOT_FOUND',
      );
    }
    if (errorCode === 'ACCESSIBILITY_DENIED') {
      throw new DesktopBackendError(
        errorMessage ??
          'Accessibility permission is required for input tools. ' +
          'Grant it in System Settings → Privacy & Security → Accessibility, then retry.',
        'ACCESSIBILITY_DENIED',
      );
    }
    throw new DesktopBackendError(
      (errorMessage ?? combined) || 'Desktop input helper exited with an error.',
      'INPUT_FAILED',
    );
  }

  // Parse stdout JSON.
  try {
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  } catch {
    throw new DesktopBackendError(
      `Desktop input helper produced unparseable output: ${stdout.slice(0, 200)}`,
      'INPUT_FAILED',
    );
  }
}
