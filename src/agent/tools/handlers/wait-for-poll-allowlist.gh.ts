/**
 * gh (GitHub CLI) read-only argv allowlist for wait_for polling.
 *
 * Invariant: POSITIVE allowlist at two levels. A gh subcommand family/verb
 * absent from GH_SAFE_SUBCOMMANDS is refused, and `gh api` (the only family
 * that takes an arbitrary endpoint) must also pass a positive FLAG allowlist:
 * any request-body flag (`-f`/`--raw-field`, `-F`/`--field`, `--input`), a
 * non-GET `-X`/`--method`, or the `graphql` endpoint is refused. `gh api`
 * switches to POST as soon as a parameter is added, so a negative
 * method-only check is not enough. Unknown flags fail closed.
 *
 * Flags that never return (`--watch`) or open a browser (`--web`/`-w`) are
 * refused on every family — except `gh run list -w`, where `-w` is
 * `--workflow <name>`.
 *
 * @module agent/tools/handlers/wait-for-poll-allowlist.gh
 */

import { argvAllowed, type ArgvSpec } from './wait-for-poll-allowlist.argv.js';

const set = (words: string): ReadonlySet<string> => new Set(words.trim().split(/\s+/));

/**
 * Read-only, non-streaming gh families. `null` = no sub-verb required.
 * Deliberately absent: `run watch` (never returns until the run ends),
 * `workflow run` (dispatches a workflow), and every create/edit/merge/set verb.
 */
const GH_SAFE_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
  ['run',       set('view list')],
  ['pr',        set('view list checks diff status')],
  ['issue',     set('view list status')],
  ['release',   set('view list')],
  ['workflow',  set('view list')],
  ['repo',      set('view list')],
  ['api',       null], // endpoint + flags validated by ghApiReason
  ['secret',    set('list')],
  ['variable',  set('list')],
  ['cache',     set('list')],
  ['label',     set('list')],
  ['milestone', set('list')],
  ['gist',      set('view list')],
  ['ruleset',   set('view list')],
  ['codespace', set('list')],
  ['extension', set('list')],
  ['search',    set('repos prs issues commits')],
  ['status',    null], // `gh status` takes no subcommand
]);

/**
 * `gh api` output/transport flags. Deliberately absent: -f --raw-field
 * -F --field --input (request body → implicit POST), -X --method (handled
 * separately: GET only), --allow-escape-sequences.
 */
const GH_API: ArgvSpec = {
  flags: set(`-q --jq -t --template -H --header -i --include --paginate --slurp
    --hostname --cache --silent --verbose -p --preview`),
  valueShorts: 'qtHp',
};

/** `-X GET`, `-XGET`, `-X=GET`, `--method GET`, `--method=GET` → its value. */
const METHOD_FLAG = /^(?:-X|--method)(?:=?(.*))$/;

/** The GraphQL endpoint (bare, rooted, or full URL), which accepts mutations. */
const GRAPHQL_ENDPOINT = /(?:^|\/)graphql\/?(?:\?.*)?$/i;

/** Refuse `-H`/`--header` values that smuggle a method-override directive. */
const METHOD_OVERRIDE_HEADER = /method-override/i;

const HELP_API = 'gh api is limited to GET reads with --jq/--paginate/-H/-i/--hostname/--cache/-t';

/** Why a `gh api` argv (after `api`) is refused, or undefined for a read-only GET. */
export function ghApiReason(argv: readonly string[]): string | undefined {
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    const m = METHOD_FLAG.exec(t);
    if (m !== null) {
      const value = m[1] !== undefined && m[1] !== '' ? m[1] : argv[++i];
      if (value?.toUpperCase() !== 'GET') return `gh api --method ${value ?? '<missing>'} is not allowed; ${HELP_API}`;
      continue;
    }
    // Strip URL fragment before testing for the graphql endpoint so that
    // `gh api https://api.github.com/graphql#` does not slip past.
    if (!t.startsWith('-') && GRAPHQL_ENDPOINT.test(t.replace(/#.*$/, '')))
      return `gh api graphql is not allowed (it accepts mutations); ${HELP_API}`;
    rest.push(t);
  }
  // Check -H/--header values for method-override smuggling after argvAllowed
  // has validated flags, so we also catch `-H X-HTTP-Method-Override: POST`.
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if ((t === '-H' || t === '--header') && METHOD_OVERRIDE_HEADER.test(rest[i + 1] ?? ''))
      return `gh api -H with method-override is not allowed; ${HELP_API}`;
    if (/^-H(.+)$/.test(t) && METHOD_OVERRIDE_HEADER.test(t.slice(2)))
      return `gh api -H with method-override is not allowed; ${HELP_API}`;
  }
  return argvAllowed(rest, GH_API) ? undefined : `gh api flag is not on the read-only allowlist; ${HELP_API}`;
}

/** True for `--watch`, `--web`, or a short cluster containing `-w`. */
function isWatchOrWeb(token: string, allowShortW: boolean): boolean {
  if (/^--(?:watch|web)(?:=|$)/.test(token)) return true;
  return !allowShortW && /^-[A-Za-z]*w/.test(token);
}

/**
 * Skip leading global `-R <repo>`/`--repo <repo>` flags before the subcommand.
 * `gh -R owner/repo pr view 1` is equivalent to `gh pr view 1 --repo owner/repo`
 * and should be allowed by the same subcommand rules.
 */
function skipGlobalRepo(argv: readonly string[]): readonly string[] {
  let i = 0;
  while (i < argv.length) {
    const t = argv[i]!;
    if (t === '-R' || t === '--repo') { i += 2; continue; }
    if (/^(?:-R|--repo=)/.test(t)) { i += 1; continue; }
    break;
  }
  return i === 0 ? argv : argv.slice(i);
}

/** Why one `gh` argv (after `gh`) is refused, or undefined when it is a read-only poll. */
export function ghArgvReason(argv: readonly string[]): string | undefined {
  // A global -R/--repo flag before the subcommand is valid gh syntax; skip it
  // so `gh -R o/r pr view 1` is judged on `pr view 1`, not on `-R`.
  const normalised = skipGlobalRepo(argv);
  const family = normalised[0];
  if (family === undefined) {
    return 'gh requires a subcommand; use an allowlisted form such as `gh run view`, `gh pr checks`, or `gh issue list`';
  }
  if (family === 'run' && normalised[1] === 'watch') {
    return 'gh run watch does not return until the run finishes; poll `gh run view <id> --json status --jq \'.status\'` with stdout_equals: "completed" instead';
  }
  const allowed = GH_SAFE_SUBCOMMANDS.get(family);
  if (allowed === undefined) {
    return `gh ${family} is not on the wait_for allowlist; use a read-only subcommand (run view/list, pr view/checks/list, issue list, api, …)`;
  }
  if (allowed !== null) {
    const sub = normalised[1];
    if (sub === undefined || !allowed.has(sub)) {
      return `gh ${family} ${sub ?? '<missing>'} is not on the wait_for allowlist; allowed: ${[...allowed].join(', ')}`;
    }
  }
  const allowShortW = family === 'run' && normalised[1] === 'list'; // -w = --workflow there
  if (normalised.some((t) => isWatchOrWeb(t, allowShortW))) {
    return 'gh --watch/--web is not allowed in wait_for (never returns or opens a browser)';
  }
  return family === 'api' ? ghApiReason(normalised.slice(1)) : undefined;
}
