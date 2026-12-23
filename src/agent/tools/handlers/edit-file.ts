/**
 * Edit file tool handler.
 *
 * Performs string replacement editing on files. Validates that the old string
 * appears exactly once (unless replace_all is true), then writes the modified
 * content back to the file. Returns a brief diff context showing the change.
 *
 * @module agent/tools/handlers/edit-file
 */

import { validatedWriteTarget } from '../../file-checkpoint/write-policy.js';
import { env } from '../../../config/env.js';
import { readFile, writeFile, stat } from 'fs/promises';
import type { ToolHandler, ToolHandlerContext } from '../types.js';
import { assertNotDenylisted } from './write-denylist.js';
import { resolveAndContain } from './_cwd-utils.js';
import { computeLineDiff } from '../../../utils/diff.js';
import { errorMessage } from '../../../utils/errors.js';
import { sha256Hex } from './patch-validate.js';
import { isBlankInput } from '../subagent/optional-input.js';
import { appendLspDiagnostics } from './lsp-diagnostics.js';

/**
 * Input shape for the edit_file tool (validated at runtime).
 */
interface EditFileInput {
  file_path?: unknown;
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
  expected_hash?: unknown;
}

/**
 * Validate and parse edit_file tool input.
 * @throws if required fields are missing or have wrong type
 */
function parseEditFileInput(input: unknown): {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all: boolean;
  expected_hash: string | undefined;
} {
  if (typeof input !== 'object' || input === null) {
    throw new Error('Input must be an object');
  }

  const editInput = input as EditFileInput;

  if (typeof editInput.file_path !== 'string') {
    const receivedKeys = Object.keys(input as object);
    const keyHint = receivedKeys.length > 0 ? ` (received keys: ${receivedKeys.join(', ')})` : '';
    throw new Error(`Input must have a "file_path" field of type string${keyHint}`);
  }

  if (typeof editInput.old_string !== 'string') {
    throw new Error('Input must have an "old_string" field of type string');
  }

  if (typeof editInput.new_string !== 'string') {
    throw new Error('Input must have a "new_string" field of type string');
  }

  let replace_all = false;
  if (editInput.replace_all !== undefined) {
    if (typeof editInput.replace_all !== 'boolean') {
      throw new Error('replace_all must be a boolean');
    }
    replace_all = editInput.replace_all;
  }

  // Contract: a blank expected_hash ("", whitespace, null) means "no hash
  // precondition", not a malformed hash. Callers under OpenAI strict function
  // calling (the Responses API defaults `strict` to true) must emit every
  // schema property, so they send `expected_hash: ""` when they have none; a
  // blank precondition carries no caller intent, so it is dropped rather than
  // rejected. Opt-in per field, per optional-input.ts scope rules.
  let expected_hash: string | undefined;
  if (!isBlankInput(editInput.expected_hash)) {
    if (typeof editInput.expected_hash !== 'string') {
      throw new Error('expected_hash must be a string');
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(editInput.expected_hash)) {
      throw new Error(
        `expected_hash has invalid format: "${editInput.expected_hash}". Must match sha256:<64 hex chars>.`,
      );
    }
    expected_hash = editInput.expected_hash;
  }

  return {
    file_path: editInput.file_path,
    old_string: editInput.old_string,
    new_string: editInput.new_string,
    replace_all,
    expected_hash,
  };
}

/**
 * Count non-overlapping occurrences of a substring in a string.
 */
function countOccurrences(text: string, substring: string): number {
  if (substring.length === 0) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = text.indexOf(substring, pos)) !== -1) {
    count++;
    pos += substring.length;
  }
  return count;
}

/**
 * Execute a string replacement on a file.
 */
