/** Legacy approval-tier policy. Kept separate from the mutation facet: a
 * medium-risk command is not necessarily mutating, nor is default-allow proof
 * of read-only execution. Tables retain their original order and raw view. */
import type { RiskVerdict } from './risk-classifier.js';
import type { MutationVerdict } from './command-classifier.js';
import { findHighBashPattern, isChmodDangerous, matchesAtWordStart } from './risk-classifier.bash-boundary.js';
import { isSafeAtCommandPosition } from './risk-classifier.bash-safe.js';
import { classifyRmRisk } from './risk-classifier.rm-predicate.js';

// ---------------------------------------------------------------------------
// Bash rule tables
// Checked in order; first match wins within each tier.
// The `high` table is checked before `medium`; `safe` patterns shortcut
// before the default-medium fallback.
// ---------------------------------------------------------------------------

const CHMOD_HIGH: RiskVerdict = { level: 'high', reason: "bash-pattern: matched 'chmod'", category: 'bash-destructive' };

/** chmod at a shell-word start that widens permissions (#5293). */
function isChmodDangerousAtWordStart(cmd: string): boolean {
  return matchesAtWordStart(cmd, 'chmod') && isChmodDangerous(cmd);
}

/**
 * Bash commands that map to `high` risk.
 * Sources: common destructive/irreversible shell patterns.
 */
const BASH_HIGH: readonly string[] = [
  'rm -rf',
  'rm ',
  'sudo',
  'eval ',
  'chown',
  'git push --force',
  'git push -f',
  'git reset --hard',
  'mkfs',
  'fdisk',
  'diskutil eraseDisk',
  'dd if=',
  'dd of=',
  '| sh',
  '| bash',
  '|sh',
  '|bash',
  // Outbound HTTP write methods — autonomous agents posting to external APIs
  // can send irreversible mutations (payments, emails, Webhooks) without a
  // human in the loop. BASH_HIGH gates these behind the AFK approval prompt.
  // Note: `curl https://… | bash` already matches `| bash` above; these entries
  // catch curl-to-API patterns that don't pipe to a shell.
  //
  // Prefixless forms (`-X POST` not `curl -X POST`) deliberately match even
  // when intervening flags separate curl from the method flag — e.g.
  // `curl -H 'Content-Type: …' -X POST`. `-X POST` and `--request POST` are
  // unambiguous curl/wget syntax; no false-positive risk from other CLIs.
  // The `-XPOST` no-space form is valid curl shorthand.
  '-X POST',
  '-X PUT',
  '-X PATCH',
  '-X DELETE',
  '-XPOST',
  '-XPUT',
  '-XPATCH',
  '-XDELETE',
  '--request POST',
  '--request PUT',
  '--request PATCH',
  '--request DELETE',
  'curl --data',
  'curl -d',
  'curl -F',
  'wget --post-data',
  'wget --post-file',
  'launchctl load',
  'launchctl bootstrap',
  'launchctl submit',
  'launchctl start ',
  'launchctl kickstart',
  'launchctl enable ',
  'systemctl enable ',
  'systemctl start ',
  'systemctl daemon-reload',
  // Real binaries whose names merely CONTAIN a token above (GNU coreutils `g*`
  // on macOS, secure-rm, partitioners, sudoers editor). Plain `includes` used
  // to catch them; word-start matching (#3534) needs them listed explicitly.
  'grm ',
  'srm ',
  'gchmod',
  'gchown',
  'gdd if=',
  'gdd of=',
  'dcfldd',
  'dc3dd',
  'gsudo',
  'sfdisk',
  'cfdisk',
  'gfdisk',
  'visudo',
];

/**
 * Bash commands that map to `medium` risk.
 * These are reversible-but-notable operations: pushes (without --force),
 * installs, redirects, moves.
 */
