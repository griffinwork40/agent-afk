/**
 * Startup project picker — shown at REPL boot when the user launches from
 * their home directory and recent sessions exist in other project directories.
 *
 * Runs BEFORE `bootstrapSession` and before the TerminalCompositor is armed,
 * so it delegates to the shared `runRawPicker` in `raw-stdin-picker.ts`
 * which owns raw stdin directly for the brief duration of the pick.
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

import { homedir } from 'node:os';
import { existsSync, statSync } from 'node:fs';

import { palette } from '../../palette.js';
import { listSessions } from '../../session-store.js';
import { formatCwd } from '../../format-cwd.js';
import { sanitizeForDisplay } from '../../../utils/terminal-sanitize.js';
import { runRawPicker } from './raw-stdin-picker.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Cap the displayed project list at this many entries. */
const MAX_ENTRIES = 15;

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

    const idx = await runRawPicker({
      header,
      options: labels,
      sentinelLabel: 'Stay in ~',
      footerHint: '↑/↓ navigate · enter select · esc stay here',
      signal: opts.signal,
    });

    // Sentinel index (entries.length) means "stay".
    if (idx >= entries.length) return { selectedPath: undefined };

    const selected = entries[idx];
    if (!selected) return { selectedPath: undefined };

    return { selectedPath: selected.path };
  } catch {
    // Never crash bootstrap.
    return { selectedPath: undefined };
  }
}
