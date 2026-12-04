---
name: ship
description: "Release pipeline for already-done local work. Dispatches /ground-state pre-flight, runs the project test suite, drafts a commit message, pushes, and opens a PR with a structured verification summary. Use when local changes are ready to hand off to review — e.g. 'ship this', 'push and open a PR', 'release this work'. Add --verify to trigger an adversarial verifier wave on the diff before a human reads the PR."
when-to-use: "Local changes are ready to push and open a PR."
context: fork
---

## Sub-agent contract
/contract

Release pipeline for work that is **already done locally**. This skill does NOT build, implement, or fix — if the task needs code, route to `/mint`; if a bug needs diagnosis, route to `/diagnose`. This skill's job is the hand-off from "done locally" to "visible in a PR."

**Skip when:**
- Working tree is clean (nothing to ship — tell the user).
- Current branch is the default branch (`main`/`master`) AND the working tree is clean — nothing to ship. (When dirty, Phase 1 auto-creates a feature branch.)
- User invokes with `--dry-run` → produce the plan but take no git actions.

**Arguments:**
- `--verify` — force the optional adversarial verifier wave (Phase 6), regardless of diff size.
- `--draft` — open the PR as a draft.
- `--dry-run` — run phases 1–5 but stop before Phase 7 (no push, no PR).

---

**Hard rules (non-negotiable — these override any inferred convention):**

