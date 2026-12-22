/**
 * Terminal-ergonomics checks for `afk doctor`: tmux mouse/scrollback and the
 * Hyper `hyper-copy-count` plugin. Both return null (omitted from the report)
 * when the terminal in question is not present. Also exports the tmux.conf
 * parser shared with `afk setup terminal`.
 *
 * @module cli/commands/doctor-checks.terminal
 */

import { readFile } from 'fs/promises';
import { execSync } from 'child_process';
import { homedir } from 'os';
import nodePath from 'path';
import type { Check } from './doctor-checks.js';

/** Parsed view of the tmux settings AFK cares about. */
export interface TmuxConfState {
  mouseOn: boolean;
  /** Highest `history-limit` value found, or null when unset. */
  historyLimit: number | null;
}

/** Minimum tmux `history-limit` AFK considers adequate scrollback. */
export const TMUX_MIN_HISTORY_LIMIT = 10000;

/**
 * Parse a tmux.conf body for `set -g mouse on` and `set -g history-limit N`.
 * Commented-out lines are ignored (patterns are anchored at line start).
 */
export function parseTmuxConf(body: string): TmuxConfState {
  const mouseOn = /^\s*set(?:-option)?\s+(?:-[A-Za-z]+\s+)*mouse\s+on\b/m.test(body);
  let historyLimit: number | null = null;
  const re = /^\s*set(?:-option)?\s+(?:-[A-Za-z]+\s+)*history-limit\s+(\d+)/gm;
  for (const m of body.matchAll(re)) {
    const n = Number(m[1]);
    if (historyLimit === null || n > historyLimit) historyLimit = n;
  }
  return { mouseOn, historyLimit };
}

/** `true` when a `tmux` binary resolves on PATH. */
export function isTmuxInstalled(): boolean {
  try {
    execSync('command -v tmux', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * tmux scrollback + mouse configuration. Returns null when tmux is not
 * installed (not applicable).
 */
export async function checkTmuxTerminal(
  deps: { tmuxInstalled?: () => boolean; homeDir?: string } = {},
): Promise<Check | null> {
  const installed = (deps.tmuxInstalled ?? isTmuxInstalled)();
  if (!installed) return null;
  const confPath = nodePath.join(deps.homeDir ?? homedir(), '.tmux.conf');
  const body = (await readOptional(confPath)) ?? '';
  const { mouseOn, historyLimit } = parseTmuxConf(body);
  const limitOk = historyLimit !== null && historyLimit >= TMUX_MIN_HISTORY_LIMIT;
  const name = 'tmux terminal';
  if (mouseOn && limitOk) {
    return { name, state: 'pass', detail: 'tmux mouse on, history-limit ≥ 10k' };
  }
  if (mouseOn) {
    return {
      name,
      state: 'warn',
      detail: 'tmux mouse enabled but scrollback history-limit is low',
      fix: 'Add `set -g history-limit 50000` to ~/.tmux.conf',
    };
  }
  if (!limitOk) {
    return {
      name,
      state: 'fail',
      detail: 'tmux mouse and scrollback history-limit not configured',
      fix: 'Run `afk setup terminal` to configure tmux scrollback and mouse support',
    };
  }
  // Scrollback is fine but mouse is off — the spec leaves this case open; warn.
  return {
    name,
    state: 'warn',
    detail: 'tmux scrollback configured but mouse is off',
    fix: 'Add `set -g mouse on` to ~/.tmux.conf (or run `afk setup terminal`)',
  };
}

/**
 * Hyper `hyper-copy-count` plugin presence. Returns null when ~/.hyper.js
 * does not exist (Hyper not in use).
 */
export async function checkHyperCopyCount(
  deps: { homeDir?: string } = {},
): Promise<Check | null> {
  const body = await readOptional(nodePath.join(deps.homeDir ?? homedir(), '.hyper.js'));
  if (body === null) return null;
  const name = 'Hyper copy-count';
  if (body.includes('hyper-copy-count')) {
    return { name, state: 'pass', detail: 'hyper-copy-count plugin installed' };
  }
  return {
    name,
    state: 'warn',
    detail: 'hyper-copy-count not found in ~/.hyper.js',
    fix: 'Run `afk setup terminal` or add "hyper-copy-count" to localPlugins in ~/.hyper.js; then set AFK_COPY_COUNT_INDICATOR=1 in ~/.afk/config/afk.env',
  };
}

