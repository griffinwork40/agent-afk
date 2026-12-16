---
name: refactor
description: "Orchestrates safe, large-scale structural changes across a codebase — symbol renames, API migrations, pattern standardizations, layer restructurings, and uniform field propagations. A discovery agent that is never shown the destination enumerates every affected site, sites are grouped into dependency layers or one flat peer set, editors apply each layer in parallel inside a single integration worktree, and a test gate runs before the next layer starts. A blind verifier that sees none of the earlier output then re-reads the tree and runs the suite. Stops on the first regression, leftover match, or out-of-scope edit, before any commit."
when-to-use: "Large-scope structural refactors across multiple files or layers, and uniform propagations where a shared interface field must change at every consumer in one pass."
argument-hint: "<refactor goal> [--scope <glob-or-path>] [--old <pattern> --new <pattern>]"
failure_modes:
  - bad decomposition
  - dependency blindness
  - false completeness
  - premature execution
  - discovery framing bias
  - silent partial propagation
context: fork
---

## Sub-agent contract
/contract

**Skip when:** the change touches ≤3 files and no dependency ordering is required — just edit directly. Also skip when the codebase has no test coverage at all (behavioral preservation cannot be verified; ask the user to add tests first or proceed manually).

---

### Triage (inline, before dispatching any sub-agent)

Parse `$ARGUMENT` to extract:
- **Change type**: rename | api-migration | pattern-standardization | layer-restructure | dependency-upgrade | field-propagation | other
- **Target symbol / path / pattern** (what is changing). If `--old` is provided, use it as the grep-able search pattern.
- **Destination** (what it becomes). If `--new` is provided, use it.
- **Scope**: default to the entire repo; narrow if `--scope` is provided.

**Mode selection** — determine the execution topology:
- **Layered mode** (default): sites have dependency ordering — a definition must change before its imports, a type before its consumers. Layers run one after another, each behind a test gate.
- **Peer mode**: all sites are independent consumers of one shared interface — no site depends on another site changing first. Expected when `--old`/`--new` are provided or the change type is `field-propagation`, and confirmed after Wave 1 when the discovery agent reports zero inter-site dependencies. In peer mode all editors run in a single parallel wave.

**Leftover check** — on when `--old` is provided, or the change type is `rename` or `field-propagation`: any change meant to remove every use of the old pattern. It does not depend on the mode. When it is on, `old_pattern` is `--old` if given, otherwise the target symbol.

If `$ARGUMENT` is ambiguous on any of the above, stop and ask exactly one question.

**Create the integration worktree.** Discovery, every edit, every test gate, and the final verification all happen in one worktree, so each step sees the same tree and later steps see earlier edits:
1. Run `git rev-parse HEAD` in the current checkout and keep the SHA.
2. Call the `worktree` tool with `action: "create"`, a short kebab `name` (e.g. `refactor-rename-user-service`), and `base` set to that SHA. Pass the SHA explicitly: with no `base` the tool prefers the remote default branch, which is the wrong tree when the refactor starts from a feature branch.
3. Keep the returned `path` and `branch`. If the tool's `note` says dependencies are not installed and the project has dependencies to install, run the install command it names inside that path before the first test gate.
4. Record the baseline: after any install and before the first edit, run `git status --porcelain` in the integration worktree and keep the list of paths. Whatever is on it (a lockfile, an install directory) was not caused by the refactor.
5. Run `git status --porcelain` in the original checkout. If it lists changes inside the scope, tell the user before going on: "Uncommitted changes in <paths> are not part of this refactor. It runs in a separate worktree built from the current commit."

Every sub-agent below is dispatched with `cwd` set to the integration worktree path. Never use `isolation: "worktree"` in this skill: each isolated worktree is a separate checkout that nothing merges back, so the gate and the verifier would test a tree with none of the edits in it.

---

### Wave 1 — Scope enumeration (parallel, `subagent_type: "research-agent"`, `cwd: <integration worktree path>`)

Dispatch both agents simultaneously in a single response turn.

