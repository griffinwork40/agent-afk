import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSyncRetry } from '../../__test-utils__/rm-sync-retry.js';
import { makeTmpGitRepo, runGit } from '../../__test-utils__/tmp-git-repo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Contract: pinned hashes for the bundled skills shipped under awa-bundled/.
// Some of these files also exist in a separate upstream plugin repo, but they
// are NOT byte-equal to it and byte-equality is a false invariant: namespace
// prefixes differ (upstream plugin-namespaced form → bare `/skill` here),
// sub-agent dispatch identifiers differ, and wording diverges between
// maintainers. So the only guard here is the pinned-hash snapshot: any
// unauthored edit to a bundled SKILL.md fails the test until the developer
// explicitly bumps the hash below.
//
// That bump is also the forcing function for cross-repo discipline, since no
// automated check compares the copies:
//
//   *** Workflow when bumping a pinned hash ***
//   1. Identify what changed in the bundled SKILL.md.
//   2. Check whether the same change applies to an upstream copy, if one exists.
//   3. If yes → open a parallel PR upstream. Land both before either
//      is released.
//   4. If no → document why the change is bundled-only in the PR description.
//   5. Only then update the hash below.
//
// This convention exists because in November 2026 a critical /ship guardrail
// (the "Branch lock" + "Never push to main" Hard Rules in commit 63f3ed3) was
// added to the bundled mirror but never back-ported upstream. The deployed
// plugin therefore lacked the guardrail until the next sync. This test cannot
// prevent that on its own — but the hash-bump moment forces the developer to
// look at both copies.
const PINNED_HASHES = {
  // automate: afk-native scheduled-run skill (create_schedule + send_telegram +
  // `afk service install daemon`). Vendored byte-equal from the upstream
  // framework plugin at the time it was bundled.
  automate: '95645aa07d28ea69384f81ff3e694d7899ee153ede53fda8a8c8790e628437e9',
  contract: '0ea822d8124f5fc55103a3e5e6d0fcb43889bf3f089bc722350da02ecf4f960f',
  // consumer-map: unified merge of blast-radius + impact-map. Takes either a
  // diff (PR, patch, git diff) or a named target (symbol, module, config key)
  // and maps the full consumer surface via 3 parallel context-blind probes.
  // Bundled-only; no upstream counterpart.
  'consumer-map':
    '62fcfd8d8bd4fe596b42b5bf29211d7449a771ef3248a1c22828baf041838b9d',
  // Hash re-bumped during PR #187 review: the Merge section now routes the
  // second convergence condition (≥2 critics agree on the same alternative) to
  // Wave 3.5 — prose-consistency fix only; no behavior change to the guard.
  // Hash re-bumped: ported the private-plugin refinements — Wave 3.5 now names
  // the verifier type explicitly (`subagent_type: "research-agent"`), adds the
  // re-rank cap (escalate to the user if OVERRIDE recurs after 2 re-ranks),
  // scopes the guard OFF when `dissent = true`, notes its CONFIRMED/OVERRIDE
  // verdicts are internal to Wave 3.5 (distinct from shadow-verify's vocab),
  // and states the 3-way terminal decision (original / ≠original+≥2-critic
  // convergence / ≠original+1-critic) explicitly. No frontmatter change
  // (context: load preserved). Bundled-only body; nothing to back-port.
  'devils-advocate':
    '41a9e8a81d1e6f8262da74d575d20e3f8d0cc9fcdf5c0a6b383048c3a1378dc6',
  // diagnose is bundled-only (no upstream counterpart). It ships
  // as the agent-driven /diagnose (context: fork) that replaced the retired
  // vendored TS orchestrator (src/skills/diagnose/). Hash bumps need no parallel
  // PR — document the change in the commit message instead.
  // Hash bumped: ported the private-plugin refinement — the per-hypothesis
  // worktree step now dispatches with `isolation: "worktree"` instead of the
  // manual `worktree` create/`cwd`/remove dance. The prior copy asserted "the
  // `agent` tool has NO `isolation` parameter", which is FALSE for the current
  // codebase (schemas.ts defines the isolation enum ["none","worktree"];
  // subagent-executor.isolation.test.ts + input-parse.ts confirm it is honored
  // at any depth, incl. nested inside a forked skill). Behavior-preserving prose
  // correction; frontmatter (context: fork) unchanged.
  diagnose: '1abde671468ef543b1c7d1634cf7281779e58a491e43bf022449b872d6773783',
  // false-completion-gate, fix-pr, polish: high-usage user-scope skills bundled
  // in #943. No upstream counterpart — bundled-only.
  'false-completion-gate':
    '9b0d90e150a9a4690c713d1063dd1901ce5b659d33b6c9f12b74e44b3d0163ce',
  // Hash bumped: PR #1680 — Phase 3.5 manifest gate + Phase 6 --brief re-review scoping.
  // Hash re-bumped: resolve review — aggregation-before-redispatch + commit on invariant-only-cap path.
  // Hash re-bumped: resolve review findings — clarify commit ownership (subagent no longer commits),
  //   fix Phase 3.5 scope-check gap (add --cached to catch staged files), mandate Phase 3.5
  //   re-run after each Phase 4 re-dispatch.
  // Hash re-bumped: resolve review — Phase 2.5 switched from compose to parallel agent calls
  //   (compose nodes lack agent_type/cwd), Phase 3.5 unverified-invariant cap path tightened
  //   (no longer commits unconditionally with unverified invariants).
  // Hash re-bumped: doc-only fix — removed stale claim that compose cannot carry agent_type
  //   or per-node cwd (both were added in commits bcbadf1c and 7e926de0). Phase 2.5 still
  //   recommends the `agent` fan-out (simpler rate-limit control, no DAG needed), but now
  //   correctly notes compose is a valid alternative when DAG tracking is wanted.
  'fix-pr':
    '5f1591c9d921919c9c73ba47a455753d7a9eea8f52e08c3187be082c77821acd',
  // gather + parallelize carry a bundled-only `context: load` frontmatter line
  // (2026-06 skill-execution-mode work). `context` is an agent-afk-specific
  // field; Claude Code upstream skills are natively inline/progressive-disclosure,
  // so there is NO upstream counterpart to back-port — permanent bundled-only
  // divergence. See docs/skill-load-mode.md.
  gather: '26ef18dde7db7c313655b0fe3097f14966763298ff5a2fe643ccf18d0f6b29c0',
  'ground-claim':
    'e3ceabc8d6b9b19526eb30441c17e763b56cb779d7549f54b45835b06a90fb8b',
  // ground-state carries TWO bundled-only frontmatter lines after the merge of
  // the read-only-skill feature (PR #5) and the 2026-06 load-by-default flip
  // (PR #7): `read-only: true` (forked child gets the RECON tool allowlist +
  // mutating-bash guard) AND `context: fork` (pins it to forking so the recon
  // wave keeps dispatching). The upstream ground-state has neither layer, so
  // both lines are permanent bundled-only divergence.
  'ground-state':
    'fa6879db44155b96752d4594fbc1f8c29dc05e5688450956d9ac2acf8b6b5332',

  polish:
    '03c7d8d1f593d4aca3327247d5c226e957bae84982b8a438c5834ba74ee4184c',
  // parallelize: bundled-only `context: load` added — see the gather note above.
  parallelize:
    'be8b2a301fe35d86d96d4be6f8418bf497dd9050767a3837cf057d7d5a1cd719',
  // refactor is bundled-only (no upstream counterpart); verbatim
  // copy of the user-scope /refactor at ~/.afk/skills/.
  // Hash bumped (#611): the contract-extractor's `test_commands` example was
  // changed from the pnpm footgun form `pnpm test -- --grep "AuthService"` (under
  // pnpm 10 the `--` drops the arg and runs the FULL suite) to scoped forms
  // (`pnpm test <file>` / `pnpm test -t "AuthService"`) plus a note to never emit
  // the `--` form. Bundled-only — mirror into the user-scope /refactor at
  // ~/.afk/skills/ if it drifts back.
  // #4993: replace the child-blocked checkout discard advice with preservation
  // and an explicit single-file git-show alternative. Bundled-only child gate.
  // Peer mode + blind verification: the site finder is denied the destination,
  // and every editor, test gate and the verifier now share ONE integration
  // worktree. Per-site `isolation: "worktree"` was dropped because those trees
  // are based on the remote default branch and nothing merged them back, so
  // the final test run checked unedited code.
  refactor: '1e615ffa9ef7c993ba0dab15716c7f5b7ac20b8354bf05a3af680eafd48ba6fd',
  research: '052f8ec6f467f5b9200bea01286bebecf079c7135897a6a503c9cd74a019304b',
  // History: /review Wave 1 no longer mandates a `git show` re-read (#726,
  // #777); severity and disposition split into separate axes with an explicit
  // `blocking` field, never-overridable security/data-integrity mediums, and a
  // pre-downgrade assignment-order invariant (#937). Review of #936 then
  // widened that invariant to every downgrade path (not just the two it
  // named), exempted a downgrade-preserved `blocking: true` from the low/nit
  // external-constraint rule it contradicted, and put the merge-decision rule
  // in Wave 2's receives list.
  // Hash re-bumped: prior-reviewer-feedback awareness + cross-run dedup rubric (#1720).
  // Full rationale: docs/bundled-plugins.md#review-726



  // Hash re-bumped: resolve PR #5479 review findings — TOCTOU race (mktemp -u),
  // path-safety checks hoisted before both cleanup paths, Git ≥2.17 version gate,
  // LFS pointer detection after worktree creation.
  review: '6c8850ac14f7da39b436f9641ba968ebfb5cd281f6c51e50a9ca68c46d121acc',
  // History: /shadow-verify gained the confidence-trigger + composition-axis
  // verdicts (#52, #187).
  // Hash re-bumped: search-surface sharing + explicit verifier budgets (#995).
  // Full rationale: docs/bundled-plugins.md#shadow-verify-52
  'shadow-verify':
    '8289b4afde218f588ad1bb8b543c8cf6452b1dfcaf200714edddb290da59d5e9',
  // Hash bumped 2026-06: Phase 4 (commit) + Phase 8 (PR) switched from the
  // `--body "$(cat <<'EOF' … EOF)"` heredoc-in-command-substitution antipattern
  // to the file-based form (`git commit -F` / `gh pr create --body-file`). The
  // heredoc tripped whenever a commit/PR body contained backticks, `$(`, or
  // quotes (markdown bodies almost always do) — the shell parsed them before
  // git/gh ran, failing the call or recording a mangled/truncated body. The
  // file-based form matches the safe convention already used in src/agent/gh.ts.
  // BACK-PORT GAP: the same fix should still land in the upstream /ship skill.
  ship: '41bc96dc75475feaa148a1dcae24af2f73fd32071efea0b04ea2262f70865b26',
  // simplify is bundled-only (no upstream counterpart).
  simplify:
    'a984a507872949e17c87ab72979cb089524ba1da899f38af80fd0e725ebff667',
  // orient: end-of-session orientation prompt generator. Bundled from the
  // awa-private plugin (awa-dev/skills/orient). context: load — loads into the
  // current session and dispatches a single read-only research sub-agent.
  // No upstream counterpart in the public plugin — bundled-only.
  orient: 'decf46404d299d84c590773b8e4a672c02b6c93fd5ce7c5334ae5fe8b33be318',
  // spec: added in PR #5503 (fix(spec): add mandatory critic wave before presenting
  // spec to user). Bundled-only skill — no upstream counterpart in the public plugin,
  // so no parallel upstream PR is required.
  // Hash re-bumped in #5517: critic now dispatched as research-agent (read-only),
  // workspace preamble explicitly excluded from critic context, example checks made
  // domain-neutral, fallback added for critic failure, and /mint cascade gap documented.
  spec: '7a834cf50e5ed235d96a2f1bfddfbd7eab8f8110d5642cfa51d40c3a7a0f6c33',
} as const;

