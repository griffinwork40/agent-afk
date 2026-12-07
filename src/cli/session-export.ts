/** Shared export formatting and destination policy for the REPL and CLI. */
import { mkdir } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { getAfkHome } from '../paths.js';
import { renderSessionMarkdown } from './slash/commands/export.render-md.js';
import { renderSessionHtml } from './slash/commands/export.render-html.js';
import type { SessionStats } from './slash/types.js';

export type ExportFormat = 'md' | 'html';

export function renderSessionExport(stats: SessionStats, format: ExportFormat): string {
  return format === 'html' ? renderSessionHtml(stats) : renderSessionMarkdown(stats);
}

export async function resolveExportOutputPath(
  format: ExportFormat,
  explicit: string | undefined,
  sessionId: string | undefined,
): Promise<string> {
  const ext = `.${format}`;
  if (explicit) {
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
    return resolved;
  }
  const exportDir = join(getAfkHome(), 'exports');
  await mkdir(exportDir, { recursive: true });
  return join(exportDir, `${sessionId ?? `session-${Date.now()}`}${ext}`);
}