**Site-finder agent** — context-isolated: receives the target symbol/pattern and scope but is **denied the destination pattern**. It searches for what exists in the tree, not what someone intends to create. This prevents framing bias — the agent cannot unconsciously skip sites that "don't look like they'd need the new pattern."
- goal: Enumerate every file and symbol that must change for the refactor to be complete and correct.
- inputs: change type, target symbol/pattern (`--old` if provided), scope glob. **Do NOT include the destination/`--new` pattern.**
- artifacts:
  - `sites`: array of `{file, line_range, site_type: "definition"|"import"|"usage"|"type-ref"|"test"|"config", usage: string}`. `usage` is one line on how the target is used at this site. The finder has not seen the destination, so it describes what is there, not what it should become.
  - `intentional_residuals`: matches of the target that must stay as they are, each `{file, snippet, reason}` — a changelog entry recording history, an unrelated symbol that shares the name. `snippet` is the whole source line with leading and trailing whitespace removed, one entry per matching line. Empty array when there are none.
  - `dependency_graph`: for each site, which other sites must be changed first. Always return it; an empty edge list means no site depends on another.
  - `site_count`: integer — the completeness denominator for all subsequent waves.
  - `confidence`: low | medium | high
  - `coverage_gaps`: what the agent couldn't search (generated files, third-party vendored code, etc.)
- non_goals: Do not apply any changes. Do not read unrelated files. Do not search for the destination pattern.
- failure_modes: If grep tooling is unavailable, return `confidence: low` and list what was searched manually.

**Contract-extractor agent**
- goal: Identify the public interfaces and test commands that verify behavioral preservation for the affected API surface.
- inputs: change type, target symbol/pattern, scope glob. The two agents run at the same time, so the extractor works from the target, not from the site list.
- artifacts:
  - `contracts`: array of `{symbol, signature_before, exported_by, consumed_by[]}`
  - `test_commands`: array of `{command, covers: [file]}`. Each `command` is a shell command that SCOPES to the affected contracts — target the specific test files or a name pattern, never the whole suite (e.g., `pnpm test src/auth/auth-service.test.ts` or `pnpm test -t "AuthService"`). Under pnpm, `pnpm test -- <file>` drops the file arg and runs the entire suite — never emit that form. Scope by file path where you can, and do not filter by a test name that contains the target: a rename changes that name and the filter then matches nothing. `covers` lists the source files the command exercises, so a layer gate can pick the commands for its own files.
  - `test_coverage_verdict`: "adequate" | "partial" | "absent"
  - `confidence`: low | medium | high
  - `coverage_gaps`: test paths not reachable by the identified commands
- non_goals: Do not run tests. Do not read unrelated files.

**Scope gate (after Wave 1):**
- `site_count > 50` → warn the user: "This refactor touches N sites. Recommend scoping down with `--scope` or batching via `/parallelize`. Proceeding, but each layer will take longer."
- `test_coverage_verdict == "absent"` → hard stop: "No tests cover the affected contracts. Behavioral preservation cannot be verified. Add tests before proceeding, or explicitly confirm you accept unverified risk."
- Either agent returns `confidence: low` → surface the coverage gaps and ask the user to confirm before proceeding.
- The original checkout has uncommitted changes to any file in `sites` → hard stop: "Uncommitted changes touch files this refactor will edit. Commit or stash them first: the refactor is built from the current commit, so it would leave those changes out and conflict with them later."
- **Mode confirmation**: if `dependency_graph` has no edges, use peer mode regardless of initial triage. If it has edges but `--old`/`--new` were provided, warn: "Inter-site dependencies detected despite field-propagation input. Switching to layered mode." Always surface the chosen mode before proceeding.

---

### Synthesize: Build the execution plan (inline)

**Layered mode** — from `dependency_graph`, compute a topological sort into layers using Kahn's algorithm:
- **Layer 0** — sites with no prerequisites (nothing else has to change first)
- **Layer N** — sites whose dependencies are all in layers 0…N-1
- If the graph has cycles, surface them explicitly: "Cycle detected between [A, B, C]. Manual intervention required before automation can proceed." Do not continue.

