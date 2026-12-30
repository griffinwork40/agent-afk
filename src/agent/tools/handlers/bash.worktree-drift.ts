/** Best-effort guard for explicit checkout switches, not a general shell write policy. */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ToolHandlerContext } from '../types.js';
import { baseName, resolveSegment, tokenizeSegments } from '../readonly-bash.tokenizer.js';
import { SUBSTITUTION } from '../readonly-bash.tokenizer.env.js';
import { destructiveGitHeredocView } from '../readonly-bash.destructive-git.heredoc.js';
import { realpathSafe } from './path-policy.roots.js';
import { checkoutDenial } from './worktree-drift.js';

// Don't normalize `link/..` before the filesystem has followed the link.
function physicalPath(base: string, value: string): string {
  const root = path.parse(value).root;
  let current = realpathSafe(path.isAbsolute(value) ? root : base);
  const relative = path.isAbsolute(value) ? value.slice(root.length) : value;
  for (const seg of relative.split(/[/\\]+/)) {
    if (!seg || seg === '.') continue;
    current = seg === '..' ? path.dirname(current) : realpathSafe(path.join(current, seg));
  }
  return current;
}

// A linked checkout's private admin directory lives OUTSIDE the checkout.
// Match its exact gitfile target, never the common .git or all of worktrees/.
function ownGitDir(checkout: string, target: string): boolean {
  try {
    const gitfile = readFileSync(path.join(checkout, '.git'), 'utf8');
    const match = /^gitdir: (.+)$/.exec(gitfile.trimEnd());
    return !!match && path.relative(physicalPath(checkout, match[1]!), target) === '';
  } catch {
    return false;
  }
}

/** Expand a one-level `$VAR` / `${VAR}` reference from the script's variable map. */
function expandVar(value: string, vars: ReadonlyMap<string, string>): string {
  const m = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(value);
  return m !== null ? (vars.get(m[1]!) ?? value) : value;
}

