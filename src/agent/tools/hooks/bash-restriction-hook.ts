/**
 * PreToolUse hook that restricts bash invocations by the paths they name. It
 * behaves differently on interactive and headless sessions.
 *
 * # Invariant — threat model (load-bearing)
 *
 * This hook prevents ACCIDENTAL access to sensitive paths by a non-adversarial
 * model. It is NOT a security boundary against an actively adversarial model
 * (SPINE REJ-009).
 *
 * Bash is Turing-complete and any string-based filter has known bypasses:
 *   - Variable assembly:        `H=$HOME; cat $H/.ssh/id_rsa`
 *   - Brace expansion:          `cat /etc/{passwd,shadow}`
 *   - Process substitution:     `cat <(echo /etc/passwd)`
 *   - File descriptor tricks:   `exec 3</etc/passwd; cat <&3`
 *   - String-split obfuscation: `python -c "open('~/.s'+'sh/id_rsa')"`
 *
 * These are accepted as residual risk for the accidental-prevention threat
 * model. For adversarial containment, run agent-afk inside an OS-level sandbox:
 *   - macOS:  `sandbox-exec` (note: deprecated in newer Xcode releases)
 *   - Linux:  Landlock or seccomp via systemd, bubblewrap, firejail
 *   - Docker: drop --cap-add and mount only the workspace
 *
 * # Contract — what this hook does
 *
 * Headless is `context.nonInteractive === true` (`isHeadlessSession(config)`,
 * threaded by the dispatcher: `afk chat`, every daemon task including pull,
 * and every fork unless it opts back in) OR no grant manager on the context.
 * Grant-manager ABSENCE alone is NOT a usable headless signal in production:
 * both providers inject themselves as the session grant manager on every
 * surface, so keying on absence left the #2302 floor dead. Everything else
 * (REPL, Telegram, web, SDK default) is interactive.
 *
 * INTERACTIVE (`interactiveWriteGuard`, bash-restriction-hook.interactive.ts):
 * bash may read anything, and interpreter one-liners are not inspected. The one
 * remaining block is a WRITE guard on two root families: AFK's own config dir
 * (API keys, MCP registry, schedules) and the OS service dirs (launchd /
 * systemd; a plist or unit there is code execution on a later trigger). A
 * provably read-only command (`bash-restriction-hook.readonly-gate.ts`) may
 * name them; any other command that names them is blocked. An interpreter that
 * assembles such a path at runtime slips through, which the threat model above
 * accepts.
 *
 * HEADLESS (no human present to notice a prompt-injected command, #2302):
 *   1. INTERPRETER-EVAL GUARD: an interpreter one-liner (`python -c`, `node
 *      -e`, `sh -c`, ...) whose payload references a sensitive path (a floor
 *      root, or a fragment like `.ssh` / `id_rsa` / `/etc/shadow` that an
 *      interpreter can assemble at runtime, see `SENSITIVE_PATH_SIGNAL`) is
 *      blocked. Pure computation (`python -c 'print(2**64)'`) passes. Lifted by
 *      AFK_DISABLE_BASH_INTERPRETER_GUARD=1.
 *   2. RESTRICTED-ROOT SUBSTRING GUARD: any command naming a root of the
 *      unfiltered floor ({@link headlessRestrictedSubstrings}) is blocked,
 *      reads included, with no carve-outs.
 *
 * # History
 *
 * Check 1 once hard-blocked EVERY interpreter one-liner; that friction drove
 * operators to disable it wholesale, so it was scoped to credential-adjacent
 * payloads. Interactive sessions used to get both checks over a grant-filtered
 * root set (reopened per session by a slash command), plus read-only carve-outs
 * for a few exact files. That made agent-afk stricter than peer agent CLIs for
 * a human who is watching, so 2026-12 dropped the credential-path blocks and the
 * interpreter guard on interactive sessions, kept only the write guard above,
 * and left headless behaviour unchanged.
 *
 * @module agent/tools/hooks/bash-restriction-hook
 */

import { homedir } from 'os';
import path from 'path';

