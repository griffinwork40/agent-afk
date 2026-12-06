---
name: spec
description: "Takes a loose idea and transforms it into a structured, actionable spec ready for implementation. Use when the user passes an idea, feature request, or problem description that needs scoping before building."
argument-hint: "<idea or feature request>"
context: fork
---

## Triage: bugs route to /diagnose

Before speccing, detect bug-shaped inputs: crashes, error stacks, regression reports ("worked yesterday", "used to work"), platform-specific failures ("broken on X", "doesn't work when…"), or user-report framing that implies root-cause-first (not design-first). If detected, stop and redirect: *"This is a debugging task, not a spec task. Route to /diagnose instead — it will isolate the root cause, then /spec can scope the fix."* Do not emit a spec.

---

Dispatch two sub-agents in parallel. One researches the web for prior art, comparable approaches, and patterns relevant to $ARGUMENT. The other inspects the local working directory for conventions, existing artifacts, and integration points relevant to the domain. When both return, synthesize a **draft** spec using the domain-appropriate schema below.

**Output schema by domain:**

| Domain | Spec fields |
|--------|-------------|
| `software` | problem, goals, non-goals, approach, key decisions, interface, file plan, test plan, open questions |
| `research` | problem, hypothesis, methodology, prior art positioning, expected results, publication plan, open questions |
| `design` | problem, user needs, constraints, solution space, prototype plan, success metrics, open questions |
| `business` | opportunity, risk analysis, competitive landscape, go/no-go criteria, resource plan, open questions |
| *(other)* | problem, goals, non-goals, approach, key decisions, deliverables, validation plan, open questions |

When domain is unspecified, infer from $ARGUMENT and the working directory. If ambiguous, use the generic *(other)* schema.

## Critic wave (mandatory, before presenting)

After synthesizing the draft spec, dispatch one context-isolated critic sub-agent. The critic receives **only the spec text** (not the research inputs or synthesis rationale) and the codebase. Its job:

1. **Verify concrete claims.** Count things the spec quantifies (skill counts, LOC estimates, file inventories). Check platform/runtime assertions against actual constraints (e.g., which skills need bash, what APIs are actually available).
2. **Flag optimistic estimates.** Compare LOC/time/complexity claims against comparable existing work in the codebase.
3. **Identify misleading framing.** Claims that are technically true but would set wrong expectations for a reader deciding whether to approve.
4. **Check feasibility gaps.** Dependencies, permissions, or capabilities the spec assumes but does not verify.

The critic returns a numbered list of findings. For each finding, it cites the spec claim and the contradicting evidence.

**Revise the spec** to incorporate the critique before presenting: downgrade inflated claims, add caveats to optimistic estimates, remove or qualify misleading framing. Do not silently drop findings. If a critique point is wrong, keep the original claim and note why the critique was rejected.

Present the revised spec to the user for confirmation before proceeding.

## Epistemic confidence

The **Epistemic confidence** section at the end of every spec must incorporate the critic's findings: coverage gaps from research, claims the critic could not verify, estimates that survived critique vs. those that were revised, and where human judgment is still needed.
