import { classifyRisk } from '../../risk-classifier.js';
import { tokenizeSegments } from '../readonly-bash.tokenizer.js';
import { analyzeCommand, type CommandAnalysis } from '../../command-classifier.js';
import { hasUnquotedBackgroundOp, pollArgvReason, segmentArgvReason } from './wait-for-poll-allowlist.js';

// Invariant: this supplement belongs ONLY to wait_for. The bash tool's risk
// tables and approval policy must not change when a polling builtin is added.
const READ_ONLY = new Set([
  'test', '[', 'true', 'false', 'ls', 'cat', 'stat', 'grep', 'head', 'tail',
  'wc', 'pwd', 'readlink',
]);

/**
 * Token-aware mutation guard applied to EVERY wait_for command. Reuse the same
 * analysis as approval risk without replacing the stricter polling argv gate.
 */
export function pollMutationReason(command: string, analysis: CommandAnalysis = analyzeCommand(command)): string | undefined {
  const mutation = analysis.mutation;
  return mutation.mutating ? mutation.reason ?? 'mutating command' : undefined;
}

/** Reject syntax that can hide execution or writes before consulting safe rules. */
export function pollSyntaxReason(command: string, analysis: CommandAnalysis = analyzeCommand(command)): string | undefined {
  // Deliberately conservative even inside quotes: this is not a shell parser.
  // Refusing expansions also avoids the tokenizer's loss of quote provenance.
  if (/[$`\\]/.test(command)) return 'shell expansion, substitution or escaping is not supported';
  if (/[<>]/.test(command)) return 'shell redirection is not allowed';
  if (/[(){}\n\r]/.test(command)) return 'compound shell syntax is not supported';
  if (/(?:^|\s)#/.test(command)) return 'shell comments are not supported';
  // Reuse the existing token-aware mutation guard for quoted curl methods and
  // write-capable flags; the UI risk table alone is intentionally heuristic.
  return pollMutationReason(command, analysis);
}

/**
 * Commands whose first token is in this set are admitted by the per-family
 * argv allowlist in `wait-for-poll-allowlist.ts` rather than by the bash risk
 * classifier. When `segmentArgvReason` returns `undefined` for such a segment
 * the segment is considered read-only.
 *
 * `npm` — only `view`/`info`/`show` subcommands are allowed there.
 * `gh`  — positive subcommand allowlist (run view/list, pr view/checks/list,
 *         issue list, api, …); `gh run watch` and mutating subcommands refused.
 */
const ARGV_ALLOWLIST_FAMILIES = new Set(['npm', 'gh']);

/** Small, fail-closed addition to the existing risk classifier, not a shell interpreter. */
export function isReadOnlyPoll(command: string, cwd: string): boolean {
  const segments = tokenizeSegments(command);
  if (segments.length === 0) return false;
  return segments.every((tokens) => {
    const name = tokens[0];
    if (name === undefined) return false;
    if (READ_ONLY.has(name)) return name !== '[' || tokens.at(-1) === ']';
    // #4828: Commands in ARGV_ALLOWLIST_FAMILIES are gated by per-family argv
    // rules in wait-for-poll-allowlist.ts (e.g. `npm view/info/show` only).
    // segmentArgvReason returning undefined means the segment is read-only.
    //
    // Basename bypass fix: only match unqualified names (no '/' in the token).
    // A path-prefixed binary like /usr/local/bin/npm or /evil/npm shares the
    // basename 'npm' but is not the allowlisted binary — it may be an adversarial
    // replacement. Requiring name.includes('/') === false closes this gap without
    // any filesystem or shell resolution at poll time.
    if (!name.includes('/') && ARGV_ALLOWLIST_FAMILIES.has(name)) {
      return segmentArgvReason(tokens) === undefined;
    }
    // One classifyRisk call per pipeline segment, not per command string. Each
    // segment is a distinct command whose leading word must be independently
    // safe-listed. This is intentional: the migration doc's "one shared
    // analyzeCommand instance" refers to the CommandAnalysis object passed in by
    // callers (pollMutationReason / pollSyntaxReason / pollRefusalReason), not to
    // the per-segment risk probe here, which operates on reassembled token strings.
    // Quote each token so a data argument cannot become shell syntax on reparse.
    const quoted = tokens.map((token) => `'${token.replaceAll("'", "'\\''")}'`).join(' ');
    return classifyRisk('bash', { command: quoted }, { cwd }) === 'safe';
  });
}

/**
 * Single refusal gate for wait_for: undefined means the command may execute.
 *
 * Invariant: order is background `&` → syntax/mutation → per-command argv.
 * The argv check runs for classifier-`safe` commands too, because the risk
 * classifier matches leading words only and is not proof of non-mutation
 * (`git diff --output=f` and `find . -fprint f` rate `safe`). The character
 * syntax gate still applies only to the medium-risk supplement so #2750's
 * quoted `--jq` filters keep working.
 */
export function pollRefusalReason(
  command: string,
  risk: string,
  cwd: string,
  analysis: CommandAnalysis = analyzeCommand(command),
): string | undefined {
  if (hasUnquotedBackgroundOp(command)) return 'background operator (&) is not allowed; use && to chain';
  if (risk !== 'safe' && risk !== 'medium') return 'command is not on the read-only polling allowlist';
  const reason = (risk === 'medium' ? pollSyntaxReason(command, analysis) : pollMutationReason(command, analysis))
    ?? pollArgvReason(command);
  if (reason !== undefined) return reason;
  return risk === 'medium' && !isReadOnlyPoll(command, cwd)
    ? 'command is not on the read-only polling allowlist'
    : undefined;
}
