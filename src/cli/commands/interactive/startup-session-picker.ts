/**
 * Startup session picker (#4692) — shown at REPL boot when more than one
 * resumable session exists and stdin is a TTY.
 *
 * Runs BEFORE `bootstrapSession` and before the TerminalCompositor is armed,
 * so it delegates to the shared `runRawPicker` in `raw-stdin-picker.ts`
 * which owns raw stdin directly for the brief duration of the pick.
 *
 * UX shape:
 *
 *   Resume a previous session?
 *   ▸ 5m ago    sonnet   3 turns    $0.01    my-session
 *     1h ago    opus     12 turns   $0.08    another-session
 *     (N sessions — ↑/↓ navigate · enter select · esc/enter-on-empty start new)
 *
 * Disabled by default; set `AFK_SESSION_PICKER=1` to enable.
 * Only fires when stdin is a TTY and more than one non-daemon session exists.
 * Selection returns the selected session id; Esc or Enter on the "new" row
 * returns undefined (start a fresh session).
 *
 * Contract: never throws. All errors are swallowed so a corrupt session
 * directory cannot prevent the REPL from starting.
 */

import { palette } from '../../palette.js';
import { listSessions } from '../../session-store.js';
import { sanitizeForDisplay } from '../../../utils/terminal-sanitize.js';
import { formatCost } from '../../format-utils.js';
import { env } from '../../../config/env.js';
import { resolveRepoRootSync } from '../../../utils/git.js';
import { runRawPicker } from './raw-stdin-picker.js';

// ---------------------------------------------------------------------------
// Label helpers (mirror /resume's pickLabel for visual consistency)
// ---------------------------------------------------------------------------

type SessionEntry = ReturnType<typeof listSessions>[number];

function fmtWhen(ts: number): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '—'.padEnd(9);
  const diffMs = Date.now() - ts;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'just now'.padEnd(9);
  if (diffMin < 60) return `${diffMin}m ago`.padEnd(9);
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`.padEnd(9);
  const diffD = Math.floor(diffH / 24);
  if (diffD < 30) return `${diffD}d ago`.padEnd(9);
  const d = new Date(ts);
  const mon = d.toLocaleString('en-US', { month: 'short' });
  return `${mon} ${d.getDate()}`.padEnd(9);
}

function pickLabel(e: SessionEntry): string {
  const when = fmtWhen(e.savedAt);
  const model = sanitizeForDisplay(e.model).padEnd(7);
  const turns = `${e.totalTurns} turn${e.totalTurns === 1 ? '' : 's'}`.padEnd(9);
  const cost = formatCost(e.totalCostUsd).padStart(8);
  return `${when}  ${model}  ${turns}  ${cost}  ${sanitizeForDisplay(e.name ?? e.id)}`;
}

/** Deduplicate labels by appending the sidecar id when two entries collide. */
function uniquePickLabels(entries: readonly SessionEntry[]): string[] {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const l = pickLabel(e);
    counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  return entries.map((e) => {
    const l = pickLabel(e);
    return (counts.get(l) ?? 0) > 1 ? `${l}  ${e.id}` : l;
  });
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Cap the displayed list at this many entries so the picker stays compact. */
const MAX_DISPLAY = 15;

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export interface StartupPickerResult {
  /** The id of the selected session, or undefined to start fresh. */
  selectedId: string | undefined;
}

/**
 * Show the startup session picker if conditions are met.
 *
 * Conditions (all must hold):
 *   1. `AFK_SESSION_PICKER` is set to `1`
 *   2. stdin is a TTY
 *   3. More than one non-daemon CLI session exists
 *   4. `--resume` / `--continue` was not already supplied (no-op if already resuming)
 *
 * Returns `{ selectedId: string }` on selection, or `{ selectedId: undefined }`
 * to start a new session. Never throws.
 */
export async function runStartupSessionPicker(opts: {
  /** Already-resolved resume from CLI flags — skip picker if set. */
  alreadyResuming: boolean;
  /** AbortSignal that dismisses the picker (e.g. SIGINT before compositor arms). */
  signal: AbortSignal;
}): Promise<StartupPickerResult> {
  try {
    // Respect suppression env var.
    const pickerEnv = env.AFK_SESSION_PICKER;
    if (pickerEnv !== '1' && pickerEnv !== 'true') return { selectedId: undefined };

    // Skip when CLI already specifies a session.
    if (opts.alreadyResuming) return { selectedId: undefined };

    // TTY guard — picker is meaningless on pipes / CI.
    if (!process.stdin.isTTY || !process.stdout.isTTY) return { selectedId: undefined };

    // Load sessions — filter to CLI/non-daemon entries only.
    let entries = listSessions().filter(
      (e) => e.source !== 'daemon' && e.source !== 'telegram',
    );

    // Need at least two sessions to make a picker worthwhile.
    if (entries.length < 2) return { selectedId: undefined };

    // Filter to sessions from the current repo when possible.
    const cwd = process.cwd();
    let repoRoot: string | undefined;
    try { repoRoot = resolveRepoRootSync({ cwd, mode: 'git-common-dir' }); } catch { /* not a git repo */ }

    const repoRootCache = new Map<string, string | undefined>();
    const cachedRepoRoot = (eCwd: string): string | undefined => {
      if (repoRootCache.has(eCwd)) return repoRootCache.get(eCwd);
      let root: string | undefined;
      try { root = resolveRepoRootSync({ cwd: eCwd, mode: 'git-common-dir' }); } catch { /* noop */ }
      repoRootCache.set(eCwd, root);
      return root;
    };

    const localEntries = entries.filter((e) => {
      if (repoRoot) {
        if (e.repoRoot) return e.repoRoot === repoRoot;
        if (e.cwd) return cachedRepoRoot(e.cwd) === repoRoot;
      }
      return e.cwd === cwd;
    });

    // Use local sessions when available, otherwise fall back to all sessions.
    const displayEntries = localEntries.length >= 2 ? localEntries : entries;
    if (displayEntries.length < 2) return { selectedId: undefined };

    const shown = displayEntries.slice(0, MAX_DISPLAY);
    const labels = uniquePickLabels(shown);

    const hiddenCount = displayEntries.length - shown.length;
    const scopeNote = localEntries.length >= 2
      ? `saved in this repo${hiddenCount > 0 ? ` · ${hiddenCount} more hidden` : ''}`
      : `all directories${hiddenCount > 0 ? ` · ${hiddenCount} more hidden` : ''}`;

    const header = [
      palette.bold('Resume a previous session?'),
      palette.dim(`  ${scopeNote}`),
      '',
    ];

    const idx = await runRawPicker({
      header,
      options: labels,
      sentinelLabel: 'Start a new session',
      footerHint: '↑/↓ navigate · enter select · esc start new',
      signal: opts.signal,
    });

    // Sentinel index (shown.length) means "start new".
    if (idx >= shown.length) return { selectedId: undefined };

    const selected = shown[idx];
    if (!selected) return { selectedId: undefined };

    return { selectedId: selected.id };
  } catch {
    // Never crash bootstrap.
    return { selectedId: undefined };
  }
}
