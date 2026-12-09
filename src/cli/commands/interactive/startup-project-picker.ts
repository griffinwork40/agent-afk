/**
 * Startup project picker — shown at REPL boot when the user launches from
 * their home directory and recent sessions exist in other project directories.
 *
 * Runs BEFORE `bootstrapSession` and before the TerminalCompositor is armed,
 * so it owns raw stdin directly for the brief duration of the pick, then
 * restores cooked mode before returning. The compositor is never touched.
 *
 * UX shape:
 *
 *   Pick a project directory?
 *   ▸ ~/Projects/agent-afk          3h ago
 *     ~/Projects/goblin-portal       1d ago
 *     ~/Projects/my-app              3d ago
 *     + Stay in ~
 *
 *   ↑/↓ navigate · enter select · esc stay here
 *
 * Fires when ALL hold:
 *   1. process.cwd() === os.homedir()
 *   2. stdin and stdout are both TTYs
 *   3. --resume / --continue was not already supplied
 *
 * Project sources: session sidecar `cwd` fields only — no git scanning.
 * Paths are deduplicated, sorted by recency, filtered to existing directories,
 * capped at MAX_ENTRIES, and displayed tildified via formatCwd.
 *
 * Contract: never throws. All errors are swallowed so a corrupt session
 * directory cannot prevent the REPL from starting.
 */

import * as readline from 'node:readline';
import { homedir } from 'node:os';
import { existsSync, statSync } from 'node:fs';

import { palette } from '../../palette.js';
import { listSessions } from '../../session-store.js';
import { formatCwd } from '../../format-cwd.js';
import { sanitizeForDisplay } from '../../../utils/terminal-sanitize.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Cap the displayed project list at this many entries. */
const MAX_ENTRIES = 15;

// ---------------------------------------------------------------------------
// ANSI helpers (mirror startup-session-picker.ts exactly)
// ---------------------------------------------------------------------------

const ESC = '\x1b';
const CURSOR_UP = (n: number): string => `${ESC}[${n}A`;
const ERASE_LINE = `${ESC}[2K\r`;
const CURSOR_HIDE = `${ESC}[?25l`;
const CURSOR_SHOW = `${ESC}[?25h`;
const BOLD = (s: string): string => `${ESC}[1m${s}${ESC}[0m`;
const DIM = (s: string): string => `${ESC}[2m${s}${ESC}[0m`;
const BRAND = (s: string): string => `${ESC}[36m${s}${ESC}[0m`; // cyan

const GLYPH_CURSOR = '▸';
const GLYPH_GUTTER = ' ';

// ---------------------------------------------------------------------------
// Time formatting
// ---------------------------------------------------------------------------

function fmtWhen(ts: number): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '';
  const diffMs = Date.now() - ts;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 30) return `${diffD}d ago`;
  const d = new Date(ts);
  const mon = d.toLocaleString('en-US', { month: 'short' });
  return `${mon} ${d.getDate()}`;
}

// ---------------------------------------------------------------------------
// Project entry collection (session sidecars only — no git scanning)
// ---------------------------------------------------------------------------

interface ProjectEntry {
  /** Absolute path to the project directory. */
  path: string;
  /** Most recent session savedAt for this directory, used for sorting. */
  savedAt: number;
  /** Tildified display label. */
  label: string;
  /** Human-readable relative time string. */
  when: string;
}

/**
 * Walk session sidecars and collect unique project directories.
 * - Excludes home dir itself.
 * - Validates each path exists on disk and is a directory.
 * - Deduplicates by path, keeping the most recent savedAt.
 * - Sorts by recency (most recent first).
 * - Caps at MAX_ENTRIES.
 */
function collectProjectEntries(home: string): ProjectEntry[] {
  const sessions = listSessions();

  // Map from absolute path → most recent savedAt seen.
  const byPath = new Map<string, number>();
  for (const s of sessions) {
    const p = s.cwd;
    if (!p) continue;
    if (p === home) continue;
    const prev = byPath.get(p);
    if (prev === undefined || s.savedAt > prev) {
      byPath.set(p, s.savedAt);
    }
  }

  // Filter to paths that exist on disk and are directories.
  const entries: ProjectEntry[] = [];
  for (const [p, savedAt] of byPath) {
    try {
      if (!existsSync(p)) continue;
      if (!statSync(p).isDirectory()) continue;
    } catch {
      continue;
    }
    entries.push({
      path: p,
      savedAt,
      label: sanitizeForDisplay(formatCwd(p)),
      when: fmtWhen(savedAt),
    });
  }

  // Sort by recency (newest first), cap at MAX_ENTRIES.
  entries.sort((a, b) => b.savedAt - a.savedAt);
  return entries.slice(0, MAX_ENTRIES);
}

// ---------------------------------------------------------------------------
// Raw-stdin picker (mirrors startup-session-picker.ts exactly)
// ---------------------------------------------------------------------------

interface PickerState {
  cursor: number;
  options: string[];
  renderedLines: number;
}

function render(state: PickerState, header: readonly string[]): void {
  const lines: string[] = [];
  for (const h of header) lines.push(h);
  for (let i = 0; i < state.options.length; i++) {
    const isCursor = i === state.cursor;
    const glyph = isCursor ? BRAND(GLYPH_CURSOR) : GLYPH_GUTTER;
    // Last option is the "Stay in ~" sentinel — always dim.
    const isStay = i === state.options.length - 1;
    const label = isStay
      ? DIM(state.options[i] ?? '')
      : isCursor
        ? BOLD(state.options[i] ?? '')
        : DIM(state.options[i] ?? '');
    lines.push(`  ${glyph} ${label}`);
  }
  lines.push(DIM('  ↑/↓ navigate · enter select · esc stay here'));

  if (state.renderedLines > 0) {
    process.stdout.write(CURSOR_UP(state.renderedLines));
    for (let i = 0; i < state.renderedLines; i++) {
      process.stdout.write(ERASE_LINE);
      if (i < state.renderedLines - 1) process.stdout.write('\n');
    }
    if (state.renderedLines > 1) {
      process.stdout.write(CURSOR_UP(state.renderedLines - 1));
    }
  }

  process.stdout.write(lines.join('\n') + '\n');
  state.renderedLines = lines.length;
}