import type { HookContext, HookDecision } from '../../hooks.js';
import {
  BUILTIN_READ_DENYLIST,
  getReadDenylist,
  parseReadDenylistEntries,
} from '../handlers/read-denylist.js';
import { env } from '../../../config/env.js';
import { textMentionsPath } from '../fs-case.js';
import { tokenizeSegments } from '../readonly-bash.tokenizer.js';
import { configuredAfkHome, relocatedAfkSensitiveRoots } from './afk-home-refs.js';
import { restrictedRootSpellings } from './bash-restriction-hook.win32-spellings.js';
import { interactiveWriteGuard, serviceDirRoots } from './bash-restriction-hook.interactive.js';
import { sanctionedAlternativeHint } from './bash-restriction-hook.hints.js';
import { decidePathAccess } from '../handlers/path-policy.js';

/**
 * Interpreter denylist regex. Matches `<interpreter> -<flag>` where flag is
 * the eval-from-string variant (`-c`/`-C`/`-e`/`-E`) common across shells
 * and scripting languages. Anchored with `\b` so a path containing the
 * literal `python3` (e.g. `/usr/local/bin/python3-config`) does not match.
 *
 * This regex only identifies that a command IS an interpreter one-liner; it is
 * necessary but NOT sufficient to block. Check 1 blocks only when this matches
 * AND `referencesSensitivePath()` is also true (see the factory below and the
 * module header) — so `python -c 'print(2**64)'` passes while
 * `python -c "open(expanduser('~/.ssh/id_rsa'))"` is caught.
 */
const INTERPRETER_DENYLIST =
  /\b(python|python3|node|ruby|perl|osascript|sh|bash|zsh|fish|lua)\s+-[cCeE](\s|$)/;

/**
 * Credential-path fragments that survive runtime home-dir assembly. Kept in
 * sync with {@link builtinBashSensitiveRoots}, but expressed
 * as trailing fragments (plus private-key filenames and the browser-profile root) so they
 * match even when an interpreter assembles the home prefix at runtime
 * (`os.environ['HOME']+'/.ssh'`, `expanduser('~/.ssh')`) — the exact case
 * check 2's literal `~`/`$HOME` normalization cannot see. Word-boundary
 * anchored to curb false positives (`.awstats`, `foo.sshconfig` do not match).
 *
 * `/etc/passwd` is deliberately ABSENT — it is world-readable and carries no
 * secret; the secret companion `/etc/shadow` IS covered. This is the calibration
 * that lets benign one-liners through while still catching credential access.
 *
 * The `.afk/config` fragment covers AFK's own credential tree (`afk.env` API
 * keys, an `afk.config.json` that may carry a literal `apiKey`) and is anchored
 * to `config` so the sibling `~/.afk/state` — which sub-agents legitimately read
 * (skill-preflight inputs, todos, transcripts) — stays untouched. Only the
 * headless interpreter guard (check 1) consults this signal.
 */
export const SENSITIVE_PATH_SIGNAL =
  /\.ssh\b|\bid_rsa\b|\bid_ed25519\b|\.gnupg\b|\.aws\b|\.config[/\\]gh\b|\.config[/\\]gcloud\b|\.netrc\b|\.password-store\b|\.afk[/\\]config\b|\.npmrc\b|\.docker[/\\]config\.json\b|\.git-credentials\b|\.kube[/\\]config\b|Library[/\\]Application Support\b|[/\\]etc[/\\]shadow\b|[/\\]etc[/\\]sudoers\b|master\.passwd\b|Library[/\\]LaunchAgents\b|Library[/\\]LaunchDaemons\b|\.config[/\\]systemd\b|AppData[/\\]Roaming[/\\]Mozilla\b|AppData[/\\]Roaming[/\\]gcloud\b|AppData[/\\]Roaming[/\\]Docker\b|AppData[/\\]Local[/\\]Google[/\\]Chrome\b|AppData[/\\]Local[/\\]Chromium\b|AppData[/\\]Local[/\\]BraveSoftware\b|AppData[/\\]Local[/\\]Microsoft[/\\]Edge\b/i;

