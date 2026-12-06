/**
 * REPL advisory providers — ambient "you may want to run X" notices.
 *
 * Each provider is a plain synchronous closure returning the advisory text or
 * `null`. {@link createAdvisoryNotices} wraps every provider in a
 * {@link createTurnNotice} cooldown gate and returns one collector the REPL
 * calls at two delivery slots: the startup banner (`printStartupBanner`) and
 * the between-turn drain (`drainLoopNotifications`). The cross-process cache
 * in `turn-notice.ts` records when each advisory was last shown, so the two
 * slots never repeat a notice inside its cooldown.
 *
 * `AFK_NO_ADVISORIES=1` suppresses every advisory before any check runs.
 *
 * Contract: synchronous, never throws — a failing provider yields no line.
 *
 * @module cli/commands/interactive/advisories
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { env } from '../../../config/env.js';
import { isExplicitlyEnabled } from '../../../config/env-helpers.js';
import { readIndex } from '../../../agent/plugins/index-store.js';
import { createTurnNotice, type TurnNoticeOpts } from './turn-notice.js';

const DAY_MS = 86_400_000;
export const ADVISORY_INTERVAL_MS = DAY_MS;
/** A plugin whose last install/update is older than this suggests `afk plugin update`. */
export const PLUGIN_STALE_AGE_MS = 14 * DAY_MS;
/** A managed worktree older than this counts as stale. */
export const WORKTREE_STALE_AGE_MS = 7 * DAY_MS;
/** Advise only when MORE than this many stale worktrees remain. */
export const STALE_WORKTREE_THRESHOLD = 3;

/** True when the user opted out of all advisories. */
export function advisoriesDisabled(): boolean {
  return isExplicitlyEnabled(env.AFK_NO_ADVISORIES ?? '');
}

/**
 * `plugin-staleness`: any enabled, updatable (non-local) plugin whose
 * `lastCheckedAt` (falling back to `updatedAt`) is older than {@link PLUGIN_STALE_AGE_MS}.
 */
export function checkPluginStaleness(now: number = Date.now(), indexPath?: string): string | null {
  const index = indexPath === undefined ? readIndex() : readIndex(indexPath);
  const stale = Object.values(index.plugins).some((entry) => {
    if (!entry.enabled || entry.sourceType === 'local') return false;
    const checked = entry.lastCheckedAt ? Date.parse(entry.lastCheckedAt) : NaN;
    const ts = Number.isFinite(checked) ? checked : Date.parse(entry.updatedAt);
    return Number.isFinite(ts) && now - ts > PLUGIN_STALE_AGE_MS;
  });
  return stale ? 'ℹ Plugin updates may be available — run afk plugin update' : null;
}

/** Nearest ancestor of `cwd` (inclusive) holding a `.git` entry; worktree paths resolve to their host repo. */
export function findRepoRoot(cwd: string): string | undefined {
  cwd = resolve(cwd);
  const marker = '/.afk-worktrees/';
  const idx = cwd.replace(/\\/g, '/').indexOf(marker);
  let dir = idx === -1 ? cwd : cwd.slice(0, idx);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function worktreeCreatedAt(path: string): number {
  try {
    const raw = JSON.parse(readFileSync(join(path, '.afk-worktree-meta.json'), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return statSync(path).mtimeMs;
    const meta = raw as { createdAt?: unknown };
    if (typeof meta.createdAt === 'string') {
      const parsed = Date.parse(meta.createdAt);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch { /* fall back to mtime */ }
  return statSync(path).mtimeMs;
}

/**
 * `stale-worktrees`: managed worktrees under `<repo>/.afk-worktrees/` older
 * than {@link WORKTREE_STALE_AGE_MS}. Complements the startup dashboard's
 * boot-prune count (worktrees already REMOVED) by reporting the ones left over.
 */
export function checkStaleWorktrees(cwd: string, now: number = Date.now()): string | null {
  const root = findRepoRoot(cwd);
  if (root === undefined) return null;
  const wtDir = join(root, '.afk-worktrees');
  if (!existsSync(wtDir)) return null;
  let stale = 0;
  for (const entry of readdirSync(wtDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      if (now - worktreeCreatedAt(join(wtDir, entry.name)) > WORKTREE_STALE_AGE_MS) stale++;
    } catch { /* vanished mid-scan */ }
  }
  return stale > STALE_WORKTREE_THRESHOLD ? `ℹ ${stale} stale worktrees — run afk worktree list to review` : null;
}

/**
 * Build the per-REPL advisory collector. Returns raw (unstyled) lines; the
 * delivery slot applies the palette. `max` caps how many lines one call yields.
 */
export function createAdvisoryNotices(
  getCwd: () => string,
  opts: TurnNoticeOpts & { pluginIndexPath?: string } = {},
): (max?: number) => string[] {
  const notices = [
    createTurnNotice('plugin-staleness', () => checkPluginStaleness(Date.now(), opts.pluginIndexPath), ADVISORY_INTERVAL_MS, opts),
    createTurnNotice('stale-worktrees', () => checkStaleWorktrees(getCwd()), ADVISORY_INTERVAL_MS, opts),
  ];
  return (max = Number.POSITIVE_INFINITY) => {
    if (advisoriesDisabled()) return [];
    const lines: string[] = [];
    for (const notice of notices) {
      if (lines.length >= max) break;
      const line = notice();
      if (line) lines.push(line);
    }
    return lines;
  };
}