// History: #6098 — unquoted substitutions in directory arguments (e.g. `git -C $(pwd) status`,
// `cd src/$(basename foo)`) are refused because the guard cannot evaluate them at parse time.
// This is an intentional trade-off: a substitution that stays within the checkout is
// indistinguishable from one that escapes it without shell execution. (#6098 item 1)
/** Contains a `$VAR`, `$(…)` or backtick whose expansion the guard cannot know. */
const hasExpansion = (word: string): boolean => /[$`]/.test(word) || word.includes(SUBSTITUTION);

/** Only global options: e.g. `git commit -C HEAD` is NOT a directory switch. */
function gitDenial(checkout: string, cwd: string, argv: readonly string[], vars: ReadonlyMap<string, string>): string | undefined {
  let base = cwd;
  const selectors: { flag: string; value: string }[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === SUBSTITUTION) continue; // may expand to nothing or to an option
    if (!token.startsWith('-') || token === '--') break;
    if (token === '-c' || token === '--config-env' || token === '--namespace') { i++; continue; }
    if (token.startsWith('-C')) {
      const raw = token === '-C' ? argv[++i] : token.slice(2).replace(/^=/, '');
      if (!raw) continue;
      const value = expandVar(raw, vars);
      if (value.startsWith('~') || hasExpansion(value)) return unresolved(`git -C ${raw}`);
      base = physicalPath(base, value);
      const denial = checkoutDenial(checkout, base);
      if (denial) return denial;
      continue;
    }
    const option = /^(--git-dir|--work-tree)(?:=(.*))?$/.exec(token);
    if (!option) continue;
    const raw = option[2] ?? argv[++i];
    if (!raw) continue;
    // The shell expands `~` only at the start of a word, so `--git-dir=~` stays literal.
    if (option[2] === undefined && raw.startsWith('~')) return unresolved(`git ${option[1]!} ${raw}`);
    selectors.push({ flag: option[1]!, value: expandVar(raw, vars) });
  }
  // Git interprets relative --git-dir/--work-tree against the final -C.
  for (const { flag, value } of selectors) {
    if (hasExpansion(value)) return unresolved(`git ${flag} ${value}`);
    // A $VAR expanded to `~` by expandVar yields a home-relative path the guard
    // cannot resolve (physicalPath would treat it as a literal `~` directory name).
    if (value.startsWith('~')) return unresolved(`git ${flag} ${value}`);
    const target = physicalPath(base, value);
    const denial = checkoutDenial(checkout, target);
    if (denial && !(flag === '--git-dir' && ownGitDir(checkout, target))) return denial;
  }
  return undefined;
}

// Environment variable names git uses as repository selectors.
const GIT_ENV_SELECTORS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR'] as const;

/** Check git env-var selectors (GIT_DIR, GIT_WORK_TREE) set before the git command. */
function gitEnvDenial(checkout: string, base: string, vars: ReadonlyMap<string, string>): string | undefined {
  for (const key of GIT_ENV_SELECTORS) {
    const value = vars.get(key);
    if (!value) continue;
    if (hasExpansion(value)) return unresolved(`${key}=${value}`);
    // The shell expands a leading `~` in a bare assignment value (GIT_DIR=~/x), and
    // expandVar resolves a $VAR that itself holds `~` — both yield a home-relative path
    // the guard cannot safely resolve without knowing the real home directory at runtime.
    if (value.startsWith('~')) return unresolved(`${key}=${value}`);
    const target = physicalPath(base, value);
    const denial = checkoutDenial(checkout, target);
    if (denial && !(key === 'GIT_DIR' && ownGitDir(checkout, target))) return denial;
  }
  return undefined;
}

// Every directory the shell might be in. A `cd` that can fail leaves the old
// directory possible too, so later selectors are checked against all of them.
type Cwds = readonly string[];
interface ShellState {
  cwds: Cwds; oldpwd: Cwds | undefined; dirs: Cwds[]; vars: Map<string, string>;
  /** Physical paths `mkdir` created earlier; shared with subshells, like the filesystem. */
  created: Set<string>;
  cdVarsTouched: boolean;
  /** States before each `&&`/`||` of the current list: the list may stop at any of them. */
  skipped: Snapshot[];
  /** `mkdir` targets recorded under a condition; only possibly created once the list ends. */
  tentative: string[];
  /** Inside an and-or list (or a subshell that itself may not run). */
  cond: boolean; baseCond: boolean;
  /** The pushd stack differs between possible paths. */
  dirsUnknown: boolean;
}
type Snapshot = Pick<ShellState, 'cwds' | 'oldpwd' | 'dirs'>;
// Each `cd` into a missing directory keeps the old one possible too, so the set
// can double per `cd`. Past this many candidates, refuse rather than spend
// seconds of synchronous stat/realpath before spawn.
const MAX_CWDS = 16;
// `cd`/`pushd` resolve through CDPATH and `cd -` through OLDPWD; once a script
// touches either, its destinations are no longer predictable.
const CD_VARS = /\b(?:CDPATH|OLDPWD)\b/;

const firstDenial = (checkout: string, cwds: Cwds): string | undefined =>
  cwds.map(cwd => checkoutDenial(checkout, cwd)).find(Boolean);
const unresolved = (what: string): string =>
  `Refusing \`${what.replaceAll(SUBSTITUTION, '$(…)')}\`: its destination cannot be resolved inside your isolated worktree. Use relative paths in the assigned checkout.`;
const isDir = (target: string): boolean => {
  try { return statSync(target).isDirectory(); } catch { return false; }
};

/** Record `mkdir [-p] [-m mode] dir…` targets (and their missing parents) as existing. */
function recordMkdir(state: ShellState, cwds: Cwds, argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-m' || arg === '--mode') { i++; continue; }
    // `mkdir -p build/$(…)` still creates `build`.
    const known = arg.includes(SUBSTITUTION)
      ? arg.slice(0, Math.max(0, arg.lastIndexOf('/', arg.indexOf(SUBSTITUTION)))) : arg;
    if (!known || known.startsWith('-') || hasExpansion(known)) continue;
    for (const cwd of cwds) {
      for (let dir = physicalPath(cwd, known); !isDir(dir) && !state.created.has(dir); dir = path.dirname(dir)) {
        state.created.add(dir);
        if (state.cond) state.tentative.push(dir);
      }
    }
  }
}

