/**
 * Fixed token grammar, default limits, and text sanitization for discovery.
 *
 * @module agent/tools/cli-import/discovery/grammar
 */

import type { ProbeLimits, ProbePlan } from './types.js';

/** Subcommand tokens: lowercase word segments joined by single hyphens, ≤ 32 chars. */
export const SUBCOMMAND_TOKEN_RE = /^[a-z][a-z0-9]{0,31}(?:-[a-z0-9]+){0,3}$/;
const MAX_TOKEN_LEN = 32;

export function isSubcommandToken(token: string): boolean {
  return token.length <= MAX_TOKEN_LEN && SUBCOMMAND_TOKEN_RE.test(token);
}

export const DEFAULT_LIMITS: ProbeLimits = {
  maxDepth: 3,
  maxProbes: 32,
  probeTimeoutMs: 5_000,
  totalTimeoutMs: 30_000,
  maxOutputBytes: 64 * 1024,
};

/** Absolute ceilings a caller cannot exceed via `limits`. */
const CEILINGS: ProbeLimits = {
  maxDepth: 4,
  maxProbes: 64,
  probeTimeoutMs: 10_000,
  totalTimeoutMs: 60_000,
  maxOutputBytes: 256 * 1024,
};

export function resolveLimits(partial: Partial<ProbeLimits> | undefined): ProbeLimits {
  const out: Record<keyof ProbeLimits, number> = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ProbeLimits)[]) {
    const v = partial?.[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[key] = Math.min(v, CEILINGS[key]);
  }
  return out;
}

/**
 * Minimal, fixed child environment. Nothing is inherited from the parent.
 *
 * Windows caveat: libuv re-injects a set of required variables
 * (`PATH`, `USERPROFILE`, `USERNAME`, `SYSTEMROOT`, `TEMP`, etc.) into the
 * child environment even when they are absent from the supplied env block
 * (`uv_spawn` required_vars).  The minimal-env contract is therefore weaker
 * on Windows — those extra keys will appear in the child's `process.env`.
 */
export const PROBE_ENV: Readonly<Record<string, string>> = Object.freeze({
  LC_ALL: 'C',
  NO_COLOR: '1',
  TERM: 'dumb',
});

export function buildProbePlan(limits: ProbeLimits): ProbePlan {
  return {
    versionArgv: ['--version'],
    helpSuffix: '--help',
    tokenGrammar: SUBCOMMAND_TOKEN_RE.source,
    limits,
    env: PROBE_ENV,
    guarantees: [
      'only --version and [subcommand...] --help are run',
      'documented examples and business commands are never run',
      'no shell, stdin closed, minimal env, empty temporary cwd',
      'binary hash is rechecked before every probe; a change aborts discovery',
      'result is a draft for manual review; nothing is registered or granted',
    ],
  };
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Strip ANSI escapes and control characters, normalise newlines, cap length.
 * When the text is truncated a `… (N more chars)` marker is appended so
 * callers (and any consent prompt) know the output was cut.
 *
 * Pass `marker: false` to suppress the truncation marker — useful when the
 * result is embedded in a structured field (e.g. a manifest `displayName`)
 * where a trailing newline or prose suffix would be invalid.
 */
export function sanitizeText(text: string, maxChars: number, opts?: { marker?: boolean }): string {
  const clean = text.replace(/\r\n?/g, '\n').replace(ANSI_RE, '').replace(CONTROL_RE, '');
  if (clean.length <= maxChars) return clean;
  if (opts?.marker === false) return clean.slice(0, maxChars);
  const remaining = clean.length - maxChars;
  return `${clean.slice(0, maxChars)}\n… (${remaining} more chars)`;
}