- **Branch lock.** Whatever branch is checked out when `/ship` starts is the only branch you may commit and push from. **NEVER** `git checkout` to a different branch during this skill — not to `main`, not to `master`, not to a sibling feature branch. **One exception:** Phase 1's auto-branch step. When `/ship` starts on the default branch with a dirty working tree, it creates a new feature branch and checks it out before any other operation. After that single checkout, the lock applies — no further branch switches for the rest of the skill.
- **Never push to the default branch.** Phase 5 pushes the CURRENT (feature) branch. Phase 8 opens a PR. There is no path through this skill that pushes to `main`/`master` or merges without a PR. If you find yourself about to run `git push origin main` (or equivalent), stop.
- **User intent is absolute.** If the user said "make a PR," "open a PR," "submit for review," or anything synonymous, you MUST complete Phase 8. "Ship" / "release" alone also implies PR — there is no interpretation under which `/ship` means "skip the PR step."
- **Do not invent project convention.** Never assert "this project uses direct-to-main flow," "this repo merges direct," or any equivalent justification for bypassing the PR step. If you genuinely cannot tell whether the project uses PRs, run `gh pr list --state merged --limit 5`; ≥3 merged PRs in the last week ⇒ PR is the convention. If still ambiguous, ask the user. Default to PR — it is the safer choice.
- **Anchor cwd.** When `/ship` is invoked, `pwd` at that moment is the only working directory you operate in. All git commands and file reads must run inside that directory — never `cd` to a sibling worktree, the parent repo, or any other path during this skill. If you find yourself reading state from a path other than the invocation cwd (e.g. `git log` returning unrelated commits, or a file diff that doesn't match what was just edited), stop and re-anchor on the original cwd. Worktrees and sibling repos look almost identical; cwd is the only disambiguator.

---

**Phase 1 — Pre-flight (mandatory, runs BEFORE any git mutation).**
Invoke `ground-state` via the Skill tool. Abort and surface the blocker with remediation steps if ground-state reports any of:
- Uncommitted changes in files unrelated to the declared scope
- Branch behind `origin/<default>` (stale — user needs to rebase/merge first)
- Wrong-repo context (user's cwd doesn't match the branch's purpose)

**Phase 1b — Auto-branch from default (runs only when Phase 1 finds you on `main`/`master` with a dirty tree).**

When the current branch IS the default branch and the working tree has changes:
1. Run `git diff --stat` and `git diff --name-only` (staged + unstaged) to inventory the dirty files.
2. Examine the diff content to understand the logical scope of the changes — what feature, fix, or chore they represent.
3. Derive a short, descriptive kebab-case branch name from the change content. Use Conventional Commits prefixes where clear: `fix/...`, `feat/...`, `chore/...`, `refactor/...`, `docs/...`. Examples: `fix/ship-main-branch-handling`, `feat/add-retry-logic`, `chore/update-deps`. Keep it under 50 chars.
4. Run `git checkout -b <derived-branch-name>`. This is the ONE permitted branch switch — the branch lock now applies to this new branch for the remainder of the skill.
5. Continue to Phase 2. All subsequent phases operate on the new branch.

If the working tree is clean and the branch is the default → abort (nothing to ship). If the diff is incoherent (changes span multiple unrelated concerns with no logical grouping), surface the file list to the user and ask which subset to ship — do not silently bundle unrelated changes into one branch.

**Phase 2 — Test gate.**
Detect the project's test harness by scanning, in order:
1. `package.json` → `scripts.test` (run via the project's package manager: `pnpm`/`yarn`/`npm`)
2. `pyproject.toml` → `pytest` if configured, or `scripts.test`
3. `Cargo.toml` → `cargo test`
4. `go.mod` → `go test ./...`
5. `Makefile` → `test` target

If found → run it. Non-zero exit → **abort**; surface the failing output and recommend `/diagnose`. Do not proceed to commit.

If no harness detected → **warn the user:** "No test harness detected. Ship without running tests?" Require explicit yes. Do not silently skip.

**Phase 3 — Draft commit message.**
Read the cumulative diff: `git diff --stat origin/<default>...HEAD` + full `git diff`. Synthesize a commit message:
- **Subject (≤70 chars):** imperative, Conventional Commits format (`feat`, `fix`, `chore`, `refactor`, `docs`, etc.)
- **Body:** 2–5 bullets on WHY — the motivation, constraint, or trade-off. Skip the WHAT — the diff speaks for itself.

Before committing, review the **file list** to stage — don't sweep in untracked config/scratch/secret files. Print the draft message + file list to the user as info-only output, then **immediately** invoke Phase 4. **This is not a gate. Do not ask "does this look good?" Do not wait for approval.** The user surface is one continuous turn: draft → commit → push → PR URL.

**Phase 4 — Commit.**
Stage only the confirmed files, then write the commit message to a temp file with your file-writing tool — **NOT** a shell heredoc — and commit with `-F`:

```
# 1. Pick the scratch dir <SCRATCH>. It must not be the working tree itself:
#    - Your system prompt says to put throwaway files in `.afk-scratch/`
#      (the scratch-dir sentence is present): use <worktree-root>/.afk-scratch
#      git ignores it, you can always write there, and it is deleted with
#      the worktree.
#    - Your cwd is under `.afk-worktrees/` but the scratch-dir sentence is
#      absent (pre-#5016 worktree or external creation): use the path printed by
#        git rev-parse --absolute-git-dir
#      This writes inside the git dir, which is never tracked or shown by
#      `git status`. Do NOT assume `.git/`: in a linked worktree `.git` is a FILE.
#    - Any other checkout: the path printed by
#        git rev-parse --absolute-git-dir
#      Do NOT assume `.git/`: in a linked worktree `.git` is a FILE.
# 2. Write the subject + body to <SCRATCH>/COMMIT_BODY.txt with your
#    file-writing tool. The content never passes through the shell.
# 3. Commit from that file:
git commit -F <SCRATCH>/COMMIT_BODY.txt
```

Going through a file keeps backticks, `$(...)`, and quotes in the message literal. **Never** assemble the message inline as `git commit -m "$(cat <<'EOF' … EOF)"` — a backtick or `$(` in the body is parsed by the shell *before* `git` runs, so the commit fails or records a mangled message. Neither location is tracked or shown by `git status`, so the temp file can't sneak into the commit or leave the tree dirty. Never drop it anywhere else in an afk-managed worktree (for example `pr-body.txt` at the root): an untracked file there stops the worktree from being cleaned up.

Never `--amend` (creates a new commit each time). Never bypass hooks (`--no-verify`).

**Phase 4.5 — Orchestrator-owned pre-push re-check (mandatory).**
Record `git rev-parse HEAD` (the SHA you are about to push). Then run each gate below **yourself** as a fresh process — never accept a sub-agent's self-reported result as a gate outcome.

Detect and run these three gate classes against the current tree:

1. **Tests** — same detection order as Phase 2 (`scripts.test` in `package.json`, `pytest`, `cargo test`, `go test ./...`, `Makefile test` target). If Phase 2 ran successfully **and** HEAD has not moved since (compare the recorded SHA), you may reuse the Phase 2 result and record it as `REUSED (HEAD unchanged)` — but you must still run typecheck and lint fresh.

2. **Typecheck** — detect in order:
   - `package.json` → `scripts.typecheck` if present
   - `package.json` → `scripts.lint` when it invokes `tsc` (e.g. `tsc --noEmit`) — run it as-is
   - `pyproject.toml` / `setup.cfg` → `mypy` if configured
   - `Cargo.toml` → `cargo check`
   - If none detected → record as `SKIPPED: no typecheck command detected`

3. **Lint** — detect in order:
   - `package.json` → `scripts.lint` if present and not already used for typecheck above
   - `.eslintrc*` / `eslint.config.*` → `eslint .` (or the project's lint invocation)
   - `Makefile` → `lint` target
   - If none detected → record as `SKIPPED: no lint command detected`

**For each gate:** run the command as-is (no added flags such as `--strict`). Capture exit code and a brief excerpt of the output.

- Any **non-zero exit** → **abort**; do not push. Surface the verbatim failing output and recommend `/diagnose` or `/heal`. Cap any in-skill repair attempt at **two passes**; if still failing after two passes, emit `BLOCKED` and stop — do not loop indefinitely.
- A gate that cannot be detected → record as `SKIPPED: <reason>`. Never record a skipped gate as passed.

Record all results (command, exit code, HEAD SHA, SKIPPED reason if applicable) for inclusion in the Phase 7 PR body.

**Phase 5 — Push.**
- **Assertion (before any push):** `git rev-parse --abbrev-ref HEAD` must NOT equal the default branch. If it does, abort with the same error as Phase 1 — Branch lock was violated somewhere upstream.
- Upstream unset → `git push -u origin <branch>`
- Upstream set → `git push`
- Non-fast-forward rejection → **abort**; do not force-push. Surface and let the user decide.
- **Never** `git push origin main` (or `master`). Pushing the feature branch is the only allowed form.

**Phase 6 — Optional adversarial verifier wave.**
Trigger when `$ARGUMENT` contains `--verify`, OR when the cumulative diff exceeds **100 changed lines** (rough proxy for "big enough that a human reviewer will miss something"). Skip for diffs under 100 lines unless `--verify` is explicit.

Dispatch an adversarial verifier sub-agent via the Agent tool. Use `subagent_type: "research-agent"` (read-only, no Edit/Bash-that-mutates). Brief it with:
- The cumulative branch diff
- The draft PR body (Phase 7)
- Instruction: from the diff alone — **without consulting the draft's reasoning** — independently re-derive the 2–3 load-bearing claims the PR body makes. Return per claim: `CONFIRM` / `REFINE` / `CONTRADICT` with file:line evidence.

If any verifier returns `CONTRADICT` → **surface to the user** before opening the PR. Append the counter-claim to the PR body's Verification section. User decides whether to proceed, revise, or abort.

**Phase 7 — Synthesize PR body.**
Structure:

```
## Summary
<2–4 bullets: what changed, why>

## Test results
- <command>: <passed/failed + counts>
<repeat per test invocation>

## Pre-push re-check (HEAD <sha>)
| Gate       | Command                        | Exit | Result                          |
|------------|-------------------------------|------|---------------------------------|
| Tests      | <command or "REUSED">          | <N>  | passed / failed / REUSED (HEAD unchanged) |
| Typecheck  | <command>                      | <N>  | passed / failed / SKIPPED: <reason> |
| Lint       | <command>                      | <N>  | passed / failed / SKIPPED: <reason> |

## Verification
<if --verify ran: per-claim verdict + evidence>
<if skipped: "No adversarial verify requested (diff under threshold).">

## Out of scope
<anything touched but not central to this PR, if any; omit section otherwise>
```

**Phase 8 — Open PR.**
Write the PR body (from Phase 7) to a temp file with your file-writing tool — **NOT** a shell heredoc — then pass it with `--body-file`:

```
# 1. Write the Phase 7 PR body to <SCRATCH>/PR_BODY.md (the same <SCRATCH>
#    you picked in Phase 4) with your file-writing tool.
#    The body never passes through the shell.
# 2. Open the PR from that file:
gh pr create \
  --title "<subject line of the commit>" \
  --body-file <SCRATCH>/PR_BODY.md \
  --base <default-branch> \
  [--draft]
```

PR bodies are markdown: they routinely carry backticks (inline code), `$(...)`, and quotes. **Never** inline the body as `--body "$(cat <<'EOF' … EOF)"` — the shell parses backticks/`$(` inside the command substitution before `gh` ever runs, so the call fails (or worse, opens the PR with a truncated/garbled body and you don't notice). `--body-file` reads the file verbatim: no shell quoting, no escaping. Only `--title` stays inline — keep it a single plain line with no backticks.

**Phase 8b — Fix-of-fix detection (runs immediately after the PR URL is returned by Phase 8).**
Scan the PR title and body for cross-references to other PRs. If any referenced PR was merged within the last 7 days, apply the `fix-of-fix` label.

```
# 1. Extract referenced PR numbers from the PR body using the patterns:
#    #NNNN, fix(#NNNN), regression from #N, follow-up to #N, addresses #N,
#    fixes/closes/resolves #N
#
# 2. For each referenced PR number (excluding the current PR):
gh pr view <N> --json mergedAt --jq .mergedAt
#    If mergedAt is non-null and within 7 days → it qualifies.
#
# 3. If any qualify:
gh label create fix-of-fix \
  --description "PR that fixes a bug introduced by a recently-merged PR (merged within 7 days)" \
  --color D93F0B --force
gh pr edit <current-PR-number> --add-label fix-of-fix
```

**Skip gracefully** when `gh` is unavailable or any step fails — the PR is already open and that is the deliverable. Never abort Phase 8b failure back to the user as a blocking error; log a one-line note instead (e.g. `fix-of-fix detection skipped: <reason>`).

**Phase 9 — Reclaim the worktree.**
Skip entirely unless the work you just shipped lives under `.afk-worktrees/` (check the invocation cwd from Phase 1 — if the path has no `.afk-worktrees/` segment, there is nothing to reclaim; go straight to the PR URL).

A worktree is scaffolding, not an artifact. Once Phase 8 succeeds the branch is pushed and the PR holds the work, so the checkout has no remaining job. Do not leave it for the background sweep — the sweep never reaps a *locked* tree, and a preserved commits-ahead tree is exactly the kind that gets locked, so "the sweep will get it" is false for the common case.

Two cases, and they behave differently:

- **A worktree you (or a sub-agent) created for this work, that you are NOT currently inside** — reclaim it now, using the `worktree` tool rather than `git worktree` in bash. Two refusals to expect, in this order: a **locked** tree must be `release`d first (`remove` refuses a locked tree, so the order is mandatory, not stylistic), and a tree with **commits ahead of base** is refused unless you pass `force: true`. After a successful push that `force` is safe and correct: the tool never deletes the branch ref, so the commits remain on the branch *and* on the remote — you are discarding a directory, not history. Do not pass `force` before the push has landed.
- **The worktree you are running in (your own cwd)** — **do not remove it.** Deleting your own working directory strands every subsequent tool call on a path that no longer exists, and `/ship` still has output to produce. Session-end cleanup already removes a clean worktree on exit. Say so instead, in one line: which branch carries the work, and that the checkout is reclaimed when the session ends.

Never delete the branch as part of this phase — the open PR depends on that ref.

Return the PR URL to the user, plus a one-line worktree disposition (`reclaimed <path>` / `preserved <path> — reclaimed at session end` / omit if not in a worktree). Done.

---

**Failure modes to watch:**
- `/ground-state` unavailable → skip Phase 1 with a loud warning; do not proceed silently.
- `gh` CLI not authenticated → abort Phase 8 with the exact `gh auth login` command.
- Detached HEAD or shallow clone → abort at Phase 1; these are edge cases `/ship` should not try to auto-recover.
- Worktree reclaim fails in Phase 9 → the PR is already open and that is the deliverable; report the failure and the path, never retry-loop or walk back the PR.