const editFileImpl = async (
  input: unknown,
  signal: AbortSignal,
  context: ToolHandlerContext | undefined,
  cwd: string | undefined,
): Promise<{ content: string; isError?: boolean }> => {
  // Check if aborted before we start.
  if (signal.aborted) {
    return {
      content: 'Aborted',
      isError: true,
    };
  }

  const { file_path: rawFilePath, old_string, new_string, replace_all, expected_hash } = parseEditFileInput(input);

  let file_path: string;
  try {
    file_path = resolveAndContain(rawFilePath, context, 'write', cwd);
  } catch (err) {
    return { content: errorMessage(err), isError: true };
  }

  try {
    // Denylist check — must run before the read so we never even open a
    // protected path (mirrors the write_file guard exactly).
    assertNotDenylisted(file_path, 'edit_file');
    const writeTarget = await validatedWriteTarget(file_path, context, cwd);

    // TOCTOU guard: record mtime before read; re-check before write so a
    // concurrent external edit is caught rather than silently clobbered.
    // Contract: both stat calls target the same resolved path so they measure
    // the same inode. The guard is best-effort on FAT/exFAT (1-second mtime
    // resolution) but catches the common case of a parallel agent or editor
    // write that finishes while we computed the replacement string.
    const statBefore = await stat(writeTarget);
    const mtimeBefore = statBefore.mtimeMs;

    // Read the file.
    const content = await readFile(writeTarget, 'utf-8');

    // Content-hash staleness gate: when the caller supplies expected_hash
    // (format "sha256:<64 hex chars>", already validated in parseEditFileInput),
    // verify the on-disk content matches before proceeding. This catches
    // stale-context overwrites where a prior patch_apply modified the file but
    // the caller's old_string comes from pre-patch context. Mirrors the same
    // gate in patch-validate.ts:179-200.
    if (expected_hash !== undefined) {
      const expectedHex = expected_hash.slice('sha256:'.length);
      const actualHex = sha256Hex(content);
      if (actualHex !== expectedHex) {
        return {
          content: `edit_file rejected: content hash mismatch for ${file_path}. Expected sha256:${expectedHex}, got sha256:${actualHex}. The file was modified since you last read it. Re-read the file before editing.`,
          isError: true,
        };
      }
    }

    // Count occurrences.
    const occurrences = countOccurrences(content, old_string);

    if (occurrences === 0) {
      return {
        content: `old_string not found in ${file_path}`,
        isError: true,
      };
    }

    if (occurrences > 1 && !replace_all) {
      return {
        content: `old_string matches ${occurrences} locations in ${file_path}. Use replace_all: true or provide more context.`,
        isError: true,
      };
    }

    // Perform replacement.
    let modified: string;
    if (replace_all) {
      // Replace all occurrences.
      modified = content.split(old_string).join(new_string);
    } else {
      // Replace the first (and only) occurrence.
      const firstIndex = content.indexOf(old_string);
      modified = content.slice(0, firstIndex) + new_string + content.slice(firstIndex + old_string.length);
    }

    // TOCTOU check: fail if the file was modified between our read and write.
    const statAfter = await stat(writeTarget);
    if (statAfter.mtimeMs !== mtimeBefore) {
      return {
        content: `edit_file aborted: ${file_path} was modified by another process between read and write (mtime changed). Re-read the file and retry.`,
        isError: true,
      };
    }

    // Invariant: rejected edits must never publish a restorable checkpoint.
    let snapshotWarning: string | undefined;
    if (context?.fileCheckpoint) {
      try {
        await context.fileCheckpoint.snapshotFile(writeTarget);
      } catch (snapErr) {
        snapshotWarning = `[edit_file] checkpoint snapshot failed (rewind unavailable for this file): ${errorMessage(snapErr)}`;
        console.warn(snapshotWarning);
      }
    }
    // Invariant: a retargeted link must not redirect an edit away from the
    // destination whose pre-edit bytes were validated and snapshotted.
    if (await validatedWriteTarget(writeTarget, context, cwd) !== writeTarget) {
      throw new Error(`edit_file destination changed before write: ${writeTarget}`);
    }
    await writeFile(writeTarget, modified, 'utf-8');

    // Build the model-facing result message. The diff itself rides on
    // `render.diff` (out-of-band) — keeping it out of `content` saves
    // tokens (model already supplied old_string + new_string) and lets
    // the renderer produce a richer multi-line block than a string allows.
    const baseMsg =
      occurrences === 1
        ? `Replaced 1 occurrence in ${file_path}`
        : `Replaced ${occurrences} occurrences in ${file_path}`;
    const lspSuffix = await appendLspDiagnostics(writeTarget, undefined, context?.resolveBase ?? cwd);
    const resultMsg = snapshotWarning
      ? `${baseMsg}\nWARNING: ${snapshotWarning}${lspSuffix}`
      : `${baseMsg}${lspSuffix}`;

    const _t0 = performance.now();
    const diff = computeLineDiff(content, modified);
    const _diffMs = performance.now() - _t0;
    if (_diffMs >= 500) {
      // Always warn in production — a 500 ms+ diff blocks the event loop.
      console.warn(`[edit_file] computeLineDiff took ${_diffMs.toFixed(1)}ms`);
    } else if (_diffMs >= 50 && env.AFK_DEBUG) {
      // Developer-only debug log for the 50–499 ms range.
      console.debug(`[edit_file] computeLineDiff took ${_diffMs.toFixed(1)}ms`);
    }

    return {
      content: resultMsg,
      ...(diff ? { render: { diff } } : {}),
    };
  } catch (err) {
    const errorMsg = errorMessage(err);
    return {
      content: `Error: ${errorMsg}`,
      isError: true,
    };
  }
};

/**
 * Create an `edit_file` handler closed over a session-specific base path.
 * See `createReadFileHandler` — `cwd` is the last resolve-base tier for
 * out-of-context invocations; a no-op on the dispatcher path. Issue #434.
 */
export function createEditFileHandler(cwd?: string): ToolHandler {
  return (input, signal, context) => editFileImpl(input, signal, context, cwd);
}

/** Bare `edit_file` handler with no session cwd (`createEditFileHandler()`). */
export const editFileHandler: ToolHandler = createEditFileHandler();
