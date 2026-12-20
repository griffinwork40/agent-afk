/**
 * Command-specific argv checks for wait_for polling.
 *
 * Invariant: the bash risk classifier is a UI approval heuristic that matches
 * only leading words (`git diff`, `find `, `curl -I `). It is NOT proof that a
 * command does not write: it rates `git diff --output=marker`,
 * `find . -fprint out` and `curl -I url -c jar` safe. wait_for executes
 * commands unattended, so every segment of every command — classifier-safe or
 * admitted by the read-only supplement — is re-checked here:
 *
 *   - git, curl, wget: POSITIVE per-family flag allowlists (unknown flag → refuse).
 *   - find: every write/exec action primary is refused.
 *
 * Programs outside these families keep whichever gate already admitted them
 * (the read-only builtin set or the classifier's exact-word safe table).
 * This module never changes bash tool classification.
 *
 * @module agent/tools/handlers/wait-for-poll-allowlist
 */

import { tokenizeSegments } from '../readonly-bash.tokenizer.js';
import { argvAllowed, type ArgvSpec } from './wait-for-poll-allowlist.argv.js';
import { gitArgvAllowed } from './wait-for-poll-allowlist.git.js';

const set = (words: string): ReadonlySet<string> => new Set(words.trim().split(/\s+/));

/**
 * curl read-only probe flags. Deliberately absent (they write files or run
 * config): -o -O --output --output-dir -D --dump-header -c --cookie-jar
 * --trace --trace-ascii --stderr --libcurl -w --write-out (`%output{}`)
 * -K --config -T --upload-file -d --data* -F --form -X --request --etag-save
 * --hsts --alt-svc --next.
 */
const CURL: ArgvSpec = {
  flags: set(`-I --head -s --silent -S --show-error -f --fail --fail-with-body -i --include
    -L --location --max-redirs -m --max-time --connect-timeout -H --header -A --user-agent
    --compressed -k --insecure --http1.1 --http2 --retry --retry-delay --retry-max-time
    -v --verbose -4 -6 --no-progress-meter`),
  valueShorts: 'mHA',
};

/** wget spider probes only; -o/-a (log files), -O, -e (wgetrc commands) are absent. */
const WGET: ArgvSpec = {
  flags: set(`--spider -q --quiet -nv --no-verbose -S --server-response -T --timeout -t --tries
    --max-redirect --no-check-certificate --header`),
  valueShorts: 'Tt',
  requireAny: set('--spider'),
};

/**
 * npm read-only subcommands allowed for polling. Only `view` (alias `info`,
 * `show`) is included — it fetches registry metadata without writing anything.
 * `npm view <pkg>@<version> version` is the canonical form for waiting until
 * a package version appears on the registry after `npm publish`.
 */
const NPM_READ_ONLY_SUBS = new Set(['view', 'info', 'show']);

/** find primaries that delete, write a file, or execute a program. */
const FIND_WRITE_PRIMARY = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/;

/** `2>&1`, `>&2`, `2>/dev/null`: no file write; mirrors risk-classifier.bash-safe. */
const NEUTRAL_REDIRECT = /(?:\d|&)?>>?(?:&(?:\d+|-)|\s*\/dev\/null\b)/g;

const ASSIGNMENT = /^[A-Za-z_]\w*=/;

/**
 * Strip what the classifier's safe table already looks through — leading
 * `VAR=val` assignments and the `pnpm exec` / `npx` launchers — so
 * `X=1 git diff --output=f` and `pnpm exec git diff --output=f` are judged on git.
 */
function commandWords(tokens: readonly string[]): readonly string[] {
  let i = 0;
  while (i < tokens.length && ASSIGNMENT.test(tokens[i]!)) i++;
  if (tokens[i] === 'pnpm' && tokens[i + 1] === 'exec') i += 2;
  else if (tokens[i] === 'npx') i++;
  return tokens.slice(i);
}

