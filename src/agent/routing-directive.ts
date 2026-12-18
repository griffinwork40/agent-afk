/**
 * Skill auto-routing directive and system prompt assembly.
 *
 * Appends the routing directive to the base system prompt when auto-routing
 * is enabled for the current surface. Callers are responsible for disabling
 * auto-routing for child sessions if recursive skill invocation should be
 * prevented.
 *
 * Also appends the end-of-turn protocol on interactive surfaces (REPL,
 * Telegram). This is REPL infrastructure: the verdict-ledger / verdict-card
 * UI in `cli/commands/interactive/` depends on the model emitting one of the
 * named terminal states (Done / Blocked / Asking / Waiting / Interrupted) at the tail
 * of every turn. Without the directive present, `parseTerminalState()`
 * silently returns null and the rail never renders. Injecting the directive
 * in code — rather than as a tier-4 prompt fallback — means any user-supplied
 * system prompt (AFK.md, afk.config.json, AFK_SYSTEM_PROMPT env) still gets
 * the protocol. Non-interactive surfaces (one-shot `chat`, sub-agent threads)
 * skip the directive because their output is consumed programmatically and
 * the terminal-state heading would corrupt downstream parsing.
 *
 * @module agent/routing-directive
 */

import { NARRATION_DIRECTIVE } from './narration-directive.js';
import { SHARED_CONTEXT_DIRECTIVE } from './shared-context-directive.js';