export interface BashRestrictionHookOptions {
  /**
   * When true, skip the headless interpreter-eval guard (check 1). The
   * restricted-root substring check (check 2) is unaffected, and interactive
   * sessions never run check 1. Wired from
   * `AFK_DISABLE_BASH_INTERPRETER_GUARD=1` so an operator whose headless
   * automation legitimately runs `python -c` / `sh -c` one-liners against such
   * paths can lift just this guard without disabling all of path-approval
   * (`AFK_DISABLE_PATH_APPROVAL=1`). Default false.
   */
  disableInterpreterGuard?: boolean;
}

/**
 * Factory. Returns a synchronous `HookHandler`: the scan is regex and
 * substring based, and the only I/O is the bounded `realpathSync` behind
 * `safeRealpath` / `textMentionsPath`, so it needs no longRunning flag.
 */
export function createBashRestrictionHook(opts: BashRestrictionHookOptions) {
  return (context: HookContext): HookDecision => {
    if (context.event !== 'PreToolUse') return {};
    if (context.toolName !== 'bash') return {};

    const input = context.input as Record<string, unknown> | undefined;
    const command = typeof input?.['command'] === 'string' ? input['command'] : '';
    if (!command) return {};

    // Invariant: headless is the explicit per-session `nonInteractive` signal,
    // falling back to grant-manager absence only for contexts with no grant
    // manager at all (tests, non-dispatcher callers). Grant-manager presence
    // must NOT be read as "interactive": every production provider wires
    // itself, so that made the headless floor unreachable (PR #2312 review).
    // Forks default `isNonInteractive` to true (fork-child-config.ts), so a
    // forked child always gets the headless floor below.
    const headless = context.nonInteractive === true || context.grantManager === undefined;

    // `normalized` resolves the obvious `~` / `$HOME` / `$AFK_HOME` idioms (NOT
    // a parser; see module header) and drops literal heredoc data. Every check
    // below scans this same string.
    const home = homedir();
    const normalized = normalizeHomeRefs(stripQuotedBodyFileData(command), home, configuredAfkHome());
    if (!headless) {
      return interactiveWriteGuard(command, (root) => mentionsRestrictedRoot(normalized, root, home));
    }

    // Headless (#2302): the full builtin floor plus operator extras, with no
    // grant filtering and no carve-outs. A bash reference cannot be told apart
    // as read or write, and writing `~/.afk/config/mcp.json` plants an MCP
    // server the bypassPermissions daemon runs, so deny by default.
    const restrictedSubstrings = headlessRestrictedSubstrings();

    // 1. Interpreter-eval guard, SCOPED to credential-adjacent one-liners:
    // `referencesSensitivePath` lets pure-computation one-liners pass (the
    // calibration in the module-header History).
    if (
      !opts.disableInterpreterGuard &&
      INTERPRETER_DENYLIST.test(command) &&
      referencesSensitivePath(normalized, restrictedSubstrings, home)
    ) {
      return {
        decision: 'block',
        ruleId: 'bash-restriction.sensitive-interpreter',
        reason:
          'Interpreter one-liner (python -c, node -e, sh -c, ...) referencing a sensitive path ' +
          '(SSH keys, cloud credentials, GPG, /etc/shadow, ...) is blocked on a headless surface ' +
          '(daemon / afk chat / subagent / thread) — an interpreter can assemble a path the ' +
          'shell-substring check cannot see. Use the typed file tools (read_file, write_file, ' +
          'edit_file) for paths they allow, or run the script from an interactive session. To ' +
          'lift this block for headless automation that legitimately needs such paths, set ' +
          'AFK_DISABLE_BASH_INTERPRETER_GUARD=1, or disable all of path-approval with ' +
          'AFK_DISABLE_PATH_APPROVAL=1.',
      };
    }

    // 2. Restricted-root substring check. Intentionally crude: a literal match
    // against every root in the floor, reads included. False positives (echo
    // "see ~/.ssh/config") block the call, which is acceptable for the
    // accidental / prompt-injection threat model.
    for (const sub of restrictedSubstrings) {
      if (mentionsRestrictedRoot(normalized, sub, home)) return restrictedPathBlock(sub);
    }
    return {};
  };
}

