/** Best-effort guard for explicit checkout switches, not a general shell write policy. */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ToolHandlerContext } from '../types.js';
import { baseName, resolveSegment, tokenizeSegments } from '../readonly-bash.tokenizer.js';
import { destructiveGitHeredocView } from '../readonly-bash.destructive-git.heredoc.js';
import { realpathSafe } from './path-policy.roots.js';
import { checkoutDenial } from './worktree-drift.js';

// Don't normalize `link/..` before the filesystem has followed the link.
// On POSIX, `\` is an escape character, not a path separator — `cd .\.` is
// a literal three-char path, not `../..`. Never split on `\` here.
function physicalPath(base: string, value: string): string {
  const root = path.parse(value).root;
  let current = realpathSafe(path.isAbsolute(value) ? root : base);
  const relative = path.isAbsolute(value) ? value.slice(root.length) : value;
  for (const seg of relative.split(/\/+/)) {
    if (!seg || seg === '.') continue;
    // Use string concat, not path.join: path.join normalises `\` as a separator
    // on all platforms, so `path.join('/a/b', '.\\.')` → `/a` on POSIX where
    // `.\\.` is a literal filename that cannot be `..`.
    current = seg === '..' ? path.dirname(current) : realpathSafe(current + '/' + seg);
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

/** Only global options: e.g. `git commit -C HEAD` is NOT a directory switch. */
function gitDenial(checkout: string, cwd: string, argv: readonly string[]): string | undefined {
  let base = cwd;
  const selectors: { flag: string; value: string }[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('-') || token === '--') break;
    if (token === '-c' || token === '--config-env' || token === '--namespace') { i++; continue; }
    if (token.startsWith('-C')) {
      const value = token === '-C' ? argv[++i] : token.slice(2).replace(/^=/, '');
      if (!value) continue;
      base = physicalPath(base, value);
      const denial = checkoutDenial(checkout, base);
      if (denial) return denial;
      continue;
    }
    const option = /^(--git-dir|--work-tree)(?:=(.*))?$/.exec(token);
    if (!option) continue;
    const value = option[2] ?? argv[++i];
    if (value) selectors.push({ flag: option[1]!, value });
  }
  // Git interprets relative --git-dir/--work-tree against the final -C.
  for (const { flag, value } of selectors) {
    const target = physicalPath(base, value);
    const denial = checkoutDenial(checkout, target);
    if (denial && !(flag === '--git-dir' && ownGitDir(checkout, target))) return denial;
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
  /** True when the immediately preceding operator was `&&` or `||`. */
  conditional: boolean;
  /**
   * Cwds at the START of the current `&&`/`||` chain. At `;` we merge these
   * back so the guard sees both "chain ran" and "chain was short-circuited".
   */
  chainEntry: Cwds | undefined;
}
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
  `Refusing \`${what}\`: its destination cannot be resolved inside your isolated worktree. Use relative paths in the assigned checkout.`;
const isDir = (target: string): boolean => {
  try { return statSync(target).isDirectory(); } catch { return false; }
};

/**
 * Record `mkdir [-p] [-m mode] dir…` targets (and their missing parents) as
 * existing — but only when the command is in UNCONDITIONAL position. After
 * `&&`/`||` the mkdir may not run, so we must not assume the directory exists.
 */
function recordMkdir(state: ShellState, cwds: Cwds, argv: readonly string[]): void {
  if (state.conditional) return; // mkdir after && / || may not execute
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-m' || arg === '--mode') { i++; continue; }
    if (arg.startsWith('-') || arg.includes('$') || arg.includes('`')) continue;
    for (const cwd of cwds) {
      for (let dir = physicalPath(cwd, arg); !isDir(dir) && !state.created.has(dir); dir = path.dirname(dir)) {
        state.created.add(dir);
      }
    }
  }
}

/** The directories a `cd`/`pushd` may leave the shell in, or a denial string. */
function destination(state: ShellState, cmd: string, dir: string | undefined): Cwds | string | undefined {
  if (cmd === 'pushd' && dir === undefined) return state.dirs.at(-1); // swap with the stack top
  if (cmd === 'cd' && dir === '-') return state.oldpwd ?? unresolved('cd -');
  const exists = (target: string): boolean => state.created.has(target) || isDir(target);
  if (dir === undefined || dir === '~' || dir.startsWith('~/')) {
    const home = physicalPath(homedir(), dir && dir.length > 1 ? dir.slice(2) : '.');
    return exists(home) ? [home] : [...state.cwds, home];
  }
  if (dir.startsWith('~') || dir.includes('$') || dir.includes('`') || dir.includes('\\')
    || (cmd === 'pushd' && /^[+-]\d+$/.test(dir))) {
    return unresolved(`${cmd} ${dir}`);
  }
  const targets = state.cwds.map(cwd => physicalPath(cwd, dir));
  // `cd missing` fails and stays put; a target created by an unparsed command may succeed.
  // When conditional (after `&&`/`||`), proceed normally: if the cd target exists we update
  // cwds to it, otherwise keep old+new. endChain() merges chainEntry back at `;` so the
  // guard still sees the "chain short-circuited" state at the next unconditional command.
  return targets.every(exists) ? targets : [...state.cwds, ...targets];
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
  if (segment.splitString) return unresolved('env -S');
  // `env -C dir cmd` / `sudo -D dir cmd` run cmd elsewhere without moving the shell.
  let cwds = state.cwds;
  for (const dir of segment.chdirs ?? []) {
    if (dir.startsWith('~') || dir.includes('$') || dir.includes('`')) return unresolved(`-C ${dir}`);
    cwds = cwds.map(cwd => physicalPath(cwd, dir));
    const denial = firstDenial(checkout, cwds);
    if (denial) return denial;
  }
  const cmd = baseName(segment.command);
  if (cmd === 'git' || cmd === 'git.exe') {
    for (const cwd of cwds) {
      const denial = gitDenial(checkout, cwd, segment.argv);
      if (denial) return denial;
    }
  } else if (cmd === 'popd') {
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

function checkScript(command: string, checkout: string, cwd: string): string | undefined {
  let state: ShellState = { cwds: [cwd], oldpwd: undefined, dirs: [], vars: new Map(), created: new Set(), cdVarsTouched: false, conditional: false, chainEntry: undefined };
  const parents: ShellState[] = [];
  const endChain = (): void => {
    // `;` or end-of-script: merge chainEntry so the guard sees both the
    // "chain ran completely" state AND the "chain was short-circuited" state.
    if (state.chainEntry !== undefined) {
      state.cwds = [...new Set([...state.cwds, ...state.chainEntry])];
      state.chainEntry = undefined;
    }
    state.conditional = false;
  };
  for (const words of tokenizeSegments(command, { literalPaths: true, subshells: true })) {
    if (words === '&&') {
      // Record the cwds at chain entry (first `&&` wins).
      if (state.chainEntry === undefined) state.chainEntry = state.cwds;
      state.conditional = true;
      continue;
    }
    if (words === ';') { endChain(); continue; }
    if (words === '(') {
      parents.push(state);
      state = { ...state, dirs: [...state.dirs], vars: new Map(state.vars) };
      continue;
    }
    if (words === ')') {
      state = parents.pop() ?? state;
      continue;
    }
    if (!Array.isArray(words)) continue; // exhaustive: '(', ')', '&&', ';' handled above
    const denial = checkSegment(checkout, state, words);
    // Reset only the per-segment conditional flag; chainEntry persists until ';'.
    state.conditional = false;
    if (denial) return denial;
  }
  // End-of-script acts like `;`: check the final state with chainEntry merged.
  endChain();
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
