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
    if (!t.startsWith('-') && GRAPHQL_ENDPOINT.test(t)) return `gh api graphql is not allowed (it accepts mutations); ${HELP_API}`;
    rest.push(t);
  }
  return argvAllowed(rest, GH_API) ? undefined : `gh api flag is not on the read-only allowlist; ${HELP_API}`;
}

/** True for `--watch`, `--web`, or a short cluster containing `-w`. */
function isWatchOrWeb(token: string, allowShortW: boolean): boolean {
  if (/^--(?:watch|web)(?:=|$)/.test(token)) return true;
  return !allowShortW && /^-[A-Za-z]*w/.test(token);
}

/** Why one `gh` argv (after `gh`) is refused, or undefined when it is a read-only poll. */
export function ghArgvReason(argv: readonly string[]): string | undefined {
  const family = argv[0];
  if (family === undefined) {
    return 'gh requires a subcommand; use an allowlisted form such as `gh run view`, `gh pr checks`, or `gh issue list`';
  }
  if (family === 'run' && argv[1] === 'watch') {
    return 'gh run watch does not return until the run finishes; poll `gh run view <id> --json status --jq \'.status\'` with stdout_equals: "completed" instead';
  }
  const allowed = GH_SAFE_SUBCOMMANDS.get(family);
  if (allowed === undefined) {
    return `gh ${family} is not on the wait_for allowlist; use a read-only subcommand (run view/list, pr view/checks/list, issue list, api, …)`;
  }
  if (allowed !== null) {
    const sub = argv[1];
    if (sub === undefined || !allowed.has(sub)) {
      return `gh ${family} ${sub ?? '<missing>'} is not on the wait_for allowlist; allowed: ${[...allowed].join(', ')}`;
    }
  }
  const allowShortW = family === 'run' && argv[1] === 'list'; // -w = --workflow there
  if (argv.some((t) => isWatchOrWeb(t, allowShortW))) {
    return 'gh --watch/--web is not allowed in wait_for (never returns or opens a browser)';
  }
  return family === 'api' ? ghApiReason(argv.slice(1)) : undefined;
}