/**
 * Build the headless check-2 block decision for a matched restricted root.
 *
 * Contract: every lexical match blocks. `decidePathAccess` is consulted ONLY
 * to annotate the message with the shared credential-floor match (#3847).
 * Its allow/deny result does not control the bash block decision.
 *
 * `sub` is the matched absolute root candidate (as-spelled or realpath-resolved),
 * not a parsed command operand. No scope is passed — floor-only annotation.
 * `decidePathAccess` returns `deny/credential` for paths in BUILTIN_READ_DENYLIST
 * (the shared floor) and `allow` for bash-only extras outside it (e.g.
 * `~/Library/Application Support`, `LaunchAgents`, `~/.config/gh` dir-wide).
 * Both classes block; the distinction is surfaced only as a parenthetical.
 * Pinned by `bash-restriction-hook.check2-policy.test.ts`.
 */
function restrictedPathBlock(sub: string): HookDecision {
  const credFloor = decidePathAccess(sub, 'read');
  // Preserve the lexical root; canonical / broader operator matches are context,
  // not a replacement for what the bash scanner matched.
  const floorHint = credFloor.kind === 'deny' && 'matched' in credFloor
    ? ` (credential floor: ${credFloor.matched})` : '';
  return {
    decision: 'block',
    ruleId: 'bash-restriction.restricted-path',
    reason:
      `Bash command references a restricted path (${sub})${floorHint} on a headless surface ` +
      '(daemon / afk chat / subagent / thread). ' +
      sanctionedAlternativeHint(sub) +
      'Direct shell access to credential and config ' +
      'paths is blocked to prevent prompt-injection bypass of the typed-tool ' +
      'write-denylist. ' +
      'Use the typed file tools (read_file, write_file, edit_file) for paths they allow, ' +
      'or run the command from an interactive session.',
  };
}

/**
 * Ignore literal stdin data only for simple, known data consumers. Reuse the
 * readonly-bash tokenizer for argv, but NOT its stripDataStrings: quoted argv
 * can be real paths or interpreter programs. Unknown shell syntax fails closed.
 * Invariant: a quoted delimiter disables shell expansion, not execution by the
 * consumer (`sh <<'EOF'` still executes its body). Never strip interpreter stdin,
 * pipelines, wrappers, quoted shell programs, multiple pending heredocs, or a
 * body that a redirect writes to a file (see isStdoutOnlyCat).
 */
function stripQuotedBodyFileData(command: string): string {
  const newline = command.indexOf('\n');
  if (newline < 0) return command;
  const header = command.slice(0, newline);
  // Structural guard: require that the char immediately before `<<` is NOT
  // another `<` (which would make this a here-string `<<<`, not a heredoc).
  // The regex `(?<!<)` is a negative lookbehind that makes the guard exact
  // rather than relying on `isSimpleHeaderText` to reject the result later.
  const heredoc = /(?<!<)<<[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|\\([A-Za-z_]\w*))/g;
  const matches = [...header.matchAll(heredoc)];
  if (matches.length !== 1) return command;
  const match = matches[0]!;
  const delimiter = match[1] ?? match[2] ?? match[3]!;
  const prefix = header.slice(0, match.index);
  const suffix = header.slice(match.index + match[0].length);
  // This deliberately narrow grammar is NOT a shell parser. In particular, no
  // escapes, substitutions, comments, chaining, or other stdin redirects.
  // Balanced quotes on EACH side prove the `<<` match is not inside a string.
  if (!isSimpleHeaderText(prefix) || !isSimpleHeaderText(suffix)) return command;
  // Dependency: this guard relies on `isStdoutOnlyCat` (below) rejecting any
  // `cat` invocation that redirects output to a file, so a `> f` suffix here
  // is safe only because `isStdoutOnlyCat` will return false for it.
  if (suffix !== '' && !/^[ \t>]/.test(suffix)) return command;
  const segments = tokenizeSegments(prefix + ' ' + suffix);
  if (segments.length !== 1) return command;
  const tokens = segments[0]!;
  const [consumer, noun, verb] = tokens;
  const bodyFile = tokens.indexOf('--body-file');
  const isBodyFile = consumer === 'gh' && (noun === 'issue' || noun === 'pr') &&
    ['create', 'comment', 'edit'].includes(verb ?? '') && bodyFile >= 3 && tokens[bodyFile + 1] === '-';
  if (!isBodyFile && !isStdoutOnlyCat(tokens) && !isGitCommitStdin(tokens)) return command;
  const bodyStart = newline + 1;
  let end = bodyStart;
  while (end < command.length) {
    const next = command.indexOf('\n', end);
    const lineEnd = next < 0 ? command.length : next;
    if (command.slice(end, lineEnd) === delimiter) {
      // Keep the complete header (including redirect targets) and every command
      // after the terminator: only the literal body is excluded from both scans.
      return command.slice(0, bodyStart) + command.slice(end);
    }
    end = lineEnd + 1;
  }
  return command; // Unterminated/ambiguous heredocs retain the original scan.
}

