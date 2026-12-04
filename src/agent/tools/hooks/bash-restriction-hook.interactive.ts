/**
 * Interactive-session half of the bash-restriction hook: a WRITE guard on the
 * two root families bash may not modify while a human is watching.
 *
 * Contract: interactive bash may read any path and is not checked for
 * interpreter one-liners (see the host module header). It is blocked only when
 * a command that is NOT provably read-only names one of
 * {@link interactiveWriteProtectedRoots}:
 *   - AFK's own config dir (`afk.env` API keys, `mcp.json` server commands,
 *     `schedules.json` cron tasks): writing it rewrites what AFK runs next.
 *   - OS service dirs (launchd LaunchAgents / LaunchDaemons, systemd): a plist
 *     or unit there is code execution on a later trigger. `afk service install`
 *     is the sanctioned way to register one.
 * The read-only test is `isProvablyReadOnly`, which fails closed (any
 * redirect, chain, substitution, or non-allowlisted command is "not read
 * only"), so `cat ~/.afk/config/afk.env` passes and `echo x >> …` blocks. An
 * interpreter that assembles one of these paths at runtime is not seen; that
 * is accepted (the hook is not a security boundary, SPINE REJ-009).
 *
 * @module agent/tools/hooks/bash-restriction-hook.interactive
 */

import { homedir } from 'os';
import path from 'path';

import type { HookDecision } from '../../hooks.js';
import { relocatedAfkSensitiveRoots } from './afk-home-refs.js';
import { isProvablyReadOnly } from './bash-restriction-hook.readonly-gate.js';
import { sanctionedAlternativeHint } from './bash-restriction-hook.hints.js';
import { safeRealpath } from '../handlers/write-denylist.js';

/**
 * The launchd / systemd service-registration dirs. One source of truth: the
 * headless floor (`builtinBashSensitiveRoots`) spreads this list too.
 */
export function serviceDirRoots(home: string): string[] {
  return [
    path.join(home, 'Library', 'LaunchAgents'),
    path.join(home, 'Library', 'LaunchDaemons'),
    '/Library/LaunchAgents',
    '/Library/LaunchDaemons',
    path.join(home, '.config', 'systemd'),
    path.join(home, '.config', 'systemd', 'user'),
  ];
}

/**
 * Roots an interactive bash command may only READ: the default
 * `~/.afk/config` plus its realpath (a shell names the symlink, the typed
 * floor keys the target), the relocated `AFK_HOME` config dir, and the service
 * dirs.
 *
 * Invariant: derived per call, never at module scope. `AFK_HOME` is env-driven,
 * so a snapshot would miss a runtime relocation. `relocatedAfkSensitiveRoots`
 * is fail-safe on a malformed `AFK_HOME` (returns `[]`); `getAfkConfigDir`
 * would throw, so it is not used here.
 */
export function interactiveWriteProtectedRoots(): string[] {
  const home = homedir();
  const defaultConfig = path.join(home, '.afk', 'config');
  return [
    ...new Set([
      defaultConfig,
      safeRealpath(defaultConfig),
      ...relocatedAfkSensitiveRoots(),
      ...serviceDirRoots(home),
    ]),
  ];
}

/**
 * The interactive decision for a bash `command`. `mentions(root)` is the host
 * module's lexical matcher, already bound to the normalized command, so both
 * surfaces share one spelling logic (win32 forms, `~` / `$HOME` / `$AFK_HOME`).
 *
 * Contract: the read-only gate reads the RAW command, so nothing the
 * normalizer rewrites can hide an operator from it.
 */
export function interactiveWriteGuard(
  command: string,
  mentions: (root: string) => boolean,
): HookDecision {
  if (isProvablyReadOnly(command)) return {};
  const hit = interactiveWriteProtectedRoots().find(mentions);
  if (hit === undefined) return {};
  return {
    decision: 'block',
    ruleId: 'bash-restriction.restricted-path',
    reason:
      `Bash command may modify a write-protected path (${hit}). In bash, AFK's own config ` +
      'directory and the OS service directories (launchd / systemd) are read-only: plain ' +
      'readers (cat, grep, head, ls, ...) with no redirection, chaining or substitution are ' +
      'allowed; anything else that names these paths is blocked. ' +
      sanctionedAlternativeHint(hit).trimEnd(),
  };
}
