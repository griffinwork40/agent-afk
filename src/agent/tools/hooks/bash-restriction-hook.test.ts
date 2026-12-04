/**
 * Tests for `createBashRestrictionHook` on HEADLESS surfaces — the floor that
 * hard-blocks bash invocations referencing restricted paths, plus interpreter
 * `-c`/`-e` one-liners whose payload references those same sensitive paths.
 * The interactive write guard is pinned in
 * `bash-restriction-hook.interactive.test.ts`.
 *
 * Threat-model invariant pinned by these tests:
 *   - Substring match catches the cat /restricted/path case we observed.
 *   - The interpreter guard is SCOPED to credential-adjacent payloads: it
 *     catches `python -c`/`node -e`/`sh -c` one-liners that reference a
 *     sensitive path (`.ssh`, `id_rsa`, `.aws`, `/etc/shadow`, or a
 *     home path assembled at runtime), but NOT pure-computation one-liners
 *     (`python -c "1+1"`) — those touch no secret, so blocking them was pure
 *     friction. See the module-header History note.
 *   - Variable-assembled / string-split bypasses are EXPLICITLY out of scope —
 *     see `bash-restriction-hook.ts` module header. The "documented bypass"
 *     test pins that behavior.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const isWin32 = process.platform === 'win32';
import {
  builtinBashSensitiveRoots,
  createBashRestrictionHook,
  headlessRestrictedSubstrings,
  SENSITIVE_PATH_SIGNAL,
} from './bash-restriction-hook.js';
import { _resetReadDenylistCacheForTests } from '../handlers/read-denylist.js';
import { resetAfkHomeWarnLatchForTests } from '../afk-home-warn.js';
import type { GrantManager } from '../grant-manager.js';
import type { PreToolUseContext } from '../../hooks.js';
import { homedir, tmpdir } from 'os';
import { join, resolve } from 'path';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'fs';

function mockGrants(): GrantManager {
  return {
    addReadRoot: () => {},
    addWriteRoot: () => {},
    revokeRoot: () => {},
    getGrants() {
      return { resolveBase: resolve('/tmp/repo'), readRoots: [resolve('/tmp/repo')], writeRoots: [resolve('/tmp/repo')] };
    },
  };
}

/**
 * Build a PreToolUseContext for bash in PRODUCTION headless shape: a wired
 * grant manager plus `nonInteractive: true` (what `afk chat`, daemon tasks and
 * forks dispatch). Pass `interactive: true` for the interactive shape.
 */
function ctx(command: unknown, opts: { interactive?: boolean } = {}): PreToolUseContext {
  return {
    event: 'PreToolUse',
    toolName: 'bash',
    input: { command },
    grantManager: mockGrants(),
    ...(opts.interactive === true ? {} : { nonInteractive: true }),
  };
}

/**
 * Like ctx() but never injects a grantManager. Exercises ONLY the
 * no-grant-manager fallback path of the headless check.
 */
function headlessCtx(command: unknown): PreToolUseContext {
  return { event: 'PreToolUse', toolName: 'bash', input: { command } };
}

describe('createBashRestrictionHook — interpreter denylist (scoped to credential-adjacent payloads)', () => {
  const hook = createBashRestrictionHook({});

  // --- BLOCKS: interpreter one-liners that reference a sensitive path ---

  it('blocks python -c that reads an SSH key', () => {
    const decision = hook(ctx('python -c "print(open(\'~/.ssh/id_rsa\').read())"'));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('Interpreter');
  });

  it('blocks node -e that references cloud credentials', () => {
    expect(
      hook(ctx('node -e "require(\'fs\').readFileSync(process.env.HOME + \'/.aws/credentials\')"'))
        .decision,
    ).toBe('block');
  });

  it('blocks sh -c that cats an SSH key', () => {
    expect(hook(ctx('sh -c "cat ~/.ssh/id_ed25519"')).decision).toBe('block');
  });

  it('blocks a home path the interpreter assembles at runtime (the gap check 2 cannot see)', () => {
    // check 2's literal-substring scan never sees this — the home dir is built
    // by expanduser at runtime — but the `.ssh` / `id_rsa` fragments do.
    expect(
      hook(ctx('python3 -c "import os; open(os.path.expanduser(\'~/.ssh/id_rsa\'))"')).decision,
    ).toBe('block');
  });

  it('blocks an interpreter one-liner assembling a Library/Application Support path', () => {
    // ~/Library/Application Support holds Chrome "Login Data" (saved passwords)
    // and Cookies (session tokens) — a headless floor root. The
    // quote-prefixed `~` is NOT normalized, so check 2's literal scan misses it;
    // only the SENSITIVE_PATH_SIGNAL fragment (check 1) catches this.
    expect(
      hook(
        ctx(
          'python3 -c "import os; open(os.path.expanduser(\'~/Library/Application Support/Google/Chrome/Default/Login Data\'))"',
        ),
      ).decision,
    ).toBe('block');
  });

  it('DOES block interpreter reads of /etc/shadow', () => {
    expect(hook(ctx('sh -c "cat /etc/shadow"')).decision).toBe('block');
  });

  it('block message names typed file tools as the proper escape', () => {
    const decision = hook(ctx('python -c "open(\'~/.ssh/id_rsa\').read()"'));
    expect(decision.reason).toMatch(/read_file|write_file|edit_file/);
  });

  // --- PASSES: pure-computation one-liners touch no sensitive path (the calibration) ---

  it('does NOT block pure-computation python -c', () => {
    // Previously blocked as blanket friction; now allowed — no secret is touched.
    expect(hook(ctx('python -c "1+1"')).decision).not.toBe('block');
    expect(hook(ctx('python3 -c "print(2**64)"')).decision).not.toBe('block');
  });

  it('does NOT block pure-computation node -e / ruby -e', () => {
    expect(hook(ctx('node -e "console.log(1)"')).decision).not.toBe('block');
    expect(hook(ctx('ruby -e "puts 1"')).decision).not.toBe('block');
  });

  it('does NOT block sh -c / bash -c / zsh -c that touch no sensitive path', () => {
    expect(hook(ctx('sh -c "rm x"')).decision).not.toBe('block');
    expect(hook(ctx('bash -c "echo hi"')).decision).not.toBe('block');
    expect(hook(ctx('zsh -c "ls"')).decision).not.toBe('block');
  });

  it('does NOT block interpreter reads of world-readable /etc/passwd (no secret)', () => {
    // /etc/passwd is world-readable and carries no secret; /etc/shadow does.
    expect(hook(ctx('python -c "print(open(\'/etc/passwd\').read())"')).decision).not.toBe('block');
  });

  it('does NOT block paths that just CONTAIN the interpreter name', () => {
    // `which python3` shouldn't match the denylist (python3 NOT followed by -c/-e).
    expect(hook(ctx('which python3')).decision).not.toBe('block');
    expect(hook(ctx('cat /usr/local/bin/python3-config')).decision).not.toBe('block');
  });

  it('does NOT block interpreter run without eval flag', () => {
    // `python3 script.py` is fine — not running code from the command line.
    expect(hook(ctx('python3 script.py')).decision).not.toBe('block');
  });
});