/**
 * Invariant: `cat` stdin is exempt only when it is printed to stdout. Any other
 * argv (`> f`, `>> f`, `1>f`, a file operand) may persist the body to disk, and a
 * persisted body is a script the same or a LATER tool call can execute
 * (`cat > /tmp/run.sh <<'EOF'` … `bash /tmp/run.sh`), so it stays scanned.
 */
function isStdoutOnlyCat(tokens: readonly string[]): boolean {
  // Flags tightened to the known POSIX + BSD/GNU `cat` flag set so that an
  // invented flag like `-x` (which could mean something on a future cat) is
  // not silently admitted.  Known flags: -A (show-all), -b (number nonblank),
  // -e (show ends+nonprint), -n (number), -s (squeeze), -t (show tabs+nonprint),
  // -u (unbuffered), -v (show-nonprinting).  Long opts (`--number`, etc.) are
  // not needed here because the tokenizer leaves them as separate tokens.
  return tokens[0] === 'cat' && tokens.slice(1).every((t) => /^-[Abenstuve]*$/.test(t));
}

/**
 * True only for `git [[-c key=val]…] commit -F -` — reads stdin as a commit
 * message string, never executes it. Covers the AFK-canonical commit form
 * `git -c user.name=X -c user.email=Y commit -F -` where the message body
 * is passed via a quoted heredoc.
 *
 * Contract: `tokens` is the result of `tokenizeSegments` on the header (prefix
 * + suffix). The caller already guarantees at most one heredoc and a simple
 * header, so `tokens[0]` is the first word after any `git -c` flags.
 *
 * Allowed: only `-c key=val` flags before `commit`, `-F -` after it, and no
 * other arguments — an unknown flag or a file operand other than `-` is
 * rejected (fails closed). `--` is intentionally not permitted here because
 * the tokenizer would split the command at it anyway.
 *
 * Deliberately unsupported: `-C <dir>` and `--git-dir=<path>` global flags are
 * not matched and fall through to the full restricted-path scan (fail-closed).
 * Supporting them would require resolving the directory argument against the
 * grant roots, which is out of scope for this narrow exemption.
 */
function isGitCommitStdin(tokens: readonly string[]): boolean {
  if (tokens[0] !== 'git') return false;
  let i = 1;
  // Skip zero or more `-c key=val` flags.
  while (i < tokens.length && tokens[i] === '-c') {
    i++; // advance past '-c'
    if (i >= tokens.length || !/^\w[\w.]*=/.test(tokens[i]!)) return false;
    i++; // advance past 'key=val'
  }
  // Next must be 'commit'.
  if (tokens[i] !== 'commit') return false;
  i++;
  // Remaining tokens must be exactly '-F' '-'.
  if (tokens[i] !== '-F') return false;
  i++;
  if (tokens[i] !== '-') return false;
  i++;
  return i === tokens.length;
}