type SkillName = keyof typeof PINNED_HASHES;

const SKILLS = Object.keys(PINNED_HASHES) as SkillName[];

// ── Helpers ───────────────────────────────────────────────────────────────────

function computeHash(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex');
}

function bundledPath(name: SkillName): string {
  return join(__dirname, 'skills', name, 'SKILL.md');
}

function readBundled(name: SkillName): string {
  return readFileSync(bundledPath(name), 'utf8');
}

// ── Test suites ───────────────────────────────────────────────────────────────

describe('bundled skills', () => {
  describe('pinned-hash snapshot tests', () => {
    for (const name of SKILLS) {
      it(`${name} bundled copy matches pinned hash`, () => {
        const content = readBundled(name);
        const hash = computeHash(content);
        expect(hash).toBe(PINNED_HASHES[name]);
      });
    }
  });

  describe('skill inventory invariants', () => {
    it('covers every bundled skill directory', () => {
      // Sentinel: if a new skill is added to awa-bundled/skills/ but not
      // PINNED_HASHES, this test fails — forcing the author to register it.
      const skillsDir = join(__dirname, 'skills');
      const entries = readdirSync(skillsDir)
        .filter((name) => statSync(join(skillsDir, name)).isDirectory())
        .sort();
      const registered = [...SKILLS].sort();
      expect(entries).toEqual(registered);
    });

    // Invariant: #726 — Wave 1 of /review dispatches `research-agent`, which has
    // no Bash. Any mandate to run a git command inside the Wave 1 section forces
    // each agent to nest a `git-investigator` just to run it, silently doubling a
    // declared 2-agent wave into 4+ sessions and cascading into 429s.
    //
    // This cannot be written as "the Wave 1 section contains no `git ...`": the
    // Invariant block legitimately QUOTES `git show` to explain what must not be
    // mandated, and Wave 1.5 / target-resolution run in the orchestrator where git
    // is correct. So assert the guard clauses are PRESENT — reintroducing the
    // mandate means deleting them, which this catches.
    it('review Wave 1 keeps the no-git citation contract (#726)', () => {
      const content = readBundled('review');
      const start = content.indexOf('**Wave 1 — Full review');
      const end = content.indexOf('**Wave 1.5 —');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);

      const waveOne = content.slice(start, end);
      expect(waveOne).toContain('do **not** run git');
      expect(waveOne).toContain('**Invariant — why Wave 1 does not run git.**');
      expect(content).toContain('**Concurrency floor —');
      // Wave 1.5 stays inline in the orchestrator, never a fourth sub-agent.
      expect(content).toContain(
        '**Wave 1.5 — Citation + absence-claim verification (INLINE',
      );

      // The Invariant paragraph is the ONLY place Wave 1 may name a git command —
      // it exists to say what must not be mandated. Drop it, then no git may remain.
      const withoutInvariant = waveOne.replace(/\*\*Invariant — why Wave 1[\s\S]*?\n\n/, '');
      // Match commands in inline code or on their own shell line (including fenced
      // snippets and optional shell prompts), regardless of subcommand or options.
      const gitCommand = /(?:`+git(?=[\s`])|^[ \t]*(?:[$>][ \t]+)?git(?=\s))/m;
      expect('```bash\ngit show HEAD:file\n```').toMatch(gitCommand);
      expect(withoutInvariant).not.toMatch(gitCommand);
    });

    it('review prepares and cleans up a snapshot at the reviewed ref (#5414)', () => {
      const content = readBundled('review');
      expect(content).toContain('git cat-file -e <sha>^{commit}');
      // Worktree-based snapshot: mktemp -u (no TOCTOU race) + git worktree add --detach.
      expect(content).toContain('git worktree add --detach "$snapshot_dir" "$reviewed_ref"');
      expect(content).toContain('`mktemp -u`');
      expect(content).toContain('TOCTOU race');
      const fetchCommand = content.match(/`(git fetch [^`]+)`/)?.[1];
      expect(fetchCommand).toMatch(/ --no-auto-maintenance(?= )/);
      expect(fetchCommand).toMatch(/ --no-write-fetch-head(?= )/);
      expect(fetchCommand).toMatch(/ --refmap=(?= )/);
      expect(content).toContain('**Inline fallback (`prefetched-files`).**');
      expect(content).toMatch(
        /\*\*Snapshot cleanup \(mandatory\):\*\*[^\n]*wait until all dispatched Wave 1 reviewers have returned or failed/,
      );
      // Guard: path-safety checks hoisted BEFORE both cleanup paths (git worktree remove AND rm -rf).
      expect(content).toContain('Before ANY cleanup path');
      expect(content).toContain('resolve both the snapshot path and the repository root to canonical absolute paths');
      expect(content).toContain('the snapshot is not the repository, is not inside the repository, and is not an ancestor of the repository');
      expect(content).toContain('compare as directory boundaries on the resolved paths');
      // Reject on unconfirmed symlink or unconfirmable paths; fail closed.
      expect(content).toContain('Reject if either path contains a final symlink component or if the canonical forms cannot be confirmed');
      expect(content).toContain('fail closed: skip deletion and record that cleanup was skipped and why');
      // Git version gate: ≥2.17 required for worktree add --detach + remove --force.
      expect(content).toContain('git_version_too_old');
      expect(content).toContain('requires ≥2.17');
      // LFS pointer detection after worktree creation.
      expect(content).toContain('git lfs ls-files');
      expect(content).toContain('git lfs pull');
      // Success-path cleanup is after Wave 1.5, before Wave 2 (early-exit/fallback paths run it sooner).
      expect(content).toContain('**Before Wave 2:** If a snapshot was created and cleanup has not already run');
    });

    it('review gates both Wave 1 regimes on snapshot cwd or inline fallback (#5414)', () => {
      const content = readBundled('review');
      expect(content).toMatch(
        /\*\*Pre-dispatch gate \(mandatory, full and light\)\.\*\*[^\n]*snapshot directory exists and is passed as `cwd`, or the inline `prefetched-files` block/,
      );
      expect(content).toContain('Set `cwd: <snapshot-dir>` on every Wave 1 `agent` dispatch');
      expect(content).toContain('set `cwd: <snapshot-dir>` in snapshot mode or include `prefetched-files` in inline fallback mode');
      expect(content).toContain('`readRoots`');
    });

    // Invariant: severity and disposition are separate axes (#937). The two
    // never-overridable medium classes and the pre-downgrade assignment order
    // are the whole point of the split — a later edit that drops either one
    // reopens the bypass it closed, and the file hash alone cannot say which
    // clause went missing.
    it('review keeps the severity/disposition split (#937)', () => {
      const content = readBundled('review');

      // Disposition is an explicit per-finding field, not a tier threshold.
      expect(content).toContain('**Wave 1 assigns** an explicit `blocking: true|false`');
      expect(content).toContain(
        'Emit **DO NOT MERGE** when one or more findings carry `blocking: true`',
      );

      // Neither never-overridable medium class may be waived.
      expect(content).toContain(
        'A `medium` in the `security` dimension is **never** overridable to `false`',
      );
      expect(content).toContain(
        'material data-integrity risk or a likely production failure under normal usage is **never** overridable to `false`',
      );

      // A downgrade lowers severity, never disposition — otherwise the two
      // clauses above are bypassable without invoking an override at all.
      expect(content).toContain('**Invariant — assignment order.**');
      expect(content).toContain('assigned from the **pre-downgrade** severity');
      expect(content).toContain(
        'keeps the `blocking` value its pre-downgrade severity earned',
      );

      // An overridden disposition gets an independent reader.
      expect(content).toContain('whose `blocking` value departs from the default table');

      // The invariant covers EVERY downgrade path, not just the two it
      // originally named — the reachability rule drops two tiers in one step.
      expect(content).toContain('downgraded by **any** downgrade rule in this file');
      expect(content).toContain('two tiers in one step');

      // A downgrade-preserved `blocking: true` is not an override, so it is
      // exempt from the low/nit external-constraint rule it would otherwise
      // contradict.
      expect(content).toContain('is **not** an override and needs no justification clause');
      expect(content).toContain('· blocking preserved from pre-downgrade <severity>');

      // Wave 2 emits the verdict, so its receives list carries the rule.
      expect(content).toContain('**the merge-decision rule and its counts format below**');
    });

    // Invariant: #1720 — the "addressed since prior review" downgrade path
    // explicitly overrides the assignment-order blocking-preservation contract.
    // Removing this override would silently re-block findings that reviewers
    // already accepted, creating noise on re-reviews.
    it('review prior-feedback dedup overrides blocking when addressed (#1720)', () => {
      const content = readBundled('review');
      // Assert the override text exists
      expect(content).toContain('addressed since prior review');
      // Assert the prior-feedback capture section exists
      expect(content).toContain('Capture prior reviewer feedback');
    });

    it('review epistemic scope discloses snapshot vs inline fallback mode (#5416)', () => {
      const content = readBundled('review');
      expect(content).toContain('Whether file access used **snapshot mode** or **inline fallback**');
      expect(content).toContain('fetch_error');
      expect(content).toContain('sha_missing_after_fetch');
      expect(content).toContain('File access: inline fallback');
    });

    // Invariant: #4622 — diagnose ships a behavioral reference file
    // (skills/diagnose/references/layout-jump-decision-table.md) that is
    // recursively packaged at build time. The SKILL.md hash above guards the
    // skill body but not this auxiliary file: a deletion or content change
    // leaves the skill hash unchanged. These two tests close that gap.
    it('diagnose reference file exists (#4622)', () => {
      const refPath = join(
        __dirname,
        'skills',
        'diagnose',
        'references',
        'layout-jump-decision-table.md',
      );
      // Throws ENOENT if the file is absent — that is the intended failure signal.
      const content = readFileSync(refPath, 'utf8');
      expect(content.length).toBeGreaterThan(0);
    });

    it('diagnose reference file matches pinned hash (#4622)', () => {
      const refPath = join(
        __dirname,
        'skills',
        'diagnose',
        'references',
        'layout-jump-decision-table.md',
      );
      const content = readFileSync(refPath, 'utf8');
      const hash = computeHash(content);
      // To update: recompute with node -e "require('crypto').createHash('sha256')
      //   .update(require('fs').readFileSync('<path>', 'utf8').replace(/\r\n/g,'\n'))
      //   .digest('hex')"
      expect(hash).toBe(
        'a5e19cee7598151e3112eb99b79e724e910d02747926eb9d30a5c179f950b620',
      );
    });

    // Invariant: #1134 — ground-state runs inline reconnaissance only. The skill
    // body explicitly forbids dispatching sub-agents so that every survey is a
    // deterministic read in the same fork, not a spawned child that could stall,
    // hit depth limits, or produce non-deterministic results. A later edit that
    // removes the prohibition or re-introduces `agent`/`skill` dispatch would
    // silently break the no-dispatch guarantee the orchestrator depends on.
    it('refactor recovery respects the child destructive-git gate (#4993)', () => {
      const content = readBundled('refactor');
      expect(content).not.toContain('git checkout -- .');
      expect(content).toContain('git show <ref>:<path> > <path>');
      expect(content).toContain('preserve local edits first');
    });

    it('ground-state keeps the no-dispatch invariant (#1134)', () => {
      const content = readBundled('ground-state');
      const inlineRecon = content.match(
        /## Inline reconnaissance\n([\s\S]*?)(?=\n## )/,
      )?.[1];
      expect(inlineRecon).toBeDefined();
      expect(inlineRecon).toContain('Do NOT dispatch any sub-agents');
      // The inline-recon section must name the tools the fork uses directly.
      expect(inlineRecon).toContain('directly using your own tools');

      // Remove the required prohibition before looking for a contradictory,
      // affirmative dispatch directive in the same section.
      // No `g` flag: only one canonical prohibition sentence exists, so a single
      // replace is intentional and avoids accidentally stripping repeated text.
      const directives = inlineRecon!.replace(
        /Do NOT dispatch any sub-agents[^.]*\./,
        '',
      );
      const dispatchDirective =
        /\b(?:(?:dispatch|invoke|call)\b[^.\n]*\b(?:sub-?agents?|agents?|skills?)|use\b[^.\n]*\b(?:agent|skill)\b[^.\n]*\btools?)\b/i;
      expect('Dispatch a sub-agent for the state survey').toMatch(
        dispatchDirective,
      );
      expect(directives).not.toMatch(dispatchDirective);
    });
  });
});

describe('ground-state worktree survey script (#6094)', () => {
  // Wraps subprocess.check_output so a test can fake `git --version` and change
  // real worktrees right before the script's second inventory read. This works
  // on every platform; a fake `git` on PATH would not on Windows.
  const PRELUDE = `
import json, os, subprocess
_real, _plan, _reads = subprocess.check_output, json.loads(os.environ['SURVEY_TEST_PLAN']), 0
def _check_output(cmd, **kw):
    global _reads
    if cmd == ['git', '--version'] and _plan['version']: return (_plan['version'] + '\\n').encode()
    if cmd[-4:-2] == ['worktree', 'list']:
        _reads += 1
        if _reads == 2:
            for change in _plan['changes']: _real(['git', *change], stderr=subprocess.STDOUT)
    return _real(cmd, **kw)
subprocess.check_output = _check_output
`;
  let dir: string;
  let repo: string;
  const wt = (name: string): string => join(dir, name);

  beforeEach(() => {
    // Canonical path: Windows CI temp dirs use 8.3 short names.
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'afk-ground-state-')));
    repo = wt('repo');
    // A clone tracks origin/main, so an untouched checkout is tiered CLEAR.
    runGit(dir, 'clone', makeTmpGitRepo(dir, 'main'), repo);
  });
  afterEach(() => rmSyncRetry(dir));

  /** Detached, so its row is CAUTION and gets printed. */
  function addWorktree(name: string): void {
    runGit(repo, 'worktree', 'add', '--detach', wt(name));
  }

  function survey(plan: { version?: string; changes?: string[][] }) {
    const script = readBundled('ground-state').match(/python3 -I -B - <<'PY'\r?\n([\s\S]*?\n)PY\r?\n/)?.[1];
    expect(script).toBeDefined();
    const python = ['python3', 'python'].find(
      (cmd) => spawnSync(cmd, ['-c', 'import sys; assert sys.version_info[0] == 3']).status === 0,
    );
    if (!python) throw new Error('Python 3 is required to test the ground-state survey script');
    const out = execFileSync(python, ['-I', '-B', '-'], {
      cwd: repo,
      encoding: 'utf8',
      input: PRELUDE + script,
      env: { ...process.env, SURVEY_TEST_PLAN: JSON.stringify({ version: '', changes: [], ...plan }) },
    });
    const [line = '', , ...rows] = out.trim().split(/\r?\n/);
    const names = (json: string): string[] =>
      (json.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map((p) => basename(JSON.parse(p) as string));
    return {
      line,
      rowNames: rows.map((row) => names(row.split('\t')[2] ?? '')[0]),
      reported: (kind: string) =>
        names(line.match(new RegExp(`${kind}: ((?:"(?:[^"\\\\]|\\\\.)*"(?:, )?)+)`))?.[1] ?? ''),
    };
  }

  it('accepts supported git versions with or without a vendor suffix', { timeout: 60_000 }, () => {
    for (const version of [
      'git version 2.54.0 (Apple Git-157)',
      'git version 2.53.0',
      'git version 2.45.1.windows.1',
      'git version 2.36.0',
    ]) {
      expect(survey({ version }).line, version).toMatch(/^WORKTREE_SURVEY: CLEAR 1 worktrees /);
    }
  });

  it('rejects git 2.35 and does not call an unreadable version old', { timeout: 60_000 }, () => {
    for (const version of ['git version 2.35.8', 'git version 2.35.1 (Apple Git-999)']) {
      expect(survey({ version }).line).toBe(
        `WORKTREE_SURVEY: unknown (git >=2.36 required for --porcelain -z; found: ${version})`,
      );
    }
    expect(survey({ version: 'git version next' }).line).toBe(
      'WORKTREE_SURVEY: unknown (git version unreadable; found: git version next)',
    );
  });

  it.each([
    ['HEAD', ['-c', 'user.email=t@t.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'x']],
    ['branch', ['switch', '-c', 'other']],
    ['lock', ['worktree', 'lock', '.']],
  ])('names a worktree whose %s changed between reads and drops its stale row', { timeout: 60_000 }, (_what, args) => {
    addWorktree('steady');
    addWorktree('moving');
    const { line, rowNames, reported } = survey({ changes: [['-C', wt('moving'), ...args]] });
    expect(line).toMatch(/^WORKTREE_SURVEY: unknown 2 stable worktrees .*CHANGED BETWEEN READS/);
    expect(reported('modified')).toEqual(['moving']);
    expect(rowNames).toEqual(['steady']);
  });

  it('never gives an all-clear verdict when worktrees were added or removed', { timeout: 60_000 }, () => {
    addWorktree('leaving');
    const { line, reported } = survey({
      changes: [
        ['worktree', 'remove', wt('leaving')],
        ['worktree', 'add', '--detach', wt('arriving')],
      ],
    });
    // The one stable worktree is CLEAR, but the new one was never inspected.
    expect(line).toMatch(/^WORKTREE_SURVEY: unknown 1 stable worktrees .*'CLEAR': 1/);
    expect(reported('added')).toEqual(['arriving']);
    expect(reported('removed')).toEqual(['leaving']);
  });

  it('keeps a stable HOLD whose path needs JSON escaping', { timeout: 60_000 }, () => {
    // Windows forbids quotes and backslashes in file names.
    const suffix = process.platform === 'win32' ? '' : ' "q" \\b';
    const steady = `stéady${suffix}`;
    const arriving = `arrivé${suffix}`;
    addWorktree(steady);
    // An upstream that diverged makes the stable worktree HOLD.
    runGit(wt(steady), 'switch', '-c', 'topic', '--track', 'origin/main');
    runGit(wt(steady), 'commit', '--allow-empty', '-m', 'ours');
    runGit(wt('tmp-git-repo'), 'commit', '--allow-empty', '-m', 'theirs');
    runGit(repo, 'pull', '--ff-only');
    const { line, rowNames, reported } = survey({ changes: [['worktree', 'add', '--detach', wt(arriving)]] });
    expect(line).toMatch(/^WORKTREE_SURVEY: HOLD 2 stable worktrees /);
    expect(rowNames).toEqual([steady]);
    expect(reported('added')).toEqual([arriving]);
  });
});
