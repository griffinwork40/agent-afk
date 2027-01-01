/**
 * Bash sandbox env vars — opt-in OS-level process isolation.
 *
 * A contiguous slice of `ENV_REGISTRY`. Extracted as a sub-module so
 * `env.ts` stays within the 350-code-line ceiling.
 *
 * Contract: this file declares data only. It must never read `process.env`
 * (the single read-point stays `env.ts`, enforced by `pnpm audit:env:check`),
 * and it imports `EnvVarMeta` as a type only so there is no runtime cycle.
 *
 * @module config/env.sandbox
 */

import type { EnvVarMeta } from './env.js';

export const SANDBOX_ENV_REGISTRY = [
  // ── OS-level bash sandbox (issue #3845) ──────────────────────────────────
  {
    name: 'AFK_SANDBOX_REQUIRED',
    description:
      'CI enforcement mode for the sandbox runtime test suite. ' +
      'When set to "1", the bash-sandbox.runtime.test.ts suite fails (instead of ' +
      'silently skipping) if no sandbox backend (sandbox-exec or bwrap) is available ' +
      'on the current platform. Set this on Linux CI runners that install bubblewrap ' +
      'so a broken or uninstalled bwrap cannot cause enforcement tests to vanish. ' +
      'Has no effect on Windows (sandbox-exec/bwrap are POSIX-only). ' +
      'Unset (default): runtime tests skip gracefully when no backend is present.',
    type: 'string',
    required: false,
    example: '1',
    category: 'misc',
  },
  {
    name: 'AFK_BASH_SANDBOX',
    description:
      'OS-level filesystem write sandbox for bash. Opt-in for ordinary bash; ' +
      'read-only agents use the read-only policy by default wherever a sandbox exists. ' +
      'Accepted values:\n' +
      '  workspace-write  – allow reads everywhere; writes confined to the ' +
      'effective cwd/worktree and actual child TMPDIR (TMP/TEMP fallback). ' +
      'The complete write-denylist floor (including relocated AFK paths and ' +
      'custom entries) remains protected; Linux refuses grants overlapping ' +
      'protected paths in either direction, including symlink aliases and absent leaves. ' +
      'Network is unrestricted by default.\n' +
      '  read-only        – deny regular-file writes everywhere; narrow standard ' +
      'device IO remains available for process/git functionality.\n' +
      '  off              – disable the sandbox even if a parent session ' +
      'enabled it (inheriting contexts only).\n' +
      'Read-only agents (read-only skills, git-investigator, read-only compose nodes) ' +
      'run bash in one of three modes:\n' +
      '  sandbox available – always the read-only policy, whatever this variable says.\n' +
      '  no sandbox on this host, variable unset or off – the command runs WITHOUT ' +
      'filesystem isolation and afk warns once per session; only command-level checks ' +
      'apply, and they can miss writes.\n' +
      '  no sandbox on this host, variable set to read-only or workspace-write – the ' +
      'command is refused.\n' +
      '"No sandbox" means Windows, another unsupported platform, or Linux without ' +
      'bubblewrap. If bubblewrap is installed but the host forbids it, commands fail and ' +
      'are never retried without it.\n' +
      'Platform support: macOS uses sandbox-exec (deprecated API, still ' +
      'functional as of macOS 15). Linux requires bwrap (bubblewrap); there is ' +
      'no Landlock fallback. Windows and other platforms have no sandbox. ' +
      'Background bash spawning (run_in_background) is covered via the same ' +
      'mechanism: the sandbox policy is applied at process-launcher level when ' +
      'this variable is set. Reads and network access ' +
      'are not restricted. This is not a VM boundary: pre-existing hardlinks, ' +
      'bind-mount aliases and concurrent host topology changes are not covered. ' +
      'When set to read-only or workspace-write but no sandbox exists, bash is REFUSED ' +
      'for every agent rather than run unsandboxed (fail-closed). ' +
      'Unset (default): ordinary bash is not sandboxed; existing string-based path guards ' +
      'remain active. Do not set this to make security claims before measuring ' +
      'real-world soak data — the string guards remain the primary line for ' +
      'accidental-access prevention.',
    type: 'string',
    required: false,
    example: 'workspace-write',
    category: 'misc',
  },
] as const satisfies readonly EnvVarMeta[];