/**
 * Contract: true only for heredoc-header text made of plain words, `$NAME`
 * parameter references, and balanced quoted strings, so real headers
 * such as `gh issue create -R $R --title "x: y" --body-file - <<'EOF'` qualify.
 * Rejects backslashes, backticks, `$(`, `<(`, and unterminated quotes (which
 * would mean the `<<` match sat inside a string). The header itself is always
 * still scanned; this only decides whether the body may be treated as data.
 */
function isSimpleHeaderText(text: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === "'") { if (ch === "'") quote = undefined; continue; }
    if (ch === '\\' || ch === '`' || ch === '\n') return false;
    if (ch === '$') {
      if (!/[A-Za-z_]/.test(text[i + 1] ?? '')) return false;
      continue;
    }
    if (quote === '"') { if (ch === '"') quote = undefined; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (!/[\w \t./~:=,@%+>\-]/.test(ch)) return false;
  }
  return quote === undefined;
}

/**
 * Normalize the obvious `~` and `$HOME` shell idioms to the real home dir so
 * the substring checks catch the non-adversarial accident case. NOT a parser —
 * variable-assembled paths (`H=$HOME; …$H/…`) are intentionally out of scope
 * (see module-header threat model). Shared by both checks.
 *
 * Invariant: every path-like span is lexically normalized LAST, after all
 * substitutions, because the substitutions themselves create the mismatches —
 * a trailing-separator `AFK_HOME` turns `$AFK_HOME/config` into
 * `/relocated//config`. The restricted needles are built with `path.join` /
 * `resolve`, which emit only the normal form, and the final match is a literal
 * `includes()`. Any spelling that is POSIX-equivalent but lexically different
 * therefore fails OPEN unless it is folded to the same normal form here.
 *
 * `path.posix.normalize` (not a bare `//` collapse) is what makes this a CLASS
 * fix: `//`, `/./`, and `/../` all reduce. The distinguishing factor is not
 * which character is used but WHERE it lands — a separator that splits the span
 * the needle covers breaks the match, while the same characters after the
 * needle are harmless. `~/.afk/./config/afk.env` and `~/.afk//config/afk.env`
 * both defeated the default-home floor for exactly this reason; neither is
 * `AFK_HOME`-specific.
 *
 * Braced `${VAR}` is substituted alongside bare `$VAR` because it is the
 * ordinary spelling a non-adversarial model emits, not an evasion — it sits
 * inside this hook's accidental-access threat model, unlike the runtime
 * variable assembly (`H=$HOME; …$H/…`) the module header rules out.
 *
 * Safe for non-path text: the result is used ONLY for substring matching and is
 * never executed, so mangling `https://x` to `https:/x` in this scanned copy
 * cannot affect what runs, and no sensitive root resembles a mangled scheme.
 */