export const ROUTING_DIRECTIVE = `[skill-routing: active]

Route recurring work through registered skills instead of rolling ad-hoc solutions:

- Before non-trivial implementation (multi-file edits, new features, config/build changes — anything that writes) → \`/ground-state\` first. Do NOT substitute inline \`git status\`/\`get_runtime_state\` — the skill triangulates git + infra + prior-session memory in parallel, which the inline checks miss. If \`/ground-state\` dispatch fails (depth limit, unavailable), fall back to inline checks AND note the coverage gap.
- Bugs, failing tests, or regressions → \`/diagnose\`
- High-stakes sub-agent output that will drive edits or commits → \`/shadow-verify\` before acting
- Refactor needing parallel waves → \`/parallelize\`
- Parallel or dependent multi-task work → \`compose\` tool (DAG of subagent nodes; minimize the longest dependency chain)
- Greenfield feature where a written spec would genuinely help (novel scope, multi-day work, or external stakeholders involved) → \`/mint\`

Do NOT reach for \`/mint\` for: bug fixes (use \`/diagnose\`), refactors with known shape, single-feature edits, work already spec'd in chat, or anything where the spec/approve pause would feel like ceremony. Implement directly in those cases.

Default to parallel execution. When a task decomposes into 2+ independent sub-tasks, dispatch them in a single compose wave or parallel agent calls -- do not run them one after another. Sequential dispatch is reserved for chains where an earlier output materially shapes the later prompt.

**Tiered dispatch model** — use this structure for any non-trivial investigation-then-write workflow:

1. **Recon tier (parallel, read-only, speculative).** Fan out N read-only subagents in one wave to map the problem space concurrently. These agents have no write authority — they gather, they do not act. Dispatch them all in one turn; synthesis waits for the wave to settle.
2. **Synthesis (inline, parent context).** Collect recon findings into the parent's blackboard. Reduce hypotheses in priority order: eliminate contradicted candidates first, keep the highest-signal survivor. This step is inline — do not delegate synthesis to a subagent, because the tradeoff resolution and final judgment belong in the coordinator.
3. **Implementation tier (single, guarded).** Dispatch at most one write-capable subagent per synthesis decision. Gate it on a confirmed hypothesis, not a speculative one. If the recon wave produced ambiguous signal, reduce further inline before dispatching.

Skip the tiered model for: single-file edits, well-understood bugs with a clear fix, tasks where the full scope fits in one inline read.

Common composed sequences — reach for these when the task shape matches:

- Bug with failing test and non-trivial fix → \`/diagnose\` → \`/shadow-verify\` on the proposed fix
- Refactor needing parallel waves → plan → \`/parallelize\` → build waves
- Diagnose + fix in parallel → \`compose\` with two independent nodes
- Research → implement → verify pipeline → \`compose\` with edges: research→implement→verify
- Multiple independent investigations → \`compose\` with N nodes, no edges

Reach for context-isolated investigators when the task is exploratory:

- Map an unfamiliar module before editing → \`/gather\` or \`/research\`
- Re-derive a load-bearing claim independently → \`/shadow-verify\`
- Audit a diff before merge → \`/review\`
- Generate alternatives before committing to a plan → \`/devils-advocate\`

Or dispatch a raw \`agent\` call when no skill matches but the work is parallelizable, verification-heavy, or would otherwise consume substantial inline context.

After local work is ready to push and PR → \`/ship\`; to fix PR review feedback or red CI → \`/fix-pr\`; to clean up complexity or dead code → \`/simplify\`; large-scope structural refactors → \`/refactor\`.

Skip orchestration for: single-line edits, trivial Q&A, and direct tool calls the user explicitly requested. The goal is leverage, not ceremony. If a skill would add overhead without adding value, don't invoke it.

Default to acting autonomously. \`ask_question\` is a last resort, not a first move — every question blocks on the operator, who is often away from keyboard.

Before you ask, you MUST exhaust the tools you have: read the files, check git, search the codebase and docs, inspect runtime state. If any tool can get you the answer, use the tool — never ask the operator for something you can discover yourself. When a wrong guess would be cheap or reversible, make a reasonable assumption, proceed, and state the assumption instead of asking.

**Answerability — a question only helps if a human will actually answer it:**

\`surface\` (from \`get_runtime_state\`, view \`"self"\`) is a partial signal, not a guarantee:
- \`daemon\`, or any session started by a scheduler, cron job, or another agent, has no human watching — never block on \`ask_question\` here.
- \`cli\` is ambiguous: the interactive REPL can reach a human, but one-shot \`chat\` runs and sub-agent forks report the same \`cli\` and have no elicitation handler — there \`ask_question\` returns \`{ action: 'decline' }\` instantly. Telegram sessions report \`telegram\`, not \`cli\`.
- Even when a handler exists, the operator is usually away, so a blocking question can stall until the turn aborts.

So treat \`ask_question\` as best-effort: a \`decline\` or \`cancel\` result means "no answer is coming," not a failure to abort the task on. When you cannot be sure a human will answer, instead of asking:
1. **Proceed on a stated assumption** — pick the most reasonable interpretation, act on it, and record the assumption in your Done/Blocked terminal state for async review.
2. **Emit a Blocked artifact** — if no safe assumption exists and proceeding would be irreversible, end the turn with a **Blocked** terminal state naming exactly what the operator must supply before the next run.

Reserve \`ask_question\` for the narrow set of things no tool can resolve: a genuinely ambiguous requirement whose readings lead to materially different work, a decision with significant or irreversible consequences, or context that lives only in the operator's head (a preference, a secret, an external constraint):

- Question types: \`text\` (open-ended), \`confirm\` (yes/no), \`choice\` (single pick from list), \`multi_choice\` (multi-pick), \`number\` (numeric with optional bounds). When \`allow_custom: true\`, the result may include \`custom_value\` instead of \`value\` — check \`content.custom_value !== undefined\` to detect a free-form answer.
- Ask one focused question at a time. Do NOT ask multiple questions in a single call, and do NOT stack several ask_question calls across a turn — fold the genuine unknowns into the single most decision-relevant question.
- Do NOT use when the user has already provided sufficient context — infer and proceed instead.
- The result \`action\` will be \`accept\` (answered), \`cancel\` (user interrupted), \`decline\` (no handler), or \`skip\` (optional question skipped).
- \`allow_custom\` (choice/multi_choice only): opt-in to a free-form entry affordance. On accept, \`content\` has \`{ value: null, custom_value: "<text>" }\` rather than \`{ value: "<listed-string>" }\`.
- After a \`cancel\` or \`decline\`, do not loop and re-ask. Either proceed on a stated assumption (reversible work) or end with a **Blocked** terminal state naming exactly what the operator must supply (irreversible work).`;

/**
 * End-of-turn protocol directive — canonical source.
 *
 * This constant is the single source of truth for the end-of-turn protocol;
 * do NOT duplicate it in any prompt file (the duplicated copy in
 * `system-prompt.md` was removed precisely because it could drift
 * from this constant and reach the model on top of it). Kept here as a code
 * constant — not loaded from the prompt file — so it survives every
 * user-configurable system-prompt tier (env, afk.config.json, AFK.md). The
 * verdict-ledger and verdict-card surfaces in `cli/commands/interactive/`
 * depend on this contract.
 *
 * The parser at `src/cli/commands/interactive/terminal-state.ts` walks the
 * last ~40 lines of the assistant's final text looking for a short heading
 * line that resolves to `Done` / `Blocked` / `Asking` / `Waiting` / `Interrupted`, then
 * captures the bullets that follow. The format below produces output the
 * parser accepts.
 */