const BASH_MEDIUM: readonly string[] = [
  'git push',
  'git reset',
  'git commit',
  'git stash drop',
  'git stash clear',
  'npm install',
  'pnpm install',
  'yarn',
  'pip install',
  'apt ',
  'apt-get ',
  'brew install',
  'tee ',
  ' > ',
  ' >> ',
  'mv ',
  'cp ',
  'mkdir',
  'touch',
  'pnpm build',
  'tsc ',
  'eslint --fix',
];

/**
 * Bash commands that map to `safe`.
 * Read-only operations and test/lint invocations with no side-effects.
 */
const BASH_SAFE: readonly string[] = [
  'pnpm test',
  'vitest',
  'jest',
  'pytest',
  'cargo test',
  'go test',
  'git status',
  'git log',
  'git diff',
  'git show',
  'ls ',
  'cat ',
  'head ',
  'tail ',
  'find ',
  'grep ',
  'echo ',
  'printf ',
  // GitHub CLI read-only subcommands — commonly used by agents to poll CI/PR
  // status without mutating anything. Only the read-access verbs (view, list,
  // checks, status, diff) are safe-listed; mutating verbs (merge, create, edit,
  // close, comment, review, approve) are NOT listed here and fall through to
  // the default-medium rule.
  // Matched by leading words at command position (risk-classifier.bash-safe.ts)
  // so `gh pr view --json` and `gh run list --limit 5` both hit the entry. The
  // check order (high → medium → safe) means any command that ALSO contains a
  // BASH_HIGH token (e.g. `| bash`) is gated before it ever reaches this table.
  'gh pr view',
  'gh pr list',
  'gh pr checks',
  'gh pr status',
  'gh pr diff',
  'gh run view',
  'gh run list',
  'gh run watch',
  'gh issue view',
  'gh issue list',
  'gh issue status',
  'gh repo view',
  // curl/wget read-only HTTP probes — these modes are non-mutating and widely
  // used in CI health checks. `-I`/`--head` issue an HTTP HEAD request; `-sI`
  // combines silent + HEAD. Note: `-si` (lowercase i) prints response headers
  // for a GET — still read-only, but NOT a HEAD probe. `wget --spider` is the
  // wget equivalent of HEAD mode.
  'curl --head',
  'curl -I ',
  'curl -sI ',
  'curl -si ', // trailing space is intentional — blocks `-siX POST` (flags without separator)
  'wget --spider',
];

/**
 * Classify the risk level of a bash command string.
 *
 * @param cmd      - The raw command string to classify.
 * @param mutation - Lazy accessor for the mutation verdict (avoids work when
 *                   the command is high-risk and mutation need not be checked).
 * @param tokenize - Dual-view tokenizer accessor. Callers MUST preserve the
 *                   distinction between the raw view (`cmd` itself) and any
 *                   neutral-redirect-stripped view: each view string is used as
 *                   a Map key inside {@link analyzeCommand}, so passing the
 *                   wrong view collapses two logically distinct cache entries
 *                   into one and can return stale tokens for the wrong input.
 *                   Concretely: raw tokens are used for mutation/hook matching;
 *                   the redirect-stripped view is used for approval risk only.
 *                   Future callers that introduce a third view must pass a
 *                   distinct key string so the cache entry remains isolated.
 */
