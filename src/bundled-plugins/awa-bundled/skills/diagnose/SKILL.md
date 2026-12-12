---
name: diagnose
description: "Parallel root-cause analysis for bugs and failing tests. Use when a test fails, a bug is reported, or behavior is unexplained — dispatches sub-agents to form and validate hypotheses in isolated worktrees. With `--recurring` or `--task-id`, adds a parallelized cross-session forensic discovery phase that reads prior-run artifacts before forming hypotheses."
context: fork
category: Debug & fix
argument-hint: "<symptom-or-test> [--recurring] [--task-id <schedule-slug>] [--sessions N=20] [--since <ISO-date>] [--dry-run]"
failure_modes:
  - jumping to source edits before prior-run artifacts are read (recurring mode)
  - conflating multiple distinct failure signatures into one root cause (recurring mode)
  - hypotheses formed without a discriminating measurement (standard mode)
---

**Reference documents.** Before forming hypotheses, check `references/` alongside this SKILL.md for decision tables matching the bug's domain keywords (e.g. layout jumps, reflow). When a reference applies, use it to constrain the hypothesis space rather than exploring from scratch.

## Mode selection

This skill has two entry paths selected by flags:

- **Standard mode** (no flags, or bare symptom): single-incident root-cause analysis. Proceeds directly to context gathering and hypothesis formation as described below.
- **Recurring mode** (`--recurring`, or `--task-id <slug>`): parallelized cross-session forensic discovery *before* any hypothesis work. Use when the symptom has happened before — "why does X keep happening?", a scheduled task that fails repeatedly, or any bug the user describes as recurring. This mode prepends a mandatory evidence-collection phase (Phase 0) whose output constrains the hypothesis space in the standard pipeline.

When `--task-id` is given, `--recurring` is implied.

---

## Phase 0 — Parallel cross-session discovery (recurring mode only)

This phase is **read-only** and must complete before any hypothesis is formed or any source file is edited. It exists because the recurrence signal lives in prior-run artifacts, not in source code.

### Preflight (inline, fail closed)

If `--task-id` is given, confirm the schedule exists via `list_schedules` and pull recent history with `get_schedule_history`. If the symptom is free text with `--recurring`, confirm at least one prior session is findable via `search_witness`. If neither source yields hits, emit `BLOCKED: no prior artifacts found for "<symptom>"` and stop. Never hypothesize without evidence.

### Parallel discovery fan-out

Dispatch **three discovery subagents simultaneously** (`mode: "parallel"`), each read-only and denied all write tools. They run concurrently to minimize wall-clock time:

**Subagent A — Schedule & witness sweep** (`id_prefix: "discovery: schedule+witness"`)
1. `get_schedule_history` for the task's last N runs (default 10), extracting exit status, duration, and error class.
2. `search_witness` across the last `--sessions` sessions (default 20) for the symptom pattern, collecting session IDs, tool-call traces, and error events.
3. Return: a list of `{session_id, run_timestamp, exit_status, duration, error_class}` records, plus the raw `search_witness` match excerpts.

**Subagent B — Error trace extraction** (`id_prefix: "discovery: error traces"`)
1. Receive the same session-ID scope (passed via prompt from preflight results).
2. For each session with failures, `read_witness` with `errors_only: true` to pull concrete error payloads.
3. Return: per-session error payloads with tool names, error messages, and stack traces.

**Subagent C — Journal deep-dive** (`id_prefix: "discovery: journal replay"`)
1. `read_journal` on the two most recent failing sessions (identified during preflight) to capture full tool output around the failure point.
2. Return: the exact command sequences that triggered each failure, with surrounding context (5 messages before and after each error).

> **Dependency note:** Subagent A runs independently. Subagents B and C depend on the session IDs surfaced during preflight. If preflight found session IDs, all three dispatch together. If preflight found only a task-id (no session IDs yet), dispatch A first; when A returns session IDs, dispatch B and C in parallel.

### Synthesis (coordinator-inline, after all subagents return)

The coordinator merges the three result sets into a **recurrence findings list**: numbered distinct failure signatures (paths and timestamps stripped for normalization), each with occurrence count, session IDs, timestamps, and the raw evidence snippet.

If the findings list is empty, emit `NO_RECURRENCE: no repeated failures detected` and terminate.

### Signature classification

The coordinator classifies each numbered finding:

| Verdict | Meaning |
|---|---|
| `ROOT_CAUSE` | The recurrence driver (at most one) |
| `CONTRIBUTING` | Amplifies the root cause but not independently actionable |
| `SYMPTOM` | Downstream of the root cause; resolves when the driver is fixed |
| `UNRELATED` | A separate issue outside this audit's scope |

For each `ROOT_CAUSE` or `CONTRIBUTING` finding, record the specific file and function to investigate. These become the **constrained hypothesis targets** fed into the standard pipeline — the hypothesis space is limited to what the evidence supports.

If `--dry-run` is set, emit the classified findings table and stop without entering the standard pipeline.

---

## Standard pipeline (both modes)

Gather context: read the failing test or bug description, relevant error output, and recent git changes. **In recurring mode**, the context-gathering step is seeded with the `ROOT_CAUSE` and `CONTRIBUTING` findings from Phase 0 — hypotheses must address those findings first, and the reproducer is extracted from the witness trace rather than invented fresh.

If no failing test exists yet, write a minimal reproducer test (or identify a concrete verification command) before proceeding — hypotheses need a pass/fail signal to validate against. Dispatch two sub-agents in parallel — one to search the codebase for code paths involved in the failure (`subagent_type: research-agent`, read-only), and one to check recent commits and diffs that could have introduced the regression (`subagent_type: general-purpose` — requires Bash for `git log`/`git diff`/`git show`). When both return, synthesize findings into 2–4 ranked hypotheses, each with a specific code location and proposed cause.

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

### Recurrence reproduction gate (recurring mode only)

After a successful fix, the fix subagent re-runs the **exact command sequence that triggered the original failure** (extracted from the witness trace in Phase 0) to confirm the recurrence no longer reproduces. A fix that passes new tests but does not replay the historical failure sequence is not confirmed.

---

## Terminal report

**Standard mode:** Report the validated root cause (the hypothesis whose fix passed), the speculative fix diff, the discriminating check and its result, retired explanations, and regression status from the broader test run. If no hypothesis passes, synthesize what was learned and form a second round of hypotheses. If the user approves the fix, apply it to the main worktree.

**Recurring mode:** Emit a completeness table accounting for every numbered finding from Phase 0:

| Column | Values |
|---|---|
| Finding # | From the discovery phase |
| Signature | Truncated failure signature |
| Occurrences | Count from prior sessions |
| Verdict | `ROOT_CAUSE/fixed`, `ROOT_CAUSE/blocked`, `CONTRIBUTING/fixed`, `CONTRIBUTING/blocked`, `SYMPTOM`, `UNRELATED` |
| Reference | Commit SHA or diff ref if fixed |

Overall status: `RESOLVED` (all ROOT_CAUSE and CONTRIBUTING findings fixed), `PARTIAL` (at least one blocked), `DIAGNOSED` (dry-run), or `NO_RECURRENCE`. Partial coverage is never reported as Done.
