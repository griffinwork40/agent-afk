/**
 * Shared FS error → tool result helper for tool handlers.
 *
 * Converts well-known Node.js filesystem error codes (`ENOENT`, `EACCES`,
 * `ENOTDIR`, `EISDIR`) into structured tool-result objects. Returns `undefined` for
 * unrecognised errors so the caller can rethrow or apply its own fallback.
 *
 * @module agent/tools/handlers/_fs-error
 */

import type { ToolFailureClass } from '../../trace/types.js';

/**
 * Translate a filesystem error into a tool-result object, or return
 * `undefined` when the error code is not one this helper recognises.
 *
 * Contract:
 *   - `err` is the raw caught value (may be anything).
 *   - `path` is the resolved filesystem path the operation targeted.
 *   - `entityType` qualifies the noun used in ENOENT messages
 *     ('File', 'Directory', 'Path', …). Defaults to `'Path'`.
 *   - `operation` is `'read'` (default) or `'write'`. Write callers receive
 *     a tailored EISDIR hint because "use glob to find files" is irrelevant
 *     when the target was intended as a write destination.
 *   - Returns `undefined` for unrecognised errors — the caller is
 *     responsible for rethrowing or producing a generic error result.
 *   - `EISDIR` results carry `failureClass: 'no-such-target'`. Callers must
 *     return the object unmodified so the class reaches the tool lane.
 */
export function fsErrorToToolResult(
  err: unknown,
  path: string,
  entityType: string = 'Path',
  operation: 'read' | 'write' = 'read',
): { content: string; isError: true; failureClass?: ToolFailureClass } | undefined {
  if (!(err instanceof Error)) return undefined;

  const code = (err as Error & { code?: string }).code;

  if (code === 'ENOENT') {
    return { content: `${entityType} not found: ${path}`, isError: true };
  }

  if (code === 'EACCES') {
    return { content: `Permission denied: ${path}`, isError: true };
  }

  if (code === 'ENOTDIR') {
    return { content: `Not a directory: ${path}`, isError: true };
  }

  if (code === 'EISDIR') {
    // The hint names only `glob`: several read-only agent surfaces (research-agent
    // and the forks built from its base tool list) have `glob` but not
    // `list_directory`, and a hint naming a tool the caller lacks sends it nowhere.
    // Write callers receive a different hint because "use glob to find files" is
    // misleading when the path was intended as a write destination.
    // Classified benign because the caller supplied a bad reference, not because a
    // tool broke: nothing was read or written.
    const hint = operation === 'write'
      ? `${path} is a directory; supply a file path as the write target`
      : `${path} is a directory, not a file; use glob to find files within it`;
    return {
      content: hint,
      isError: true,
      failureClass: 'no-such-target',
    };
  }

  return undefined;
}