function normalizeHomeRefs(command: string, home: string, afkHome: string | undefined): string {
  const normalized =
    afkHome === undefined ? command : command.replace(/\$\{AFK_HOME\}|\$AFK_HOME\b/g, afkHome);
  // On Windows, homedir() returns backslash paths (C:\Users\foo). After
  // substituting $HOME / ~ with the home value, the command may contain
  // mixed separators — e.g. `C:\Users\foo/.afk/config/afk.env`. Normalise
  // backslashes to forward slashes BEFORE the path-span normaliser runs so
  // that PATH_LIKE_SPAN can see the resulting absolute path, and the denylist
  // substring comparisons (which use forward-slash needles) can find a match.
  // This is safe: the string is never executed — it is only scanned for
  // substring matches, so rewriting separators cannot affect what runs.
  return normalized
    .replace(/\$\{HOME\}|\$HOME\b/g, home)
    // `<>;|&(` are word starts too: bash tilde-expands a redirection target
    // (`echo x >~/.ssh/config`) and the first word after an operator.
    .replace(/(^|[\s/=:<>;|&(])~(?=$|[/\s])/g, `$1${home}`)
    .replace(/\\/g, '/')
    .replace(PATH_LIKE_SPAN, (span) => path.posix.normalize(span));
}

/**
 * An absolute-path-like run inside a command string: a `/` followed by
 * everything up to the next shell metacharacter, quote, or whitespace.
 *
 * Contract: deliberately greedy on ordinary path characters and deliberately
 * stops at `'"`;|&()<>` and whitespace so one span cannot swallow a following
 * argument and drag unrelated text through `normalize`.
 */
const PATH_LIKE_SPAN = /\/[^\s'"`;|&()<>]*/g;

/**
 * True when a headless command references a sensitive location: either a
 * floor root (literal / `~` / `$HOME` forms, same as check 2) or the lexical
 * credential-fragment signal, which catches interpreter-assembled paths the
 * literal scan misses. Scopes the interpreter-eval guard (check 1) so it fires
 * only on credential-adjacent one-liners, not on every `-c`/`-e` invocation.
 *
 * A relocated `AFK_HOME` config tree (`/opt/my-afk/config`) does not match the
 * signal's `.afk/config` fragment; it is covered because the headless floor
 * includes `relocatedAfkSensitiveRoots()` (#778).
 */
function referencesSensitivePath(
  scanned: string,
  restrictedSubstrings: string[],
  home: string,
): boolean {
  if (restrictedSubstrings.some((sub) => mentionsRestrictedRoot(scanned, sub, home))) return true;
  return SENSITIVE_PATH_SIGNAL.test(scanned);
}

/**
 * Whether the normalized command mentions `root` in any of its lexical
 * spellings.
 *
 * Invariant: `scanned` is forward-slash only (see {@link normalizeHomeRefs}),
 * so a win32 root has to be compared in forward-slash form too, plus its
 * Git Bash `/c/...` twin and both home-prefix spellings. Comparing the raw
 * backslash root is what made the whole bash credential floor fail OPEN on
 * Windows (#703). On POSIX `restrictedRootSpellings` returns `[root]`, so this
 * is exactly the previous `textMentionsPath(scanned, root)`.
 */
function mentionsRestrictedRoot(scanned: string, root: string, home: string): boolean {
  const folded = scanned.toLowerCase();
  // Invariant: the folded prefilter cannot change the verdict — textMentionsPath
  // is true only when the folded strings overlap — it only skips the statSync
  // case probe for spellings that cannot match (same ordering as #2543).
  return restrictedRootSpellings(root, home).some(
    (spelling) => folded.includes(spelling.toLowerCase()) && textMentionsPath(scanned, spelling),
  );
}

/**
 * The static builtin root set of the headless floor (before operator extras).
 *
 * Invariant: the credential half of this list is the TYPED-TOOL read denylist
 * (`BUILTIN_READ_DENYLIST`) by reference, never a hand-copied parallel list.
 * The two lists drifted apart once already — `~/.afk/config` (holding `afk.env`
 * API keys), `~/.config/gcloud`, `~/.npmrc`, `~/.docker/config.json`,
 * `~/.git-credentials`, `~/.kube/config` and `/private/etc/master.passwd` were
 * blocked for `read_file`/`grep`/`glob` while `cat` reached them freely — so
 * importing the list is what keeps a future denylist entry from covering only
 * one surface.
 *
 * The extras below are bash-only and deliberately WIDER than the shared floor,
 * which also binds the typed tools and so cannot afford to be blunt:
 *   - `~/Library/Application Support` — whole dir. The shared floor covers only
 *     the per-browser secret trees inside it (`Google/Chrome`, `Firefox`, …),
 *     because flooring the whole vendor directory would blind `read_file` to
 *     every macOS app config living beside them.
 *   - `~/.password-store` — also in the shared floor now; kept here so the
 *     bash root survives independently of that list's scope.
 *   - `~/.config/gh` — whole dir, wider than the denylist's `hosts.yml` file
 *     floor, since a shell can `cat` every sibling token file the CLI writes.
 *   - the launchd / systemd service dirs ({@link serviceDirRoots}), shared with
 *     the interactive write guard.
 *
 * Every entry is then passed through {@link withEtcAliases} so an `/etc` root
 * and its `/private/etc` twin are always both present — the lexical scan cannot
 * realpath its way between them the way the typed tools do.
 */
export function builtinBashSensitiveRoots(): readonly string[] {
  const home = homedir();
  return withEtcAliases([
    path.join(home, 'Library', 'Application Support'),
    path.join(home, '.password-store'),
    path.join(home, '.config', 'gh'),
    ...serviceDirRoots(home),
    ...BUILTIN_READ_DENYLIST,
  ]);
}

/**
 * Operator `AFK_READ_DENYLIST` entries exactly as spelled, to sit alongside the
 * symlink-RESOLVED forms `getReadDenylist()` returns. A shell command normally
 * names the symlink (`~/.afk/config`), not its target, and this scanner is
 * lexical — so both spellings have to be candidates.
 *
 * Invariant: the parse itself is `read-denylist.ts`'s
 * {@link parseReadDenylistEntries}, NOT a local copy. This function used to
 * re-implement it and the two drifted immediately: neither expanded a leading
 * `~`, so the tilde-spelled form the docs recommend resolved to a literal
 * `./~/…` and protected nothing on either surface (PR #734 review, MAJOR 1).
 * Only the post-parse step differs — resolved there, as-spelled here.
 */
function readDenylistExtrasAsSpelled(): string[] {
  return parseReadDenylistEntries(env.AFK_READ_DENYLIST);
}

/**
 * Add the `/etc` ↔ `/private/etc` twin of every candidate that has one.
 *
 * Invariant: this scan is LEXICAL, so a root is only enforced in the spellings
 * present in the candidate list — while the typed tools realpath first and so
 * catch both for free. `/private/etc/master.passwd` was floored for `read_file`
 * yet `cat /etc/master.passwd` (the same file, macOS symlinks `/etc`) sailed
 * through, because the denylist happened to name only the `/private` form
 * (PR #734 review, MAJOR 2). Deriving the twin mechanically closes the class:
 * a future `/etc/...` or `/private/etc/...` entry cannot cover one spelling
 * only. This is also why the hand-written `/private/etc/sudoers` bash-only
 * extra is gone — it is now derived from the denylist's `/etc/sudoers`.
 */
function withEtcAliases(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    out.push(root);
    if (root.startsWith('/etc/')) out.push(`/private${root}`);
    else if (root.startsWith('/private/etc/')) out.push(root.slice('/private'.length));
  }
  return out;
}

/**
 * The restricted-path floor used on **headless surfaces** (#2302): any bash
 * PreToolUse context with `nonInteractive === true` (every daemon task,
 * `afk chat`, forks unless they opt back in) or with no grant manager at all.
 * Builtin roots, the symlink-resolved and as-spelled `AFK_READ_DENYLIST`
 * entries, and the relocated `AFK_HOME` config dir — never grant-filtered.
 *
 * Also the root set `ungatedSensitiveRoot` (subagent/root-validation.ts, #852)
 * refuses as a model-supplied fork cwd/readRoots/writeRoots, so the two cannot
 * drift: forks are headless and keep this floor.
 *
 * History (#2302): check 2 was once fail-open without a grant manager and
 * grant-filtered otherwise, and the filter seeded from `resolveBase`, so a
 * session anchored at `$HOME` dropped every home credential root and let a
 * prompt-injected daemon run `echo AFK_SYSTEM_PROMPT=... >> ~/.afk/config/afk.env`.
 *
 * Limitation: string heuristics are bypassed by variable assembly, brace
 * expansion, and interpreter-assembled paths (see module header threat model).
 */
export function headlessRestrictedSubstrings(): string[] {
  return [
    ...new Set([
      ...builtinBashSensitiveRoots(),
      ...getReadDenylist(),
      ...readDenylistExtrasAsSpelled(),
      ...relocatedAfkSensitiveRoots(),
    ]),
  ];
}
