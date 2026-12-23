/** Shared export formatting and destination policy for the REPL and CLI. */
import { mkdir } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, extname } from 'node:path';
import { getAfkHome } from '../paths.js';
import { renderSessionMarkdown } from './slash/commands/export.render-md.js';
import { renderSessionHtml } from './slash/commands/export.render-html.js';
import type { SessionStats } from './slash/types.js';
import { EMPTY_SUBAGENT_TREE, type SubagentTree } from './session-export.subagent-loader.js';

export type ExportFormat = 'md' | 'html';

// Re-export so callers can build a tree and pass it back in.
export type { SubagentTree } from './session-export.subagent-loader.js';
export { loadSubagentTree, EMPTY_SUBAGENT_TREE } from './session-export.subagent-loader.js';

/**
 * Render `stats` to the requested format, optionally nesting child subagent
 * transcripts under their dispatch tool calls.
 *
 * When `tree` is omitted the render falls back to `EMPTY_SUBAGENT_TREE`
 * (no child nesting), preserving backward compatibility with all existing
 * callers that do not pass a tree.
 */
export function renderSessionExport(stats: SessionStats, format: ExportFormat, tree?: SubagentTree): string {
  const resolved = tree ?? EMPTY_SUBAGENT_TREE;
  return format === 'html' ? renderSessionHtml(stats, resolved) : renderSessionMarkdown(stats, resolved);
}

/**
 * Returns the resolved absolute output path.
 * When the caller supplied an explicit path without the expected extension,
 * the second element of the tuple is a hint string suitable for display;
 * otherwise it is undefined.
 */
export async function resolveExportOutputPath(
  format: ExportFormat,
  explicit: string | undefined,
  sessionId: string | undefined,
): Promise<string>;
export async function resolveExportOutputPath(
  format: ExportFormat,
  explicit: string | undefined,
  sessionId: string | undefined,
  returnHint: true,
): Promise<[string, string | undefined]>;
export async function resolveExportOutputPath(
  format: ExportFormat,
  explicit: string | undefined,
  sessionId: string | undefined,
  returnHint?: true,
): Promise<string | [string, string | undefined]> {
  const ext = `.${format}`;
  if (explicit) {
    // Defense-in-depth: reject traversal sequences before resolve() normalises
    // them. The traversal guard below (relToCwd / relToHome check) is the
    // primary enforcement layer; this is a second independent check.
    if (explicit.split(/[/\\]/).some(c => c === '..')) {
      throw new Error(`--out path must not contain traversal sequences (..)`);
    }
    const resolved = resolve(explicit);
    const cwd = process.cwd();
    const home = getAfkHome();
    const relToCwd = relative(cwd, resolved);
    const relToHome = relative(home, resolved);
    if (
      (relToCwd.startsWith('..') || isAbsolute(relToCwd)) &&
      (relToHome.startsWith('..') || isAbsolute(relToHome))
    ) {
      throw new Error(`--out path must be inside the current directory or AFK_HOME`);
    }
    const hint = !extname(resolved)
      ? `Tip: the output path has no extension — did you mean ${resolved}${ext}?`
      : undefined;
    if (returnHint) return [resolved, hint];
    return resolved;
  }
  const exportDir = join(getAfkHome(), 'exports');
  await mkdir(exportDir, { recursive: true });
  const defaultPath = join(exportDir, `${sessionId ?? `session-${Date.now()}`}${ext}`);
  if (returnHint) return [defaultPath, undefined];
  return defaultPath;
}
