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
      'Opt-in OS-level filesystem write sandbox for foreground bash invocations. ' +
      'Accepted values:\n' +
      '  workspace-write  – allow reads everywhere; writes confined to the ' +
      'effective cwd/worktree and actual child TMPDIR (TMP/TEMP fallback). ' +
      'The complete write-denylist floor (including relocated AFK paths and ' +
      'custom entries) remains protected; Linux refuses grants overlapping ' +
      'protected paths in either direction, including symlink aliases and absent leaves. ' +
      'Network is unrestricted by default (see AFK_BASH_SANDBOX_NET).\n' +
      '  read-only        – deny regular-file writes everywhere; narrow standard ' +
      'device IO remains available for process/git functionality.\n' +
      '  off              – disable the sandbox even if a parent session ' +
      'enabled it (inheriting contexts only).\n' +
      'Platform support: macOS uses sandbox-exec (deprecated API, still ' +
      'functional as of macOS 15). Linux requires bwrap (bubblewrap); there is ' +
      'no Landlock fallback. Windows and unsupported platforms refuse the spawn. ' +
      'Background bash spawning (run_in_background) is covered via the same ' +
      'mechanism: the sandbox policy is applied at process-launcher level when ' +
      'this variable is set. Network access is unrestricted unless ' +
      'AFK_BASH_SANDBOX_NET=off is also set. This is not a VM boundary: ' +
      'pre-existing hardlinks, bind-mount aliases and concurrent host topology ' +
      'changes are not covered. When explicitly set but the sandbox mechanism is ' +
      'unavailable, the spawn is REFUSED rather than silently running unsandboxed ' +
      '(fail-closed). ' +
      'Unset (default): sandbox disabled; existing string-based path guards ' +
      'remain active. Do not set this to make security claims before measuring ' +
      'real-world soak data — the string guards remain the primary line for ' +
      'accidental-access prevention.',
    type: 'string',
    required: false,
    example: 'workspace-write',
    category: 'misc',
  },
  {
    name: 'AFK_BASH_SANDBOX_NET',
    description:
      'Opt-in network-access policy for the OS-level bash sandbox. ' +
      'Only takes effect when AFK_BASH_SANDBOX is set to a value other than "off". ' +
      'Accepted values:\n' +
      '  off  – deny all outbound and inbound network access inside the sandbox. ' +
      'On macOS this replaces the (allow network*) rule in the sandbox-exec ' +
      'SBPL profile with (deny network*). On Linux this adds --unshare-net to the bwrap invocation, ' +
      'which places the child in a private network namespace with no interfaces ' +
      'except the loopback. ' +
      'If AFK_BASH_SANDBOX_NET=off is set but AFK_BASH_SANDBOX is unset or "off", ' +
      'the setting is silently ignored (no sandbox = no network restriction to apply). ' +
      'With the sandbox on, any value other than "off" refuses the spawn. ' +
      'If AFK_BASH_SANDBOX_NET=off is set and the sandbox mechanism is unavailable ' +
      '(e.g. bwrap not installed on Linux), the spawn is REFUSED rather than ' +
      'silently running with unrestricted network access (fail-closed). ' +
      'No allowlist: the only accepted non-default value is "off". ' +
      'Unset (default): network access is unrestricted inside the sandbox.',
    type: 'string',
    required: false,
    example: 'off',
    category: 'misc',
  },
] as const satisfies readonly EnvVarMeta[];