export function classifyCommandRisk(
  cmd: string,
  mutation: () => MutationVerdict,
  tokenize: (view: string) => readonly (readonly string[])[],
): RiskVerdict {
  // Invariant: scan the original command for HIGH before MEDIUM before SAFE.
  // No heredoc stripping or quote parsing: wrappers, interpreters and later
  // consumers can execute any payload. HIGH tokens are only discounted when
  // glued to a preceding word character (`platform `, `retrieval `), which
  // can never start a shell word — see risk-classifier.bash-boundary.ts.
  const high = findHighBashPattern(cmd, BASH_HIGH);
  if (high !== undefined) {
    // Secondary predicate for plain `rm` (#5292): `rm -rf` (index 0) stays
    // unconditionally HIGH. Only the plain `'rm '` token (index 1) is eligible
    // for downgrade — when classifyRmRisk determines the arguments target only
    // declared-ephemeral locations with no recursive/structural flags, it
    // returns 'medium' so routine daemon temp-file cleanup is auto-allowed.
    if (high === 'rm ') {
      const rmLevel = classifyRmRisk(cmd);
      if (rmLevel === 'medium') {
        // Item 1: even though rm itself is ephemeral-safe, check whether the
        // command also contains another BASH_HIGH pattern (e.g. chmod, eval).
        // Skip indices 0 ('rm -rf') and 1 ('rm ') which already fired.
        //
        // Single-pass scan: matchesAtWordStart for each literal table entry
        // (indices 2+). Avoids SEPARATOR_EVASION re-matching the same rm token
        // which would falsely return high for a plain ephemeral rm.
        //
        // A tail-rescan pass is not needed here: classifyRmRisk returns 'medium'
        // only when hasShellSeparator() is false (no ;, |, &, or \n present),
        // so there is no shell-separator position to rescan after. Any command
        // containing a shell separator already returns 'high' from classifyRmRisk.
        for (const p of BASH_HIGH.slice(2)) {
          if (matchesAtWordStart(cmd, p)) {
            return { level: 'high', reason: `bash-pattern: matched '${p}'`, category: 'bash-destructive' };
          }
        }
        // chmod left BASH_HIGH in #5293; apply its secondary predicate here too.
        if (isChmodDangerousAtWordStart(cmd)) return CHMOD_HIGH;
        return { level: 'medium', reason: `bash-pattern: matched '${high}' (ephemeral-safe)`, category: 'bash-mutating' };
      }
    }
    return { level: 'high', reason: `bash-pattern: matched '${high}'`, category: 'bash-destructive' };
  }
  // Secondary predicate: chmod is only high-risk when it widens permissions
  // (octal with group/other write bits, symbolic g+w/o+w/+w, -R recursive, or
  // system-directory / path-traversal target). Bare `chmod +x script.sh` is benign.
  // (#5293 — gate-precision-audit 2026-11-23 found 0% precision on bare 'chmod').
  if (isChmodDangerousAtWordStart(cmd)) return CHMOD_HIGH;
  for (const p of BASH_MEDIUM) {
    if (cmd.includes(p)) return { level: 'medium', reason: `bash-pattern: matched '${p}'`, category: 'bash-mutating' };
  }
  // SAFE requires every segment to start with a safe-table command — never a
  // substring hit inside an argument (`--head`, `"cat food"`); see
  // risk-classifier.bash-safe.ts.
  //
  // Guard: even when the command-position check passes, run `classifyBashCommand`
  // (the readonly-bash tokenizer-based classifier) as a second opinion. It catches
  // mutation patterns that the simple substring HIGH table misses when the signal
  // is quoted or flag-separated — e.g. `curl -I … -X "POST"` where `-X POST`
  // (unquoted) is in BASH_HIGH but `-X "POST"` (quoted method) is not, yet the
  // tokenizer's CURL_WRITE_METHOD regex still flags it. If either classifier says
  // mutating, return high. This is strictly tightening: no previously-high or
  // previously-medium verdict changes, only safe→high for the divergent cases.
  // (#3846 golden case: `curl -I https://example.com -X "POST"`)
  if (isSafeAtCommandPosition(cmd, BASH_SAFE, tokenize)) {
    const guard = mutation();
    if (guard.mutating) {
      return { level: 'high', reason: `bash-mutation-guard: ${guard.reason ?? 'mutation detected'}`, category: 'bash-destructive' };
    }
    return { level: 'safe', category: 'read-only' };
  }
  // Default: medium — unknown bash commands are not safe by assumption.
  return { level: 'medium', category: 'bash-mutating' };
}