**Peer mode** — all sites go into a single layer. No topological sort.

**Merge layers that cannot stand alone.** A test gate only means something where the tree is expected to pass. If finishing layer N leaves the tree broken until layer N+1 lands — renaming an export breaks every importer until the importers change too — merge those layers into one batch with a single gate. A plain rename therefore usually runs as one batch. A staged migration that adds the new form before removing the old one keeps its layers.

**Group sites by file.** Within each layer, every site in the same file belongs to one editor. Two editors never share a file.

---

### Wave 2 — Application (sequential between layers, parallel within each layer)

For **each layer** (starting at Layer 0; in peer mode there is exactly one layer):

Dispatch one editor per file in this layer, all in parallel. Each editor receives only its own file's sites — **not** the full manifest. It knows what to change at its location; it does not audit other editors' work.

**Editor agent** (per file, `cwd: <integration worktree path>`)
- goal: Apply the transformation at exactly the listed sites in this file.
- inputs: `{file, sites: [{line_range, usage}]}`, full transformation spec (target → destination, including the `--new` pattern if provided)
- artifacts:
  - `file`: the path edited
  - `status`: "applied" | "skipped" | "failed"
  - `diff_applied`: the exact unified diff applied (≤30 lines; truncate with `...` if longer)
  - `reason`: populated when `status` is "skipped" or "failed" — why nothing was changed, or what stopped the edit
- non_goals: Do not change any other file. Do not run tests: other editors are mid-edit in the same tree, so a result now would mean nothing. Do not commit.
- IMPORTANT: this sub-agent MAY call `edit_file`. Use a write-capable agent, not `research-agent`.

When every editor in the layer has returned, dispatch one gate agent.

**Layer-gate agent** (`cwd: <integration worktree path>`, Bash-capable — not `research-agent`, which has no shell)
- goal: Run the targeted tests that cover this layer's sites against the tree as it now stands.
- inputs: the `test_commands` whose `covers` includes a file edited in this layer or an earlier one. If no command maps cleanly, pass them all.
- artifacts:
  - `results`: array of `{command, status: "green"|"red"|"no_tests", tests_run, failing: [{test_name, file, failure_reason}], output_tail}` where `tests_run` is the number of tests the command executed and `output_tail` is the last 20 lines of its output. A command that executed zero tests is `no_tests`, never `green`.
- non_goals: Do not edit any file. Do not commit. Do not run the full suite.