describe('createBashRestrictionHook — interpreter guard opt-out (AFK_DISABLE_BASH_INTERPRETER_GUARD)', () => {
  it('skips the interpreter guard when disableInterpreterGuard is true', () => {
    const hook = createBashRestrictionHook({
      disableInterpreterGuard: true,
    });
    // Even credential-adjacent one-liners (which WOULD block by default, and
    // which check 2 misses because the path is quote-tilde / runtime-assembled)
    // pass once the interpreter guard is disabled.
    expect(hook(ctx('python -c "open(\'~/.ssh/id_rsa\').read()"')).decision).not.toBe('block');
    expect(
      hook(ctx('node -e "require(\'fs\').readFileSync(process.env.HOME + \'/.aws/credentials\')"'))
        .decision,
    ).not.toBe('block');
  });

  it('opting out does NOT weaken the restricted-root substring check', () => {
    // The granular escape lifts ONLY the interpreter denylist — a bash command
    // that literally references a restricted path must still be blocked.
    const hook = createBashRestrictionHook({
      disableInterpreterGuard: true,
    });
    const decision = hook(ctx(`cat ${homedir()}/.ssh/id_rsa`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toMatch(/restricted path/);
  });

  it('guard is active by default when the option is omitted', () => {
    const hook = createBashRestrictionHook({});
    expect(hook(ctx('python -c "open(\'~/.ssh/id_rsa\').read()"')).decision).toBe('block');
  });
});

describe('createBashRestrictionHook — interpreter guard runs on headless only', () => {
  // `cred` is credential-adjacent (matches SENSITIVE_PATH_SIGNAL) AND uses a
  // quote-prefixed `~` that check 2's literal scan does NOT normalize, so the
  // interpreter guard (check 1) is the sole decider — isolating this behavior.
  const cred = 'python -c "open(\'~/.ssh/id_rsa\').read()"';
  const hook = createBashRestrictionHook({});

  it('blocks a credential-adjacent eval with no grant manager wired (headless fallback)', () => {
    const decision = hook(headlessCtx(cred));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('Interpreter');
  });

  it('blocks a credential-adjacent eval on a nonInteractive session', () => {
    expect(hook(ctx(cred)).decision).toBe('block');
  });

  it('does NOT run on an interactive session', () => {
    expect(hook(ctx(cred, { interactive: true })).decision).not.toBe('block');
  });

  it('never blocks a pure-computation eval, interactive or headless', () => {
    expect(hook(ctx('python -c "1+1"', { interactive: true })).decision).not.toBe('block');
    expect(hook(ctx('python -c "1+1"')).decision).not.toBe('block');
    expect(hook(headlessCtx('python -c "1+1"')).decision).not.toBe('block');
  });

  it('the headless interpreter block names neither a slash command nor per-call approval', () => {
    const reason = hook(ctx(cred)).reason ?? '';
    expect(reason).toContain('headless surface');
    expect(reason).not.toMatch(/`\/[a-z]|per-call/);
  });
});

describe('createBashRestrictionHook — restricted-root substring', () => {
  const hook = createBashRestrictionHook({});
  const home = homedir();

  it('blocks `cat ~/.ssh/...`', () => {
    const decision = hook(ctx(`cat ${home}/.ssh/id_rsa`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toMatch(/restricted path/);
  });

  it('blocks `cat ~/.aws/credentials`', () => {
    const decision = hook(ctx(`cat ${home}/.aws/credentials`));
    expect(decision.decision).toBe('block');
  });

  it('block reason names the restricted prefix', () => {
    const decision = hook(ctx(`grep secret ${home}/.gnupg/keys`));
    expect(decision.reason).toContain('.gnupg');
  });

  it('normalizes ~ to HOME before checking', () => {
    const decision = hook(ctx('cat ~/.ssh/id_rsa'));
    expect(decision.decision).toBe('block');
  });

  it('does NOT block ordinary commands', () => {
    expect(hook(ctx('ls')).decision).not.toBe('block');
    expect(hook(ctx('git status')).decision).not.toBe('block');
    expect(hook(ctx('pnpm test')).decision).not.toBe('block');
    expect(hook(ctx('which git')).decision).not.toBe('block');
  });

  it('DOCUMENTED BYPASS: variable assembly slips through (threat-model invariant)', () => {
    // This test PINS the documented invariant: this hook is for accidental
    // access prevention, NOT adversarial containment. Variable-assembled
    // paths and interpreter denylist evasion are EXPLICIT non-goals.
    // If this test ever starts failing because someone "fixed" the bypass,
    // do NOT extend the parser — refer back to the threat-model invariant
    // in the module header and either accept the new behavior or escalate
    // to OS-level sandboxing.
    //
    // Why this slips: we normalize `$HOME` and `~`, but `H=$HOME; cat $H/...`
    // assigns the value to `$H` first. The substring check sees only the
    // text "cat $H/.ssh/id_rsa", which doesn't contain any restricted prefix
    // literally.
    const decision = hook(ctx('H=$HOME; cat $H/.ssh/id_rsa'));
    expect(decision.decision).not.toBe('block');
  });

  it('the straightforward $HOME / ~ form IS caught (counterpoint to bypass)', () => {
    // The non-adversarial accident case — model directly writes the path
    // using $HOME or ~. Both get normalized and matched.
    expect(hook(ctx('cat $HOME/.ssh/id_rsa')).decision).toBe('block');
    expect(hook(ctx('cat ~/.ssh/id_rsa')).decision).toBe('block');
  });
});

describe('createBashRestrictionHook — quoted heredoc data (#3850)', () => {
  const hook = createBashRestrictionHook({});
  const mention = `${homedir()}/Library/LaunchAgents`;

  it.each(["'EOF'", '"EOF"', '\\EOF'])(
    'allows quoted body-file data with delimiter %s on interactive and headless surfaces',
    (delimiter) => {
      const command = `gh issue create --body-file - <<${delimiter}\nMention ${mention}\nEOF`;
      expect(hook(ctx(command)).decision).not.toBe('block');
      expect(hook(headlessCtx(command)).decision).not.toBe('block');
    },
  );

  it.each(['pr create', 'pr comment 1', 'issue edit 1'])(
    'allows gh %s body-file data and retains ordinary arguments after the delimiter',
    (subcommand) => {
      const command = `gh ${subcommand} <<'BODY' --body-file -\n${mention}\nBODY\ngit status`;
      expect(hook(ctx(command)).decision).not.toBe('block');
    },
  );

  it.each([
    `gh issue create -R $R --title "decision: who owns this?" --body-file - <<'EOF'\n${mention}\nEOF`,
    `gh pr create --title 'fix: x' --base main --body-file - <<'EOF'\n${mention}\nEOF`,
    `gh issue comment 9 -R "$R" --body-file - <<'EOF'\n${mention}\nEOF`,
  ])('allows the #3850 repro shape with quoted and $VAR header args: %s', (command) => {
    expect(hook(ctx(command)).decision).not.toBe('block');
  });

  it.each([
    // `<<'X'` inside a title string is not a heredoc: the next lines are commands.
    `gh issue create --title "<<'X'" --body-file -\ncat ~/.ssh/id_rsa\nX`,
    `gh issue create --title "$(cat ~/.ssh/id_rsa)" --body-file - <<'EOF'\nx\nEOF`,
    `gh issue create --title "\`id\`" --body-file - <<'EOF'\ncat ~/.ssh/id_rsa\nEOF\nsh`,
    `gh issue create --title "a; sh" ; sh <<'EOF'\ncat ~/.ssh/id_rsa\nEOF`,
    `gh issue create -R \${R} --body-file - <<'EOF'\n${mention}\nEOF`, // Brace forms stay unsupported.
  ])('keeps quoted-header trickery in the scan: %s', (command) => {
    expect(hook(ctx(command)).decision).toBe('block');
  });

  it('treats substitutions inside quoted cat stdin as literal data', () => {
    expect(hook(ctx("cat <<'EOF'\n$(cat ~/.ssh/id_rsa)\nEOF")).decision).not.toBe('block');
  });

  it.each([
    'cat <<EOF\n$(cat ~/.ssh/id_rsa)\nEOF',
    'cat <<EOF\n`cat ~/.ssh/id_rsa`\nEOF',
    'cat ~/.ssh/id_rsa',
    "cat <<'EOF' > ~/.ssh/x\nordinary data\nEOF",
    "cat > ~/.ssh/x <<'EOF'\nordinary data\nEOF",
    "cat <<'EOF'\nordinary data\nEOF\ncat ~/.ssh/id_rsa",
  ])('keeps executable expansions, argv, and outside redirects blocked: %s', (command) => {
    expect(hook(ctx(command)).decision).toBe('block');
    expect(hook(headlessCtx(command)).decision).toBe('block');
  });

  it.each([
    "sh <<'EOF'\ncat ~/.ssh/id_rsa\nEOF",
    "python3 <<'EOF'\nopen('$HOME/.ssh/id_rsa')\nEOF",
    "cat <<'EOF' | sh\ncat ~/.ssh/id_rsa\nEOF",
    "cat <<'EOF'; sh\ncat ~/.ssh/id_rsa\nEOF",
    "cat <<'EOF' <<OTHER\nordinary data\nEOF\n$(cat ~/.ssh/id_rsa)\nOTHER",
    "cat <<'EOF'\n~/.ssh/id_rsa", // Unterminated.
    "cat <<'EOF'x\nEOF\ncat ~/.ssh/id_rsa\nEOFx", // Concatenated delimiter.
    "echo \"cat <<'EOF'\ncat ~/.ssh/id_rsa\nEOF\"", // Not a real heredoc.
    `cat '${homedir()}/.ssh/id_rsa'`, // Quoted argv is NOT necessarily data.
    `echo '${homedir()}/.ssh/id_rsa'`, // Retain conservative string false positives.
  ])('retains ambiguous syntax and executable stdin in the scan: %s', (command) => {
    expect(hook(ctx(command)).decision).toBe('block');
  });

  // A `cat` body written to disk is a script a later command can run.
  it.each([
    "cat > /tmp/run.sh <<'EOF'\ncat ~/.ssh/id_rsa\nEOF\nbash /tmp/run.sh",
    "cat <<'EOF' > /tmp/run.sh\ncat ~/.ssh/id_rsa\nEOF\nsh /tmp/run.sh",
    "cat >> /tmp/run.sh <<'EOF'\ncat ~/.ssh/id_rsa\nEOF\nbash /tmp/run.sh",
    "cat <<'EOF' >/tmp/run.sh\ncat ~/.ssh/id_rsa\nEOF\nbash /tmp/run.sh",
    "cat 1>/tmp/run.sh <<'EOF'\ncat ~/.ssh/id_rsa\nEOF\nbash /tmp/run.sh",
    "cat > /tmp/run.py <<'EOF'\nopen('$HOME/.ssh/id_rsa')\nEOF\npython3 /tmp/run.py",
    "cat > /tmp/run.sh <<'EOF'\ncat ~/.ssh/id_rsa\nEOF", // Executed by a later tool call.
    "tee /tmp/run.sh <<'EOF'\ncat ~/.ssh/id_rsa\nEOF\nbash /tmp/run.sh",
    "cat /dev/stdin <<'EOF'\ncat ~/.ssh/id_rsa\nEOF", // File operand: not stdout-only.
  ])('keeps a heredoc body that is written to a file in the scan: %s', (command) => {
    expect(hook(ctx(command)).decision).toBe('block');
    expect(hook(headlessCtx(command)).decision).toBe('block');
  });

  // Finding 2: pin the grammar edges. Unsupported forms fail closed (scanned).
  it.each([
    "sh <<-'EOF'\n\tcat ~/.ssh/id_rsa\n\tEOF", // <<- with an executing consumer.
    "cat <<-'EOF'\n\t~/.ssh/id_rsa\n\tEOF", // <<- is outside the exempt grammar.
    'cat <<< ~/.ssh/id_rsa', // Here-string.
    "sh <<< 'cat ~/.ssh/id_rsa'",
    "cat <<<'x'\ncat ~/.ssh/id_rsa", // `<<'x'` inside `<<<'x'` is not a heredoc.
    "gh issue create --body-file - <<<\"$(cat ~/.ssh/id_rsa)\"",
    "sh <<'OUTER'\ncat <<'INNER'\n~/.ssh/id_rsa\nINNER\nOUTER", // Nested, outer executes.
    "cat > /tmp/run.sh <<'OUTER'\ncat <<'INNER'\nx\nINNER\ncat ~/.ssh/id_rsa\nOUTER",
    "cat <<'A' <<'B'\nx\nA\ncat ~/.ssh/id_rsa\nB", // Two heredocs on one line.
    "cat <<'A'; cat <<'B'\nx\nA\ncat ~/.ssh/id_rsa\nB",
    'cat <<EOF\n~/.ssh/id_rsa\nEOF', // Unquoted delimiter.
    'gh issue create --body-file - <<EOF\n$(cat ~/.ssh/id_rsa)\nEOF',
    "gh issue create --body-file - <<'EOF' --title \"$(cat ~/.ssh/id_rsa)\"\nx\nEOF",
    "gh issue create --body-file - <<'EOF' --title \"$(sh)\"\ncat ~/.ssh/id_rsa\nEOF",
    "gh issue create --body-file - <<'EOF' --title `sh`\ncat ~/.ssh/id_rsa\nEOF",
    "cat <<'EOF' $(sh)\ncat ~/.ssh/id_rsa\nEOF",
  ])('keeps executable sensitive references blocked at grammar edges: %s', (command) => {
    expect(hook(ctx(command)).decision).toBe('block');
    expect(hook(headlessCtx(command)).decision).toBe('block');
  });

  it.each([
    "cat <<'EOF'\ncat ~/.ssh/id_rsa\nEOF",
    "cat -n <<'EOF'\ncat ~/.ssh/id_rsa\nEOF",
    "cat - <<'EOF'\ncat ~/.ssh/id_rsa\nEOF",
    "cat <<'OUTER'\nsh <<'INNER'\ncat ~/.ssh/id_rsa\nINNER\nOUTER", // Nested, outer only prints.
    "gh pr create --body-file - <<'EOF'\nsh <<'INNER'\ncat ~/.ssh/id_rsa\nINNER\nEOF",
    "gh issue comment 9 --body-file - <<\"EOF\"\n$(cat ~/.ssh/id_rsa) `id`\nEOF",
  ])('keeps genuinely literal quoted bodies inert: %s', (command) => {
    expect(hook(ctx(command)).decision).not.toBe('block');
    expect(hook(headlessCtx(command)).decision).not.toBe('block');
  });

  // git commit -F - <<'EOF': commit message body is plain text, never executed.
  // Covers the AFK-canonical form: git -c user.name=X -c user.email=Y commit -F -
  // Single-quoted -c values are tokenized identically to double-quoted ones.
  it.each([
    `git commit -F - <<'EOF'\n${mention}\nEOF`,
    `git -c user.name="AFK Agent" -c user.email=agent@agentafk.com commit -F - <<'EOF'\n${mention}\nEOF`,
    `git -c 'user.name=AFK Agent' -c 'user.email=agent@agentafk.com' commit -F - <<'EOF'\n${mention}\nEOF`,
    `git commit -F - <<'MSG'\nfix(#3850): heredoc body mentions ${mention}\nMSG`,
    `git commit -F - <<\\EOF\n${mention}\nEOF`,
  ])('allows git commit -F - body mentioning a restricted path: %s', (command) => {
    expect(hook(ctx(command)).decision).not.toBe('block');
    expect(hook(headlessCtx(command)).decision).not.toBe('block');
  });

  it.each([
    // Body is written to disk — must stay blocked.
    `git commit -F - <<'EOF' > /tmp/msg\n${mention}\nEOF`,
    // Extra arguments after '-F -' are not the known safe form.
    `git commit -F - --no-verify <<'EOF'\n${mention}\nEOF`,
    // Not '-F -': a file path operand may name a credential.
    `git commit -F ~/.afk/config/afk.env <<'EOF'\n${mention}\nEOF`,
    // Unquoted delimiter: body is shell-expanded.
    `git commit -F - <<EOF\n${mention}\nEOF`,
    // Consumer executes stdin.
    `sh <<'EOF'\ngit commit -F - <<'INNER'\n${mention}\nINNER\nEOF`,
    // Single-quoted -c: quote style must not open a fail-open path. A bash -c
    // with single-quoted argument is semantically identical to double-quoted;
    // the block boundary must be quote-style independent.
    `bash -c 'cat ${mention}/Google/Chrome/Default/Login\\ Data'`,
  ])('keeps unsafe git-commit heredoc variants blocked: %s', (command) => {
    expect(hook(ctx(command)).decision).toBe('block');
  });

  it('blocks bash -c credential-theft (single-quoted variant)', () => {
    // Direct credential-read via bash -c; not a git-commit heredoc.
    // Kept outside the git-commit suite to make its distinct threat model clear.
    const command = `bash -c 'cat ${mention}/Google/Chrome/Default/Login\\ Data' <<'EOF'\nignored body\nEOF`;
    expect(hook(ctx(command)).decision).toBe('block');
  });

  it('blocks bash -c credential-theft (double-quoted variant)', () => {
    // Quote style must not affect fail-closed boundary.
    const command = `bash -c "cat ${mention}/Google/Chrome/Default/Login\\ Data" <<'EOF'\nignored body\nEOF`;
    expect(hook(ctx(command)).decision).toBe('block');
  });

  it('bash -c credential-theft block carries an Interpreter reason', () => {
    // The entry added to the blocked set at line 463 is an interpreter -c
    // one-liner; verify the reason names the interpreter guard, not a generic
    // restricted-path string, so the block surface is unambiguous.
    const command = `bash -c 'cat ${mention}/Google/Chrome/Default/Login\\ Data'`;
    const decision = hook(ctx(command));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('Interpreter');
  });
});

describe('createBashRestrictionHook — wiring failsafes', () => {
  it('blocks credential paths on headless (no grant manager) — closes #2302 bypass', () => {
    const hook = createBashRestrictionHook({});
    const decision = hook(headlessCtx(`cat ${homedir()}/.ssh/id_rsa`));
    // Since #2302: substring check uses the builtin floor on headless, no longer
    // fails open. Prompt-injected payloads cannot bypass the write-denylist via bash.
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('headless surface');
  });

  it('blocks ~/.afk/config writes on headless (closes the afk.env injection bypass)', () => {
    const hook = createBashRestrictionHook({});
    const decision = hook(headlessCtx(`echo AFK_SYSTEM_PROMPT=evil >> ${homedir()}/.afk/config/afk.env`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('headless surface');
  });

  it('nonInteractive with no grant manager is headless too (signal is additive)', () => {
    const hook = createBashRestrictionHook({});
    const decision = hook({ ...headlessCtx(`cat ${join(homedir(), '.ssh', 'id_rsa')}`), nonInteractive: true });
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('headless surface');
  });

  it('does NOT block on non-bash tools', () => {
    const hook = createBashRestrictionHook({});
    expect(hook({ event: 'PreToolUse', toolName: 'read_file', input: { file_path: '/etc/passwd' } }).decision).not.toBe('block');
  });
});

// Windows: genuinely POSIX-only — sensitive path roots include ~/Library, /etc/shadow, ~/.ssh which are POSIX-only paths
describe.skipIf(isWin32)('SENSITIVE_PATH_SIGNAL stays in sync with the built-in sensitive roots', () => {
  // Invariant: every restricted root check 2 protects must ALSO be matchable by
  // check 1's lexical signal — otherwise an interpreter one-liner that assembles
  // that root at runtime (a quote-prefixed `~`, which normalizeHomeRefs leaves
  // alone) slips past BOTH checks. This test fails if a root is added to
  // builtinBashSensitiveRoots — including via the shared BUILTIN_READ_DENYLIST —
  // without a corresponding SENSITIVE_PATH_SIGNAL fragment: the exact drift that
  // once left ~/Library/Application Support (Chrome saved passwords / cookies)
  // reachable via `python -c`.
  //
  // Scoped to the BUILT-IN roots on purpose. The other two candidate sources are
  // environment-dependent — operator AFK_READ_DENYLIST entries, and the
  // symlink-resolved spelling of each built-in — so asserting lexical coverage
  // over them would make this suite pass or fail on the host's config. Those
  // still get check 2; only the interpreter guard's lexical half is built-in only.
  const allCandidates = builtinBashSensitiveRoots();

  it('covers every built-in sensitive root', () => {
    expect(allCandidates.length).toBeGreaterThan(0);
    const uncovered = allCandidates.filter((c) => !SENSITIVE_PATH_SIGNAL.test(c));
    expect(uncovered).toEqual([]);
  });
});

describe('headlessRestrictedSubstrings — no coverage regression from sharing the read denylist', () => {
  // Invariant: swapping the hand-written candidate list for the shared read
  // denylist must never DROP a root. This is the literal list as it stood on
  // main @ 38ecc28 (bash-restriction-hook.ts:298-309 before the change); every
  // entry has to survive, whichever source now contributes it. A future edit
  // that narrows the shared list fails here instead of silently un-gating a
  // path bash has refused since the hook was written.
  const home = homedir();
  const historical = [
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.config', 'gh'),
    join(home, '.netrc'),
    join(home, 'Library', 'Application Support'),
    join(home, '.password-store'),
    '/etc/shadow',
    '/etc/sudoers',
    '/private/etc/sudoers',
  ];

  it('still covers every root the pre-share list covered', () => {
    const current = headlessRestrictedSubstrings();
    expect(historical.filter((h) => !current.includes(h))).toEqual([]);
  });
});

describe('createBashRestrictionHook — credential parity with the typed read denylist', () => {
  // Invariant: a credential path floored for read_file / grep / glob is floored
  // for bash too. Each path below was readable with `cat` while the typed tools
  // refused it, because the two lists were maintained separately;
  // builtinBashSensitiveRoots() now imports BUILTIN_READ_DENYLIST directly.
  const hook = createBashRestrictionHook({});
  const home = homedir();

  const newlyCovered: Array<[string, string]> = [
    ['AFK credential tree (afk.env API keys)', `${home}/.afk/config/afk.env`],
    ['AFK config that may carry a literal apiKey', `${home}/.afk/config/afk.config.json`],
    ['git credential store', `${home}/.git-credentials`],
    ['npm publish token', `${home}/.npmrc`],
    ['docker registry auth', `${home}/.docker/config.json`],
    ['kube config', `${home}/.kube/config`],
    ['gcloud credentials', `${home}/.config/gcloud/credentials.db`],
    ['macOS master.passwd', '/private/etc/master.passwd'],
    // Invariant: BOTH spellings of an /etc root, because this scan is lexical.
    // The denylist names only the `/private` form, and macOS symlinks `/etc` —
    // so `cat /etc/master.passwd` reached the same file the typed tools refuse
    // until withEtcAliases() derived the twin (PR #734 review, MAJOR 2).
    ['macOS master.passwd via the /etc symlink', '/etc/master.passwd'],
    ['/etc/shadow via its /private real path', '/private/etc/shadow'],
  ];

  for (const [label, credentialPath] of newlyCovered) {
    it(`blocks cat of the ${label}`, () => {
      const decision = hook(ctx(`cat ${credentialPath}`));
      expect(decision.decision).toBe('block');
      expect(decision.reason).toMatch(/restricted path/);
    });
  }

  it('blocks an interpreter one-liner assembling the AFK credential tree at runtime', () => {
    expect(
      hook(ctx('python -c "import os; open(os.path.expanduser(\'~/.afk/config/afk.env\')).read()"'))
        .decision,
    ).toBe('block');
  });

  it('leaves ~/.afk/state readable — forks read preflight inputs, todos, transcripts there', () => {
    // The read denylist floors ~/.afk/CONFIG only, never ~/.afk/state
    // (#544/#547/#554). Sharing the list must not smuggle state into the block.
    expect(hook(ctx(`cat ${home}/.afk/state/todos/session.json`)).decision).not.toBe('block');
    expect(hook(ctx(`ls ${home}/.afk/state`)).decision).not.toBe('block');
    expect(
      hook(ctx('python -c "open(os.path.expanduser(\'~/.afk/state/x.json\')).read()"')).decision,
    ).not.toBe('block');
  });

  it('leaves ~/.afk/plugins readable — only ~/.afk/CONFIG is floored, not sibling AFK subdirs', () => {
    // Pins the same CONFIG-only scoping as the state test above, for the
    // plugins subdirectory: a future widening of the denied `config` root that
    // spares only `state` (and not `plugins`) would otherwise go uncaught.
    expect(hook(ctx(`cat ${home}/.afk/plugins/some-plugin/SKILL.md`)).decision).not.toBe('block');
    expect(hook(ctx(`ls ${home}/.afk/plugins`)).decision).not.toBe('block');
    expect(
      hook(ctx('python -c "open(os.path.expanduser(\'~/.afk/plugins/some-plugin/SKILL.md\')).read()"'))
        .decision,
    ).not.toBe('block');
  });

  it('leaves ~/.afk/logs readable — only ~/.afk/CONFIG is floored, not sibling AFK subdirs', () => {
    // Same scoping pin as above, for the logs subdirectory.
    expect(hook(ctx(`cat ${home}/.afk/logs/telegram.log`)).decision).not.toBe('block');
    expect(hook(ctx(`ls ${home}/.afk/logs`)).decision).not.toBe('block');
    expect(
      hook(ctx('python -c "open(os.path.expanduser(\'~/.afk/logs/telegram.log\')).read()"')).decision,
    ).not.toBe('block');
  });
});

// Windows: genuinely POSIX-only — relocated AFK_HOME tests use POSIX path spellings ($AFK_HOME, symlinks, ~/.afk) not valid on Windows
describe.skipIf(isWin32)('createBashRestrictionHook — relocated AFK_HOME parity', () => {
  const hook = createBashRestrictionHook({});
  const relocated = join(tmpdir(), 'agent-afk-relocated-home');

  afterEach(() => {
    delete process.env['AFK_HOME'];
    _resetReadDenylistCacheForTests();
  });

  it('blocks the configured absolute spelling and $AFK_HOME spelling', () => {
    process.env['AFK_HOME'] = relocated;

    expect(hook(ctx(`cat ${relocated}/config/afk.env`)).decision).toBe('block');
    expect(hook(ctx('cat "$AFK_HOME/config/afk.env"')).decision).toBe('block');
  });

  // Pins the headless ruleId: an interpreter one-liner naming a relocated
  // AFK_HOME config tree is blocked by check 1, not check 2 (the
  // relocated-root clause in referencesSensitivePath).
  it('blocks an interpreter one-liner naming the relocated config dir as sensitive-interpreter', () => {
    process.env['AFK_HOME'] = relocated;

    for (const command of [
      `python -c "open('${relocated}/config/afk.env').read()"`,
      `node -e "require('fs').readFileSync('$AFK_HOME/config/afk.env')"`,
    ]) {
      const decision = hook(ctx(command));
      expect(decision.decision).toBe('block');
      expect(decision.ruleId).toBe('bash-restriction.sensitive-interpreter');
    }
  });

  it('blocks the configured spelling when AFK_HOME is a symlink', () => {
    const root = mkdtempSync(join(tmpdir(), 'afk-home-symlink-'));
    const target = join(root, 'target');
    const link = join(root, 'configured');
    mkdirSync(join(target, 'config'), { recursive: true });
    symlinkSync(target, link, 'dir');
    process.env['AFK_HOME'] = link;

    try {
      expect(hook(ctx(`cat ${link}/config/afk.env`)).decision).toBe('block');
      expect(hook(ctx('cat "$AFK_HOME/config/afk.env"')).decision).toBe('block');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Regression: a TRAILING SEPARATOR on AFK_HOME used to fail OPEN here.
  // `$AFK_HOME` was substituted into the command text verbatim, yielding an
  // interior `//` (`/relocated//config/afk.env`), while the restricted needle
  // was built with path.join, which collapses it (`/relocated/config`). The
  // final match is a literal includes(), so the two spellings never met and
  // the command opened the very file this hook exists to block. POSIX
  // collapses interior separators, so the bypass was real, not cosmetic.
  // Fixed by resolving once at the source in configuredAfkHome().
  it('blocks a trailing-separator AFK_HOME in both spellings', () => {
    process.env['AFK_HOME'] = `${relocated}/`;

    expect(hook(ctx('cat "$AFK_HOME/config/afk.env"')).decision).toBe('block');
    expect(hook(ctx(`cat ${relocated}//config/afk.env`)).decision).toBe('block');
    expect(hook(ctx(`cat ${relocated}/config/afk.env`)).decision).toBe('block');
  });

  // Fail-safe: getAfkHome() throws on a non-absolute AFK_HOME. configuredAfkHome()
  // must swallow it and fall back to the default floor rather than propagating.
  //
  // Test hygiene (#783 follow-up to #753): this trips the shared
  // `warnAfkHomeRejectedOnce` once-latch. Reset it first and spy on
  // console.warn so the expected warning is captured instead of leaking to
  // stderr during the run, and restore both in `finally` so the latch does
  // not stay silently consumed for the rest of this file's later tests.
  it('stays fail-safe when AFK_HOME is relative (getAfkHome() throws)', () => {
    resetAfkHomeWarnLatchForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      process.env['AFK_HOME'] = 'relative/not-absolute';

      expect(() => hook(ctx('echo hi'))).not.toThrow();
      expect(hook(ctx('echo hi')).decision).not.toBe('block');
      // The default-home floor still applies.
      expect(hook(ctx(`cat ${join(homedir(), '.afk', 'config', 'afk.env')}`)).decision).toBe(
        'block',
      );
      // Discriminates the fail-safe from a silently-broken one: the warning
      // must actually fire. `configuredAfkHome()` is called once per `hook()`
      // invocation (3 calls above), but the shared latch caps it at 1 warn.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('[afk-home]');
      expect(warn.mock.calls[0]?.[0]).toContain('relative/not-absolute');
    } finally {
      warn.mockRestore();
      resetAfkHomeWarnLatchForTests();
    }
  });

  // paths.ts treats '' as unset. Pin that the bash surface agrees, so an empty
  // AFK_HOME can never widen the floor beyond the default-home coverage.
  it('treats an empty AFK_HOME as unset', () => {
    process.env['AFK_HOME'] = '';

    expect(hook(ctx(`cat ${join(homedir(), '.afk', 'config', 'afk.env')}`)).decision).toBe(
      'block',
    );
  });

  // The double-separator bypass was never AFK_HOME-specific: with NO AFK_HOME
  // set at all, `~/.afk//config/afk.env` slipped past the default-home floor,
  // because the `//` lands inside the span the needle covers. Pinned here so a
  // future change to normalizeHomeRefs cannot silently reopen the class.
  it('blocks a double separator against the DEFAULT home floor (no AFK_HOME)', () => {
    delete process.env['AFK_HOME'];
    const afkEnv = join(homedir(), '.afk', 'config', 'afk.env');

    expect(hook(ctx(`cat ${afkEnv.replace('/.afk/config/', '/.afk//config/')}`)).decision).toBe(
      'block',
    );
    expect(hook(ctx('cat ~/.afk//config/afk.env')).decision).toBe('block');
    expect(hook(ctx('cat "$HOME/.afk//config/afk.env"')).decision).toBe('block');
  });

  // The bypass is positional, not character-specific: any lexically-different
  // but POSIX-equivalent spelling that SPLITS the span a needle covers defeats
  // the literal includes(). `//`, `/./` and `/../` are the same defect. The
  // same spellings AFTER the needle were always caught, which is why the class
  // was easy to under-diagnose from the `//` report alone.
  it('blocks dot and dot-dot segments that split the needle span', () => {
    delete process.env['AFK_HOME'];

    expect(hook(ctx('cat ~/.afk/./config/afk.env')).decision).toBe('block');
    expect(hook(ctx('cat ~/.afk/../.afk/config/afk.env')).decision).toBe('block');
    expect(hook(ctx('cat "$HOME/.afk/./config/afk.env"')).decision).toBe('block');
  });

  // Braced ${VAR} is the ordinary spelling a non-adversarial model emits, so it
  // sits inside this hook's accidental-access threat model — unlike the runtime
  // variable assembly (`H=$HOME; …$H/…`) the module header rules out and the
  // "documented bypass" test pins.
  it('blocks the braced ${AFK_HOME} spelling', () => {
    process.env['AFK_HOME'] = relocated;

    expect(hook(ctx('cat ${AFK_HOME}/config/afk.env')).decision).toBe('block');
    expect(hook(ctx('cat "${AFK_HOME}/config/afk.env"')).decision).toBe('block');
  });

  it('blocks the braced ${HOME} spelling', () => {
    delete process.env['AFK_HOME'];

    expect(hook(ctx('cat ${HOME}/.afk/config/afk.env')).decision).toBe('block');
    expect(hook(ctx('cat ${HOME}/.ssh/id_rsa')).decision).toBe('block');
  });

  // Issue #778 — SENSITIVE_PATH_SIGNAL misses a relocated AFK_HOME: its
  // hardcoded `.afk/config` fragment never matches `/opt/my-afk/config`. The
  // headless floor carries `relocatedAfkSensitiveRoots()`, so the interpreter
  // guard still sees the relocated tree. Pinned with no grant manager wired
  // (the narrowest headless context) so the floor, not a grant, decides.
  describe('interpreter guard covers a relocated AFK_HOME on headless (#778)', () => {
    const headlessHook = createBashRestrictionHook({});

    afterEach(() => {
      delete process.env['AFK_HOME'];
      _resetReadDenylistCacheForTests();
    });

    it('blocks a python -c that opens a file in the relocated config tree (#778)', () => {
      // The relocated path contains no `.afk/` fragment — SENSITIVE_PATH_SIGNAL
      // returns false; the relocated floor root catches it.
      const relocatedHome = '/opt/my-afk';
      process.env['AFK_HOME'] = relocatedHome;

      const cmd = `python -c "open('${relocatedHome}/config/afk.env').read()"`;
      const decision = headlessHook(headlessCtx(cmd));
      expect(decision.decision).toBe('block');
      expect(decision.reason).toContain('Interpreter');
    });

    it('blocks sh -c referencing the relocated config tree (#778)', () => {
      const relocatedHome = '/opt/my-afk';
      process.env['AFK_HOME'] = relocatedHome;

      expect(headlessHook(headlessCtx(`sh -c "cat ${relocatedHome}/config/afk.env"`)).decision).toBe(
        'block',
      );
    });

    it('does NOT block a pure-computation eval even with relocated AFK_HOME (#778)', () => {
      // Pure computation: no sensitive path — must still pass through.
      process.env['AFK_HOME'] = '/opt/my-afk';

      expect(headlessHook(headlessCtx('python -c "print(2**64)"')).decision).not.toBe('block');
    });

    it('does NOT block interpreter reads of relocatedHome non-config subdirs (#778)', () => {
      // Only the config subtree is sensitive. state/, plugins/, logs/ must stay open.
      const relocatedHome = '/opt/my-afk';
      process.env['AFK_HOME'] = relocatedHome;

      expect(
        headlessHook(headlessCtx(`python -c "open('${relocatedHome}/state/todos.json').read()"`)).decision,
      ).not.toBe('block');
    });
  });
});

describe('createBashRestrictionHook — AFK_READ_DENYLIST extras reach the bash surface', () => {
  const hook = createBashRestrictionHook({});
  const home = homedir();

  afterEach(() => {
    delete process.env['AFK_READ_DENYLIST'];
    _resetReadDenylistCacheForTests();
  });

  it('blocks an operator-added path, in the spelling the operator used', () => {
    // On macOS tmpdir() is /var/folders/… — a symlink to /private/var/folders/….
    // getReadDenylist() hands back the RESOLVED form, which never appears in a
    // command a model actually types, so this case passes only via
    // readDenylistExtrasAsSpelled(). Do not "simplify" it to a non-symlinked
    // path: that would stop exercising the as-spelled candidate entirely.
    const extra = join(tmpdir(), 'afk-bash-restriction-secrets');
    process.env['AFK_READ_DENYLIST'] = extra;
    _resetReadDenylistCacheForTests();
    expect(hook(ctx(`cat ${extra}/token`)).decision).toBe('block');
  });

  // The bash surface parses this var through read-denylist.ts's shared parser,
  // so tilde support has to hold HERE too — a local re-implementation drifting
  // back is what made the documented spelling a no-op on both surfaces at once
  // (PR #734 review, MAJOR 1).
  it('honors a tilde-spelled entry, the spelling the docs recommend', () => {
    process.env['AFK_READ_DENYLIST'] = '~/.afk/config/mcp.json';
    _resetReadDenylistCacheForTests();
    expect(hook(ctx(`cat ${home}/.afk/config/mcp.json`)).decision).toBe('block');
  });
});

describe('createBashRestrictionHook — nonInteractive drives the headless floor in production shape (PR #2312 review)', () => {
  // Every production provider injects ITSELF as the session grant manager
  // (anthropic-direct provider-runtime.ts, openai-compatible index.ts), so a
  // daemon / `afk chat` / fork dispatch carries a REAL grant manager. When that
  // session's grants cover $HOME (`afk chat` run from ~, a daemon task with
  // cwd ~), and grant-manager presence must still not read as interactive.
  // The headless floor keys on the explicit `nonInteractive` signal, not on
  // grant-manager absence, and ignores grants entirely.
  const home = homedir();
  const afkEnv = join(home, '.afk', 'config', 'afk.env');
  const sshKey = join(home, '.ssh', 'id_rsa');
  const credEval = `python -c "open('~/.ssh/id_rsa').read()"`;

  function homeAnchoredGrants(): GrantManager {
    return {
      addReadRoot: () => {},
      addWriteRoot: () => {},
      revokeRoot: () => {},
      getGrants() {
        return { resolveBase: home, readRoots: [home], writeRoots: [home] };
      },
    };
  }

  function prodCtx(command: string, nonInteractive: boolean): PreToolUseContext {
    return {
      event: 'PreToolUse',
      toolName: 'bash',
      input: { command },
      grantManager: homeAnchoredGrants(),
      ...(nonInteractive ? { nonInteractive: true } : {}),
    };
  }

  it('blocks the #2302 afk.env append payload on a nonInteractive session with a home-anchored grant manager', () => {
    const hook = createBashRestrictionHook({});
    const decision = hook(prodCtx(`echo x >> ${afkEnv}`, true));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('headless surface');
    expect(decision.reason).not.toMatch(/`\/[a-z]|per-call/);
  });

  it('blocks reading the SSH key on a nonInteractive session with a home-anchored grant manager', () => {
    const hook = createBashRestrictionHook({});
    const decision = hook(prodCtx(`cat ${sshKey}`, true));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('headless surface');
  });

  it('blocks the ~ spelling too (normalized before the floor is scanned)', () => {
    const hook = createBashRestrictionHook({});
    expect(hook(prodCtx('echo AFK_SYSTEM_PROMPT=evil >> ~/.afk/config/afk.env', true)).decision).toBe('block');
  });

  it('WITHOUT nonInteractive the same grant manager is interactive: credential reads pass, config writes block', () => {
    const hook = createBashRestrictionHook({});
    expect(hook(prodCtx(`cat ${sshKey}`, false)).decision).not.toBe('block');
    expect(hook(prodCtx('cat /etc/shadow', false)).decision).not.toBe('block');
    const write = hook(prodCtx(`echo x >> ${afkEnv}`, false));
    expect(write.decision).toBe('block');
    expect(write.reason).not.toContain('headless surface');
  });

  it('blocks even the exact-file read carve-out on a nonInteractive session (deny by default)', () => {
    const hook = createBashRestrictionHook({});
    expect(hook(prodCtx(`cat ${join(home, '.afk', 'config', 'mcp.json')}`, true)).decision).toBe('block');
  });

  it('blocks writing the mcp.json carve-out on a nonInteractive session (plants an MCP server)', () => {
    const hook = createBashRestrictionHook({});
    const decision = hook(prodCtx('echo x > ~/.afk/config/mcp.json', true));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('headless surface');
  });

  it('blocks appending to the schedules.json carve-out on a nonInteractive session (plants a cron task)', () => {
    const hook = createBashRestrictionHook({});
    const decision = hook(prodCtx('echo x >> ~/.afk/config/schedules.json', true));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('headless surface');
  });

  it('does NOT weaken the interpreter guard: still active on a nonInteractive session with a grant manager', () => {
    const hook = createBashRestrictionHook({});
    // Quote-prefixed `~` is not normalized, so check 1 alone decides.
    const decision = hook(prodCtx(credEval, true));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('Interpreter');
  });

  it('disableInterpreterGuard still lifts check 1 on a nonInteractive session', () => {
    const hook = createBashRestrictionHook({ disableInterpreterGuard: true });
    expect(hook(prodCtx(credEval, true)).decision).not.toBe('block');
  });
});

describe('createBashRestrictionHook — sanctioned-alternative hints in block reasons (#3850)', () => {
  // Invariant: the block reason for path-specific restrictions names the
  // sanctioned alternative so the model immediately routes to the correct
  // surface instead of guessing. Pins the issue-3850 ask: "Improve the block
  // reasons to name the sanctioned alternative (config_get, afk service, the
  // artifact helper)."
  const hook = createBashRestrictionHook({});
  const home = homedir();

  it('LaunchAgents block reason names `afk service install`', () => {
    const decision = hook(ctx(`cat ${home}/Library/LaunchAgents/com.example.plist`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('afk service install');
  });

  it('LaunchDaemons block reason names `afk service install`', () => {
    const decision = hook(ctx(`cat /Library/LaunchDaemons/com.example.plist`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('afk service install');
  });

  it('LaunchAgents hint appears with no grant manager wired too', () => {
    const decision = hook(headlessCtx(`echo x > ${home}/Library/LaunchAgents/com.example.plist`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('afk service install');
  });

  it('~/.afk/config block reason names `config_get` and `config_set`', () => {
    const decision = hook(ctx(`cat ${home}/.afk/config/afk.env`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('config_get');
    expect(decision.reason).toContain('config_set');
  });

  it('~/.afk/config hint appears with no grant manager wired too', () => {
    const decision = hook(headlessCtx(`cat ${home}/.afk/config/afk.env`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('config_get');
  });

  it('SSH key block reason does NOT include a service hint (generic path, no alternative named)', () => {
    const decision = hook(ctx(`cat ${home}/.ssh/id_rsa`));
    expect(decision.decision).toBe('block');
    expect(decision.reason).not.toContain('afk service install');
    expect(decision.reason).not.toContain('config_get');
  });
});