function erase(renderedLines: number): void {
  if (renderedLines <= 0) return;
  process.stdout.write(CURSOR_UP(renderedLines));
  for (let i = 0; i < renderedLines; i++) {
    process.stdout.write(ERASE_LINE);
    if (i < renderedLines - 1) process.stdout.write('\n');
  }
  if (renderedLines > 1) process.stdout.write(CURSOR_UP(renderedLines - 1));
}

/**
 * Run the raw-stdin picker synchronously (via blocking keypress wait).
 * Returns the index into `options` that was selected (0-based), or
 * `options.length - 1` (the "Stay in ~" sentinel) on Esc / Ctrl+C.
 */
async function runRawPicker(
  header: readonly string[],
  options: string[],
  signal: AbortSignal,
): Promise<number> {
  const allOptions = [...options, '+ Stay in ~'];

  const state: PickerState = {
    cursor: 0,
    options: allOptions,
    renderedLines: 0,
  };

  process.stdout.write(CURSOR_HIDE);
  render(state, header);

  return new Promise<number>((resolve) => {
    if (signal.aborted) {
      process.stdout.write(CURSOR_SHOW);
      resolve(allOptions.length - 1);
      return;
    }

    try { process.stdin.setRawMode?.(true); } catch { /* non-TTY guard */ }
    readline.emitKeypressEvents(process.stdin);
    process.stdin.resume();

    let resolved = false;

    const finish = (idx: number): void => {
      if (resolved) return;
      resolved = true;
      try { process.stdin.setRawMode?.(false); } catch { /* ok */ }
      process.stdin.pause();
      process.stdin.removeListener('keypress', onKey);
      signal.removeEventListener('abort', onAbort);
      erase(state.renderedLines);
      process.stdout.write(CURSOR_SHOW);
      resolve(idx);
    };

    const onAbort = (): void => finish(allOptions.length - 1);
    signal.addEventListener('abort', onAbort, { once: true });

    const onKey = (
      _char: string | undefined,
      key: { name?: string; ctrl?: boolean; sequence?: string } | undefined,
    ): void => {
      try {
        if (!key) return;
        if (key.ctrl && (key.name === 'c' || key.name === 'd')) {
          finish(allOptions.length - 1);
          return;
        }
        if (key.name === 'escape') {
          finish(allOptions.length - 1);
          return;
        }
        if (key.name === 'return') {
          finish(state.cursor);
          return;
        }
        if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
          state.cursor = state.cursor === 0 ? allOptions.length - 1 : state.cursor - 1;
          render(state, header);
          return;
        }
        if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
          state.cursor = state.cursor === allOptions.length - 1 ? 0 : state.cursor + 1;
          render(state, header);
          return;
        }
      } catch (err) {
        finish(allOptions.length - 1);
        throw err;
      }
    };

    process.stdin.on('keypress', onKey);
  });
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export interface StartupProjectPickerResult {
  /** The absolute path of the selected project, or undefined to stay in home. */
  selectedPath: string | undefined;
}

/**
 * Show the startup project picker if conditions are met.
 *
 * Conditions (all must hold):
 *   1. process.cwd() === os.homedir()
 *   2. stdin and stdout are both TTYs
 *   3. --resume / --continue was not already supplied
 *   4. At least one valid project directory exists in session history
 *
 * Returns `{ selectedPath: string }` on selection, or
 * `{ selectedPath: undefined }` to stay in home dir. Never throws.
 */
export async function runStartupProjectPicker(opts: {
  /** Already-resolved resume from CLI flags — skip picker if set. */
  alreadyResuming: boolean;
  /** AbortSignal that dismisses the picker (e.g. SIGINT before compositor arms). */
  signal: AbortSignal;
}): Promise<StartupProjectPickerResult> {
  try {
    // Skip when CLI already specifies a session.
    if (opts.alreadyResuming) return { selectedPath: undefined };

    // TTY guard — picker is meaningless on pipes / CI.
    if (!process.stdin.isTTY || !process.stdout.isTTY) return { selectedPath: undefined };

    // Only fire when launched from home directory.
    const home = homedir();
    if (process.cwd() !== home) return { selectedPath: undefined };

    // Collect project entries from session history.
    const entries = collectProjectEntries(home);
    if (entries.length === 0) return { selectedPath: undefined };

    // Build labels — pad the path column for alignment.
    const maxLabelLen = Math.max(...entries.map((e) => e.label.length));
    const labels = entries.map((e) => {
      const padded = e.label.padEnd(maxLabelLen);
      return e.when ? `${padded}  ${e.when}` : padded;
    });

    const header = [
      palette.bold('Pick a project directory?'),
      '',
    ];

    const idx = await runRawPicker(header, labels, opts.signal);

    // Last option is "Stay in ~" sentinel.
    if (idx >= entries.length) return { selectedPath: undefined };

    const selected = entries[idx];
    if (!selected) return { selectedPath: undefined };

    return { selectedPath: selected.path };
  } catch {
    // Never crash bootstrap.
    return { selectedPath: undefined };
  }
}