/** Why one tokenized segment is refused, or undefined when its argv is read-only. */
export function segmentArgvReason(tokens: readonly string[]): string | undefined {
  const words = commandWords(tokens);
  const cmd = words[0];
  if (cmd === undefined) return undefined;
  const argv = words.slice(1);
  // Basename bypass fix: only dispatch into per-family argv allowlists when the
  // command token is an unqualified name (no '/' present). A path-prefixed binary
  // like /evil/git shares the basename 'git' but is not the allowlisted binary.
  // Requiring !cmd.includes('/') closes the bypass without any filesystem resolution
  // at poll time, matching the same guard already applied in isReadOnlyPoll for npm.
  if (cmd.includes('/')) return undefined;
  switch (cmd) {
    case 'git':
      return gitArgvAllowed(argv) ? undefined : 'git subcommand or flag is not on the read-only allowlist';
    case 'curl':
      return argvAllowed(argv, CURL) ? undefined : 'curl flag is not on the read-only probe allowlist';
    case 'wget':
      return argvAllowed(argv, WGET) ? undefined : 'wget is only allowed as a --spider probe';
    case 'find':
      return argv.some((t) => FIND_WRITE_PRIMARY.test(t)) ? 'find action that writes or executes' : undefined;
    case 'npm': {
      // Only allow `npm view` (aliases: info, show) for registry metadata reads.
      // `npm view <pkg>@<version> version` is the canonical publish-poll form.
      const sub = argv[0];
      return sub !== undefined && NPM_READ_ONLY_SUBS.has(sub)
        ? undefined
        : 'npm subcommand is not on the read-only polling allowlist (only view/info/show are allowed)';
    }
    case 'gh': {
      // Invariant: positive allowlist — only read-only gh subcommand families
      // that exit quickly without blocking the Node event loop are permitted.
      // `gh run watch` is excluded: it streams live SSE for the full run
      // duration, freezing the loop. Subcommands absent from this map are
      // refused by default, so future blocking or mutating additions (e.g.
      // `gh run rerun`) cannot silently pass.
      //
      // Safe families (read-only, non-streaming):
      //   run: view, list | pr: view, list, checks, diff, status
      //   issue: view, list, status | release: view, list
      //   workflow: view, list, run | repo: view, list
      //   api (GET-style queries) | secret/variable/cache/label/milestone: list
      //   gist/ruleset/codespace/extension: view/list
      //   search: repos, prs, issues, commits | status (no subcommand)
      const GH_SAFE_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
        ['run',       new Set(['view', 'list'])],
        ['pr',        new Set(['view', 'list', 'checks', 'diff', 'status'])],
        ['issue',     new Set(['view', 'list', 'status'])],
        ['release',   new Set(['view', 'list'])],
        ['workflow',  new Set(['view', 'list', 'run'])],
        ['repo',      new Set(['view', 'list'])],
        ['api',       null], // any api path is allowed (GET-style metadata reads)
        ['secret',    new Set(['list'])],
        ['variable',  new Set(['list'])],
        ['cache',     new Set(['list'])],
        ['label',     new Set(['list'])],
        ['milestone', new Set(['list'])],
        ['gist',      new Set(['view', 'list'])],
        ['ruleset',   new Set(['view', 'list'])],
        ['codespace', new Set(['list'])],
        ['extension', new Set(['list'])],
        ['search',    new Set(['repos', 'prs', 'issues', 'commits'])],
        ['status',    null], // `gh status` takes no subcommand
      ]);
      const family = argv[0];
      if (family === undefined) {
        return 'gh requires a subcommand; use an allowlisted form such as `gh run view`, `gh pr checks`, or `gh issue list`';
      }
      // Special case: gh run watch blocks the Node event loop for the full run
      // duration by subscribing to a live SSE stream (~30 s per poll interval).
      // Surface the non-blocking alternative prominently in the refusal message.
      if (family === 'run' && argv[1] === 'watch') {
        return 'gh run watch blocks the event loop; use `gh run view <id> --json conclusion --jq \'.conclusion\'` with stdout_equals: "success" instead';
      }
      const allowed = GH_SAFE_SUBCOMMANDS.get(family);
      if (allowed === undefined) {
        return `gh ${family} is not on the wait_for allowlist; use a read-only subcommand (run view/list, pr view/checks/list, issue list, api, …)`;
      }
      if (allowed === null) return undefined; // family has no required sub-subcommand
      const sub = argv[1];
      if (sub === undefined || !allowed.has(sub)) {
        return `gh ${family} ${sub ?? '<missing>'} is not on the wait_for allowlist; allowed: ${[...allowed].join(', ')}`;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Argv check over every segment of `command` (applied to ALL wait_for commands). */
export function pollArgvReason(command: string): string | undefined {
  for (const tokens of tokenizeSegments(command.replace(NEUTRAL_REDIRECT, ' '))) {
    const reason = segmentArgvReason(tokens);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/**
 * True when `command` holds an unquoted `&` that backgrounds a job.
 *
 * Invariant: the tokenizer treats every `&` as a plain boundary, and `false &`
 * exits 0 from the async list, so wait_for would report a false success (and
 * leave a process running past the poll). `&&` and fd duplication (`>&1`,
 * `<&0`, `2>&-`) are not background operators; `&>file` and `|&` are refused
 * because /bin/sh (dash) parses them as `&` followed by a redirect/pipe.
 */
export function hasUnquotedBackgroundOp(command: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"') i++;
      continue;
    }
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '&') {
      if (command[i + 1] === '&') i++;
      else if (command[i - 1] !== '>' && command[i - 1] !== '<') return true;
    }
  }
  return false;
}
