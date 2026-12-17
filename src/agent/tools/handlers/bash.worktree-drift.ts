/** Best-effort guard for explicit checkout switches, not a general shell write policy. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolHandlerContext } from '../types.js';
import { baseName, resolveSegment, tokenizeSegments } from '../readonly-bash.tokenizer.js';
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

function checkScript(command: string, checkout: string, cwd: string): string | undefined {
  let base = cwd;
  let dirs: string[] = [];
  let vars = new Map<string, string>();
  const parents: { base: string; dirs: string[]; vars: Map<string, string> }[] = [];
  for (const words of tokenizeSegments(command, { literalPaths: true, subshells: true })) {
    if (words === '(') {
      parents.push({ base, dirs, vars });
      dirs = [...dirs];
      vars = new Map(vars);
      continue;
    }
    if (words === ')') {
      const parent = parents.pop();
      if (parent) ({ base, dirs, vars } = parent);
      continue;
    }
    const prefix = /^(?:if|then|else|elif|while|until|do|!|\{)$/.test(words[0]!);
    const segment = resolveSegment(prefix ? words.slice(1) : words, vars);
    if (!segment) continue;
    const cmd = baseName(segment.command);
    if (cmd === 'git' || cmd === 'git.exe') {
      const denial = gitDenial(checkout, base, segment.argv);
      if (denial) return denial;
    } else if (cmd === 'popd') {
      // +0 selects the current directory, just like bare popd.
      if (!segment.argv.some(arg => arg !== '+0' && /^(?:-n|[+-]\d+)$/.test(arg))) base = dirs.pop() ?? base;
    } else if (cmd === 'cd' || cmd === 'pushd') {
      const dir = segment.argv.find(arg => !/^(?:--|-[LPe@n]+)$/.test(arg));
      if (!dir || dir === '-') continue;
      if (cmd === 'pushd') dirs.push(base);
      base = physicalPath(base, dir);
      const denial = checkoutDenial(checkout, base);
      if (denial) return denial;
    }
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