/** The directories a `cd`/`pushd` may leave the shell in, or a denial string. */
function destination(state: ShellState, cmd: string, dir: string | undefined): Cwds | string | undefined {
  if (cmd === 'pushd' && dir === undefined) {
    return state.dirsUnknown ? unresolved('pushd') : state.dirs.at(-1); // swap with the stack top
  }
  if (cmd === 'cd' && dir === '-') return state.oldpwd ?? unresolved('cd -');
  const exists = (target: string): boolean => state.created.has(target) || isDir(target);
  if (dir === undefined || dir === '~' || dir.startsWith('~/')) {
    const home = physicalPath(homedir(), dir && dir.length > 1 ? dir.slice(2) : '.');
    return exists(home) ? [home] : [...state.cwds, home];
  }
  if (dir.startsWith('~') || hasExpansion(dir) || (cmd === 'pushd' && /^[+-]\d+$/.test(dir))) {
    return unresolved(`${cmd} ${dir}`);
  }
  const targets = state.cwds.map(cwd => physicalPath(cwd, dir));
  // On win32 the tokenizer treats `\` as a path separator (Windows shells), but
  // Git Bash reads it as a POSIX escape character, so `.\\.` means `..` there.
  // Resolve the word both ways and deny if EITHER interpretation leaves the
  // checkout — checking only the separator form allows `cd .\.` to bypass the
  // guard on a Git Bash host. (#5967 item 2)
  const extraTargets: string[] = [];
  if (process.platform === 'win32' && dir.includes('\\')) {
    // POSIX interpretation: `\X` → `X` (drop the backslash, keep the next char).
    const posixDir = dir.replace(/\\(.)/g, '$1');
    if (posixDir !== dir) {
      for (const cwd of state.cwds) extraTargets.push(physicalPath(cwd, posixDir));
    }
  }
  const allTargets = extraTargets.length > 0 ? [...targets, ...extraTargets] : targets;
  // `cd missing` fails and stays put; a target created by an unparsed command may succeed.
  return allTargets.every(exists) ? allTargets : [...state.cwds, ...allTargets];
}

function changeDir(checkout: string, state: ShellState, cmd: string, dir: string | undefined): string | undefined {
  const dest = destination(state, cmd, dir);
  if (dest === undefined) return undefined;
  if (typeof dest === 'string') return dest;
  const next = [...new Set(dest)];
  if (next.length > MAX_CWDS) return unresolved(`${cmd} ${dir ?? ''}`.trimEnd());
  const denial = firstDenial(checkout, next);
  if (denial) return denial;
  if (cmd === 'pushd') {
    if (dir === undefined) state.dirs.pop();
    state.dirs.push(state.cwds);
  }
  state.oldpwd = state.cwds;
  state.cwds = next;
  return undefined;
}

