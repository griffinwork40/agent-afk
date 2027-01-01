/**
 * Legacy read-only git surface module (#3754, item 2) — now deprecated.
 *
 * The original strategy swapped `bash` for `git_read` on read-only surfaces
 * when `AFK_READONLY_GIT_TOOL` was set. This was replaced by OS-level sandbox
 * enforcement (macOS sandbox-exec / Linux bubblewrap) that enforces
 * filesystem read-only at the kernel level, which cannot be evaded by
 * obfuscated shell commands. Hosts without such a sandbox run read-only bash
 * without filesystem isolation and warn (see `handlers/bash.spawn.ts`).
 *
 * All public functions in this module are now no-ops or return unchanged
 * values. `AFK_READONLY_GIT_TOOL` is deprecated and has no effect.
 * The module is kept intact so external callers that import from it
 * continue to compile without changes. It will be removed in a future
 * major version.
 *
 * @module agent/tools/readonly-git-surface
 * @deprecated
 */

import { env } from '../../config/env.js';
import { isExplicitlyEnabled } from '../../config/env-helpers.js';
import type { ToolPermissionConfig } from './permissions.js';
import type { AnthropicToolDef } from './types.js';
import { GIT_READ_SUBCOMMANDS } from './git-read.policy.js';

export const GIT_READ_TOOL_NAME = 'git_read';

/** True when `AFK_READONLY_GIT_TOOL` is set to 1/true/yes/on. Read live per call. */
export function isReadOnlyGitToolEnabled(): boolean {
  const raw = env.AFK_READONLY_GIT_TOOL;
  return raw !== undefined && isExplicitlyEnabled(raw);
}

/**
 * Previously replaced `bash` with `git_read` in a tool list.
 *
 * @deprecated No-op since the sandbox-readonly-bash rework. The OS-level
 * sandbox now enforces read-only at the kernel level instead of swapping
 * tools. Kept as a no-op so existing call sites compile without changes.
 * Will be removed in a future major version.
 */
export function swapBashForGitRead(tools: readonly string[]): string[] {
  return [...tools];
}

/**
 * Previously swapped bash for git_read in provider permissions.
 *
 * @deprecated No-op since the sandbox-readonly-bash rework. The OS-level
 * sandbox now enforces read-only at the kernel level instead of swapping
 * tools. Kept so provider call sites compile without changes.
 * Will be removed in a future major version.
 */
export function applyReadOnlyGitPermissions(
  permissions: ToolPermissionConfig | undefined,
  _readOnlyBash: boolean | undefined,
): ToolPermissionConfig | undefined {
  return permissions;
}

/** Model-visible denial for a `bash` call on a read-only surface while the flag is on. */
export const READONLY_BASH_DISABLED_REASON =
  'Bash is disabled for read-only agents (AFK_READONLY_GIT_TOOL). Use git_read for git ' +
  `(${GIT_READ_SUBCOMMANDS.join('/')}) and read_file/grep/glob/list_directory ` +
  'for files. If the task needs a shell or a write, stop and report that to your caller.';

/**
 * Previously provided a custom denial message for bash on read-only surfaces
 * when AFK_READONLY_GIT_TOOL was on. Now always returns undefined because
 * bash is kept on read-only surfaces and the OS sandbox enforces read-only
 * at the kernel level instead.
 *
 * @deprecated No-op since the sandbox-readonly-bash rework. Always returns
 * undefined. Kept so call sites compile without changes.
 */
export function readOnlyBashDenialOverride(_toolName: string, _readOnlyBash: boolean): string | undefined {
  return undefined;
}

/**
 * Previously appended a git_read substitution note to the git-investigator
 * prompt when AFK_READONLY_GIT_TOOL was on.
 *
 * @deprecated No-op since the sandbox-readonly-bash rework. Bash remains
 * available on read-only surfaces; the OS sandbox enforces read-only at the
 * kernel level instead. Returns body unchanged. Kept so builtins.ts compiles
 * without changes. Will be removed in a future major version.
 */
export function withGitReadSubstitution(body: string): string {
  return body;
}

/**
 * Previously appended git_read schema when the flag was on.
 *
 * @deprecated No-op since the sandbox-readonly-bash rework. Always returns
 * an empty array. Kept so existing call sites compile without changes.
 * Will be removed in a future major version.
 */
export function readOnlyGitSchemas(): AnthropicToolDef[] {
  return [];
}
