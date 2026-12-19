/**
 * The one definition of "which input key names the file" for read-only file
 * tools that tolerate `path` in place of `file_path`.
 *
 * `grep`, `glob` and `list_directory` take `path`; `read_file` and
 * `extract_document` take `file_path`. Models mix the two up. The read
 * handlers accept `path` when `file_path` is absent, and the path-approval
 * hook and the denial circuit breaker must look at the same key, or the hook
 * would skip a call that the handler then executes.
 *
 * `file_path` always wins when it is present, whatever its type, so a wrong
 * `file_path` is reported as an error and never silently replaced.
 *
 * @module agent/tools/handlers/_file-path-arg
 */

/** Returns the raw (unvalidated) file argument: `file_path`, or `path` as its stand-in. */
export function filePathArgWithPathAlias(input: Record<string, unknown>): unknown {
  if (input['file_path'] === undefined && typeof input['path'] === 'string') return input['path'];
  return input['file_path'];
}
