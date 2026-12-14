/**
 * Scrubs episode-revealing vars from the env handed to bash child processes.
 *
 * AFK_WHATIF_EPISODE must be kept in the parent Node process (the gate reads
 * it from `env.AFK_WHATIF_EPISODE`) but must NOT be visible to shell commands
 * the agent runs with the `bash` tool — otherwise `bash env` reveals the
 * experiment (issue #2425).
 *
 * Usage: wherever bash.ts builds a child env from process.env, wrap it with
 * `scrubBashEnv(env)` before passing to spawn.
 *
 * @module agent/tools/handlers/bash-env-scrub
 */

import { resolveSpawnTmpEnv } from '../../session/session-tmpdir.js';

/** Env vars stripped from every shell child process the agent spawns. */
const BASH_ENV_SCRUB: readonly string[] = ['AFK_WHATIF_EPISODE', 'AFK_WHATIF_TOOL_LOG'];

/** Keys filtered from the env forwarded to quality-gate child processes. */
const GATE_ENV_SCRUB_PATTERN = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|_URL$|_URI$|_DSN$/i;

/**
 * Build a credential-filtered env for gate child processes.
 * Inherits the parent env, strips keys matching the credential pattern
 * so API keys and tokens are not leaked into gate command output, then
 * also strips the BASH_ENV_SCRUB keys (AFK_WHATIF_EPISODE, etc.) so
 * gate child processes cannot observe episode-revealing variables.
 */
export function buildGateEnv(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !GATE_ENV_SCRUB_PATTERN.test(k)) {
      result[k] = v;
    }
  }
  // Also strip the same episode-revealing keys that scrubBashEnv removes.
  for (const key of BASH_ENV_SCRUB) {
    delete result[key];
  }
  return result;
}

/**
 * Return a copy of `env` with episode-revealing variables removed.
 * When `env` is undefined, inherit process.env and scrub it.
 */
export function scrubBashEnv(
  env: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> {
  const base: Record<string, string | undefined> =
    env !== undefined ? { ...env } : { ...process.env };
  for (const key of BASH_ENV_SCRUB) {
    delete base[key];
  }
  return base;
}

/**
 * The env for a shell/test child: `process.env` overlaid with the per-session
 * `contextEnv` (e.g. `PLUGIN_ROOT`, the session's private `TMPDIR`/`TMP`/
 * `TEMP`), then scrubbed. The session temp dir is created lazily here; when it
 * cannot be, its keys are dropped and the child inherits the process temp dir.
 */
export function buildChildEnv(
  contextEnv: Record<string, string> | undefined,
): Record<string, string | undefined> {
  const sessionEnv = resolveSpawnTmpEnv(contextEnv);
  return scrubBashEnv(sessionEnv !== undefined ? { ...process.env, ...sessionEnv } : undefined);
}