function checkSegment(checkout: string, state: ShellState, words: readonly string[]): string | undefined {
  const prefix = /^(?:if|then|else|elif|while|until|do|!|\{)$/.test(words[0]!);
  if (words.some(word => CD_VARS.test(word))) state.cdVarsTouched = true;
  const segment = resolveSegment(prefix ? words.slice(1) : words, state.vars);
  if (!segment) return undefined;
  // `env -C dir cmd` / `sudo -D dir cmd` run cmd elsewhere without moving the shell.
  // `env -S payload` is spliced back into argv, so a plain-word payload is checked
  // below like any command. splitString marks a payload with quotes, escapes or
  // `$`/backtick, whose real split the whitespace split cannot reproduce: refuse it.
  if (segment.splitString) return unresolved('env -S');
  let cwds = state.cwds;
  for (const dir of segment.chdirs ?? []) {
    if (dir.startsWith('~') || hasExpansion(dir)) return unresolved(`-C ${dir}`);
    cwds = cwds.map(cwd => physicalPath(cwd, dir));
    const denial = firstDenial(checkout, cwds);
    if (denial) return denial;
  }
  const cmd = baseName(segment.command);
  if (cmd === 'git' || cmd === 'git.exe') {
    for (const cwd of cwds) {
      const denial = gitEnvDenial(checkout, cwd, state.vars) ?? gitDenial(checkout, cwd, segment.argv, state.vars);
      if (denial) return denial;
    }
  } else if (cmd === 'popd') {
    if (state.dirsUnknown) return unresolved('popd after a conditional directory change');
    // +0 selects the current directory, just like bare popd.
    if (!segment.argv.some(arg => arg !== '+0' && /^(?:-n|[+-]\d+)$/.test(arg))) {
      const top = state.dirs.pop();
      if (top) { state.oldpwd = state.cwds; state.cwds = top; }
    }
  } else if (cmd === 'mkdir') {
    recordMkdir(state, cwds, segment.argv);
  } else if (cmd === 'cd' || cmd === 'pushd') {
    if (segment.chdirs) return unresolved(`${cmd} under a directory-switching wrapper`);
    if (state.cdVarsTouched) return unresolved(`${cmd} after CDPATH/OLDPWD is set`);
    return changeDir(checkout, state, cmd, segment.argv.find(arg => !/^(?:--|-[LPe@n]+)$/.test(arg)));
  }
  return undefined;
}

const union = (lists: readonly Cwds[]): Cwds => [...new Set(lists.flat())];

/**
 * End an and-or list: any command after a `&&`/`||` may not have run, so every
 * state before one stays possible, and its `mkdir`s only possibly happened.
 */
function endList(state: ShellState): string | undefined {
  const { skipped } = state;
  state.skipped = [];
  if (!state.baseCond) {
    for (const dir of state.tentative) state.created.delete(dir);
    state.tentative = [];
  }
  state.cond = state.baseCond;
  if (skipped.length === 0) return undefined;
  state.cwds = union([state.cwds, ...skipped.map(s => s.cwds)]);
  if (state.cwds.length > MAX_CWDS) return unresolved('cd after a conditional directory change');
  const oldpwds = [state.oldpwd, ...skipped.map(s => s.oldpwd)];
  state.oldpwd = oldpwds.some(o => o === undefined) ? undefined : union(oldpwds as Cwds[]);
  const same = (dirs: readonly Cwds[]): boolean =>
    dirs.length === state.dirs.length && dirs.every((d, i) => d === state.dirs[i]);
  if (!skipped.every(s => same(s.dirs))) state.dirsUnknown = true;
  return undefined;
}

function checkScript(command: string, checkout: string, cwd: string): string | undefined {
  let state: ShellState = {
    cwds: [cwd], oldpwd: undefined, dirs: [], vars: new Map(), created: new Set(), cdVarsTouched: false,
    skipped: [], tentative: [], cond: false, baseCond: false, dirsUnknown: false,
  };
  const parents: { state: ShellState; skippedFromOr: boolean[] }[] = [];
  let afterAndOr = false;
  // Parallel to state.skipped: true when that snapshot was pushed by `||`
  // (the or-branch fires on failure of the preceding command, so the following
  // command may run from the pre-operator state). False for `&&` (the following
  // command only runs when the preceding one succeeded — state is deterministic).
  let skippedFromOr: boolean[] = [];
  for (const words of tokenizeSegments(command, { literalPaths: true, subshells: true })) {
    if (words === '&&' || words === '||') {
      // Push a snapshot that captures the full union of everything reachable up
      // to this operator, so that a later `||` successor command's check can
      // widen to it. (#5967 item 1)
      const mergedCwds = union([state.cwds, ...state.skipped.map(s => s.cwds)]);
      const mergedOldpwds = [state.oldpwd, ...state.skipped.map(s => s.oldpwd)];
      const mergedOldpwd = mergedOldpwds.some(o => o === undefined)
        ? undefined : union(mergedOldpwds as Cwds[]);
      state.skipped.push({ cwds: mergedCwds, oldpwd: mergedOldpwd, dirs: [...state.dirs] });
      skippedFromOr.push(words === '||');
      state.cond = true;
      afterAndOr = true;
      continue;
    }
    if (words === '(') {
      // A subshell or substitution after `||` starts from any state its list may be in,
      // and the list goes on after it: keep the `||` history for the closing `)`.
      const last = skippedFromOr.some(Boolean) ? state.skipped.at(-1) : undefined;
      parents.push({ state, skippedFromOr });
      state = {
        ...state, cwds: last ? union([state.cwds, last.cwds]) : state.cwds, dirs: [...state.dirs], vars: new Map(state.vars),
        skipped: [], tentative: [], baseCond: state.cond,
      };
      skippedFromOr = [];
      afterAndOr = false;
      continue;
    }
    if (words === ')') {
      const child = state;
      const parent = parents.pop();
      state = parent?.state ?? state;
      if (state !== child) state.tentative.push(...child.tentative);
      skippedFromOr = parent?.skippedFromOr ?? [];
      afterAndOr = false;
      continue;
    }
    if (!afterAndOr) {
      skippedFromOr = [];
      const denial = endList(state);
      if (denial) return denial;
    } else {
      // A command following `||` can run from the pre-operator state (when the
      // preceding command failed). The last snapshot holds the full union of
      // states reachable before that `||`, so we widen state.cwds for this
      // check. We do NOT widen after a plain `&&`: the predecessor definitely
      // ran and succeeded, so the current state is deterministic. (#5967 item 1)
      //
      // We also widen after `&&` when ANY earlier snapshot in the same list
      // came from `||`: `true || cd src && git` — git follows `&&`, but `||`
      // earlier in the list may have caused cd src to be skipped, so the shell
      // could still be at the pre-`||` position when git runs.
      const needsWiden = skippedFromOr.some(Boolean) && state.skipped.length > 0;
      if (needsWiden) {
        const savedCwds = state.cwds;
        const lastSkip = state.skipped[state.skipped.length - 1]!;
        const widened = union([state.cwds, lastSkip.cwds]);
        state.cwds = widened;
        afterAndOr = false;
        const denial = checkSegment(checkout, state, words);
        if (state.cwds === widened) {
          // checkSegment did not move the shell (git, mkdir, etc.) — restore.
          state.cwds = savedCwds;
        } else if (skippedFromOr[skippedFromOr.length - 1] === false) {
          // A later `&&` command runs only if this `cd` succeeded, so it needs no
          // widening back to the pre-`||` states. (#6096 item 1)
          // Keep `state.skipped`: this `cd` may have failed or never run, and a
          // later `||` or list end must still consider the states before it.
          skippedFromOr = skippedFromOr.map(() => false);
        }
        if (denial) return denial;
        continue;
      }
    }
    afterAndOr = false;
    const denial = checkSegment(checkout, state, words);
    if (denial) return denial;
  }
  return undefined;
}

/** Before checkpointing or either spawn path, independent of the advisory scan and permission mode. */
export function bashCheckoutDenial(
  command: string, context: ToolHandlerContext | undefined, factoryCwd?: string,
): string | undefined {
  const checkout = context?.isolatedWorktreePath;
  if (checkout === undefined) return undefined;
  const cwd = context?.resolveBase ?? factoryCwd ?? process.cwd();
  const drift = checkoutDenial(checkout, cwd);
  if (drift) return drift;
  const view = destructiveGitHeredocView(command);
  for (const script of [view.command, ...view.scripts]) {
    const denial = checkScript(script, checkout, cwd);
    if (denial) return denial;
  }
  return undefined;
}