**Layer gate — hard stop before proceeding to the next layer:**
- Every editor `applied` or `skipped`, and every gate command `green` → proceed to the next layer.
- A `no_tests` command proves nothing. If another `green` command in this gate covers the same files, drop it and note it in the report. Otherwise run the project-wide test command in its place and use that result.
- Any editor `failed`, or any gate command `red` → **abort the entire refactor immediately**. Do NOT apply any more changes. Surface:
  - The failing test and its `failure_reason` (or the failed editor's `reason`)
  - The files edited in this layer that the failing test exercises, each with its `diff_applied`
  - The current layer number and which layers (if any) already completed successfully
  - The integration worktree path, where all changes so far are still uncommitted
  - Recommendation: "Preserve layer N changes with `git diff > saved.patch` or `git switch -c rescue-<name>`, then diagnose with `/diagnose`. Child sessions must not use checkout/restore to discard changes. If restoring one file is intentional, use `git show <ref>:<path> > <path>` (quote paths and preserve local edits first; this overwrites the file), or report the requirement to the caller."

---

### Wave 3 — Independent verification (after all layers green)

Dispatch a single **blind verifier agent** in a fresh context. This agent has **no access** to the site manifest, the editors' diffs, or any Wave 2 output — it reads the tree itself and reports what it finds. The orchestrator, not the verifier, compares that report against the manifest.

**Blind-verifier agent** (`cwd: <integration worktree path>`, Bash-capable — not `research-agent`, which has no shell and cannot run tests)
- goal: Report the state of the tree: which files changed, whether the tests pass, what behavior differs, and (when the leftover check is on) where the old pattern still appears.
- inputs: `test_commands` from the contract-extractor, plus any project-wide test command (inferred from `package.json`, `Makefile`, etc.). When the leftover check is on, also the `old_pattern` and the scope glob.
- **denied**: the site manifest, `site_count`, `intentional_residuals`, the list of files edited, all Wave 2 diffs, status reports, and gate results.
- artifacts:
  - `full_suite_status`: "all-green" | "failures"
  - `failing_tests`: array of `{test_name, file, failure_reason}` (empty if all-green)
  - `behavioral_deltas`: array of `{symbol, before_behavior, after_behavior}` — note only deltas, not noise. Report what differs; do not judge whether it was intended, because the verifier has not been told the intent.
  - `changed_files`: every path `git status --porcelain` lists in the worktree
  - `residual_grep` (leftover check only): every match of `old_pattern` in scope, each as `{file, line, snippet}`, where `snippet` is the whole source line with leading and trailing whitespace removed
  - `confidence`: low | medium | high
- non_goals: Do not edit any file. Do not commit. Do not push.

**Post-Wave 3 decision** (inline — compare the verifier's report against the manifest):

*Both modes:*
- Classify each `behavioral_deltas` entry against the transformation spec: a delta the spec calls for is expected, anything else goes into `unexpected_deltas`.
- `full_suite_status == "failures"` OR `unexpected_deltas` is non-empty → surface for human review. Do NOT commit. Recommend: "Review unexpected behavioral changes before committing. If intentional, update tests to reflect new contracts. If not, route to `/diagnose`."
- Remove the baseline paths from `changed_files`, then compare what is left with the set of files whose editor reported `applied`. A changed file outside that set is an out-of-scope edit; a file in that set that did not change is an unapplied site. Either one → **SCOPE_MISMATCH**. Surface both lists. Do NOT commit.

*Leftover check (when on, either mode):*
- Cancel `residual_grep` entries against `intentional_residuals` one for one: each intentional entry removes a single residual with the same `file` and `snippet`, never every match of it.
- Read each remaining residual in place and classify it: a use of the target that discovery missed is a **missed site**; a match that has nothing to do with the target (a different symbol, prose, history) is an **unlisted intentional residual** and is recorded in the report with a reason.
- Any missed site → **RESIDUAL_DETECTED**. Surface each one. Run one repair pass: dispatch editors only for the missed sites, run the layer gate again, then dispatch a new blind verifier. After 2 total verification attempts, status is **Blocked**.

*Outcome:*
- `full_suite_status == "all-green"`, `unexpected_deltas` is empty, the file sets match, and the leftover check (when on) found no missed sites → proceed to synthesis and recommend commit. Status is **PROPAGATION_COMPLETE** in peer mode and **COMPLETE** in layered mode.

---

### Synthesis: Change report

Emit a structured change report:

```
## Refactor Report

**Goal:** <change type> — <target> → <destination>
**Mode:** layered | peer
**Integration worktree:** <path> (branch <branch>) — changes are uncommitted there

**Scope:**
- Sites enumerated: N
- Layers processed: M (of M total)
- Status: COMPLETE | PROPAGATION_COMPLETE | ABORTED AT LAYER N | RESIDUAL_DETECTED | SCOPE_MISMATCH

**Changes applied:**
| Site | File | Lines | Type | Status |
|------|------|-------|------|--------|

**Tests run:**
- Layer gates: N commands, N green, N red
- Full suite: all-green | N failures

**Behavioral deltas:**
- Expected: N
- Unexpected: N (see below if non-zero)

**Completeness:**
- Files with applied edits: N
- Files the verifier found changed: N
- Out-of-scope edits: N
- Unapplied sites: N
- Leftover matches of the old pattern (when checked): N, after removing N intentional

**Recommendation:** COMMIT | REVIEW REQUIRED | ABORT
```

The report must account for every site in the manifest — no site may be absent from the final table. If recommendation is COMMIT, offer to invoke `/ship` from the integration worktree for the final commit + PR. If REVIEW REQUIRED or ABORT, do not invoke `/ship` and do not commit.