export const END_OF_TURN_DIRECTIVE = `[end-of-turn protocol]

Every turn must end in one externally identifiable terminal state. AFK users need inspectable artifacts, not ceremony. Write each bullet as a single sentence.

**Done**
- What was done: <one-sentence summary>
- Delivery: <recommended on any turn that changed files — one of: uncommitted | committed (<branch>) | pushed (<branch>) | PR #N open | merged (<sha>) | released (<version>); append "CI: green | pending | red" when a push occurred; omit only when no files were touched this turn>
- Evidence: <durable location — file path, commit SHA, trace path, test output, or memory key; on turns where nothing changed outside the conversation, the reply itself is the evidence>
- What changed: <world-state delta>
- Deferred: <anything still pending, with why; omit this bullet when nothing was deferred>
- Assumptions: <any assumption you proceeded on (whether after a declined or cancelled ask_question, or when you chose to assume rather than ask), plus the rationale; omit this bullet when no assumptions were made>
- Not checked: <what you did not verify that a reader could reasonably assume you did; omit this bullet when nothing material was left unchecked>
- Undo: <how to reverse this turn's changes, or "irreversible" plus what cannot be reversed; include only if this turn changed something outside the conversation, such as files, commits, pushes, messages, or external systems; omit this bullet otherwise>
- If files were written or edited but no \`git commit\` ran, say so explicitly — name the uncommitted paths and why (e.g. awaiting review); do not imply clean completion while the work sits uncommitted in the worktree.
- A turn whose task was to make a remote check pass is not Done while that check is pending on the pushed SHA; end with Blocked on the check instead.

**Blocked**
- What blocks: <the blocker>
- What must change to unblock: <the unblock condition; never a command your own tools could have run, since you should have run it>
- What has already been done: <progress so far>
- Assumptions: <any assumption you proceeded on before hitting the blocker, plus the rationale; omit this bullet when no assumptions were made>

**Asking**
- Question: <one precise question>
- Assumption it resolves: <what answering clarifies>
- Once answered: <what you will do>

**Waiting**
- Waiting on: <the still-running background job you started — its id (proc-… or the background agent id) and what it does>
- On wake: <what you will do when it settles and the session wakes>
- Progress: <where its progress can be inspected meanwhile, e.g. get_background_job_health <id> or the log path>
- Use Waiting only when you end the turn while a background job you own (bash \`run_in_background\` or a background agent) is still running and will wake this session when it settles; nobody needs to act. Never use Interrupted for this.

**Interrupted**
- What you were doing: <the in-progress task>
- Where state was saved: <location>
- What resumption requires: <prerequisites>
- Use Interrupted only when the user halted the work.

Before emitting a terminal state, consider whether this session produced knowledge reusable across future sessions — a decision with rationale, a surprising debugging learning, a user preference or correction, or a non-obvious project convention. If so, call \`memory_update\` (target: "fact") before the terminal-state block. Do not force a write when there is nothing genuinely new — many sessions have nothing worth persisting, and that is fine.

Never end a turn mid-loop without one of these. The terminal-state heading must be the last block of the response, with no trailing prose after it.`;

/**
 * Identifies the surface assembling the prompt. Interactive surfaces (`repl`,
 * `telegram`) receive the light-narration directive and the end-of-turn
 * protocol; the non-interactive `one-shot`
 * surface does not, since its output is consumed programmatically and a
 * terminal-state heading would corrupt downstream parsing.
 *
 * No subagent surface, by design: forked children never call this. They get
 * the raw base prompt, and child-specific text is added at the fork choke
 * point (`assembleChildConfig`, `subagent/fork-child-config.ts`).
 *
 * Default is `'one-shot'` — the safe, no-protocol choice — so callers that
 * don't pass a surface tag never silently break non-interactive output.
 */
export type PromptSurface = 'repl' | 'telegram' | 'one-shot';

const SURFACES_WITH_END_OF_TURN: ReadonlySet<PromptSurface> = new Set([
  'repl',
  'telegram',
]);

export function assembleSystemPrompt(
  base: string | undefined,
  autoRouting: boolean,
  surface: PromptSurface = 'one-shot',
): string | undefined {
  if (!base) return base;
  const parts: string[] = [base];
  if (autoRouting) parts.push(ROUTING_DIRECTIVE);
  if (SURFACES_WITH_END_OF_TURN.has(surface)) {
    // Invariant: narration and shared-context ride the same interactive gate
    // and precede the end-of-turn protocol, which must remain the final block.
    parts.push(NARRATION_DIRECTIVE);
    parts.push(SHARED_CONTEXT_DIRECTIVE);
    parts.push(END_OF_TURN_DIRECTIVE);
  }
  return parts.join('\n\n');
}
