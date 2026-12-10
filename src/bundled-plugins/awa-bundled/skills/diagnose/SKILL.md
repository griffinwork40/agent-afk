---
name: diagnose
description: "Parallel root-cause analysis for bugs and failing tests. Use when a test fails, a bug is reported, or behavior is unexplained — dispatches sub-agents to form and validate hypotheses in isolated worktrees."
context: fork
category: Debug & fix
---

**Reference documents.** Before forming hypotheses, check `references/` alongside this SKILL.md for decision tables matching the bug's domain keywords (e.g. layout jumps, reflow). When a reference applies, use it to constrain the hypothesis space rather than exploring from scratch.

Gather context: read the failing test or bug description, relevant error output, and recent git changes. If no failing test exists yet, write a minimal reproducer test (or identify a concrete verification command) before proceeding — hypotheses need a pass/fail signal to validate against. Dispatch two sub-agents in parallel — one to search the codebase for code paths involved in the failure (`subagent_type: research-agent`, read-only), and one to check recent commits and diffs that could have introduced the regression (`subagent_type: general-purpose` — requires Bash for `git log`/`git diff`/`git show`). When both return, synthesize findings into 2–4 ranked hypotheses, each with a specific code location and proposed cause.

**TUI label convention.** Set `id_prefix` on each Agent dispatch to a short, descriptive label so the live progress view shows the agent's role:
- Codebase search agent: `id_prefix: "codebase search"`
- Git history agent: `id_prefix: "git history"`
- Each hypothesis-testing agent: `id_prefix: "hypothesis: <one-phrase cause>"` (e.g. `"hypothesis: null deref in parser"`)

For each hypothesis, dispatch a sub-agent with `isolation: "worktree"` (and a `task_slug` naming the hypothesis, e.g. `hyp-null-deref-parser`, so its branch is readable) to apply a minimal speculative fix, run the test or verification command, and then run the broader related test suite to check for regressions. Run all hypothesis-testing agents in parallel. Collect results: which fixes passed, which didn't, and any regressions surfaced by the broader suite.

**Measurement-before-verdict discipline.** A cause must remain labelled *hypothesis* until a discriminating measurement has been run — one whose result would have differed under a competing explanation. No root-cause verdict is allowed before that check is recorded. Maintain a small running ledger with these fields:

| Field | Description |
|---|---|
| **Reproducer** | Exact command or test that reliably triggers the symptom |
| **Hypothesis** | Proposed cause with specific code location |
| **Discriminating check** | Measurement that distinguishes this cause from alternatives |
| **Result** | Observed outcome of that check |
| **Retired explanations** | Competing causes ruled out and why |

A hypothesis graduates to *root cause* only when the discriminating check has been run and its result recorded in the ledger. A competing explanation is not retired until a measurement rules it out — not by assumption.

**Non-convergence rules.**
- After two successive fixes that did not change the symptom, stop patching. Instead, diff the current state against the last known-good build (via `git diff <last-good-ref>`) and treat the diff itself as the diagnostic artifact for the next hypothesis round.
- For a hang or timeout, "fixed" requires the exact command to exit with a recorded exit code and wall-clock time. A fix is not confirmed until that evidence is captured.

Report the validated root cause (the hypothesis whose fix passed), the speculative fix diff, the discriminating check and its result, retired explanations, and regression status from the broader test run. If no hypothesis passes, synthesize what was learned and form a second round of hypotheses. If the user approves the fix, apply it to the main worktree.
