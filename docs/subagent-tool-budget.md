# The subagent tool-round budget preamble

Reference for `src/agent/subagent/budget-preamble.ts` — the module that
discloses a forked child's tool-use-round cap to the child itself.

This document carries the `History:`-class material (root cause, incident
record, decision log) that the long-comment convention in `AFK.md` keeps out
of the source. The rounds-vs-calls invariant and the fork-site contract stay
inline in the code as `Invariant:` / `Contract:` blocks.

## What the budget is

The cap meter is tool-use ROUNDS, not tool CALLS. A round is one assistant
turn that requests tools, so a turn issuing five parallel calls costs 1
round, not 5 — `providers/anthropic-direct/loop/tool-round.ts` and
`providers/openai-compatible/query.ts` both increment once per round, after
dispatching the whole batch. A child that batches independent calls into one
reply therefore buys roughly 10x the evidence per unit of budget compared
with one that calls tools one at a time.

## Why the child was never told

Until this module existed, nothing told the child any of that. The only
budget text that ever reached the model was `WIND_DOWN_NOTE`
(`providers/shared/tool-loop-cap.ts`), appended on the FINAL round — after
the budget was already spent, too late to change how the child paced itself.
The per-round `round 7/50` label produced by `formatRoundLabel` goes out on a
progress `ProviderEvent` consumed by terminal/UI renderers, and never enters
model history. The model that is actually doing the pacing never sees it.

So children paced blind: they averaged 1.6–3.0 tool calls per round, and
burned the full round budget (50, by default) on the evidentiary equivalent
of about 50 individual tool calls' worth of work — an order of magnitude
short of what the same round budget could buy if batched.

## The measured cost

296 of 4,671 forks capped (6.34%), $990 in a single telemetry window, with
the cap rate climbing week over week. That measurement is what motivated
writing this module rather than leaving the gap in place.

## Why injection happens at the provider-neutral fork site

This module is deliberately provider-agnostic and is applied at exactly ONE
site — `SubagentManager.forkSubagent`, the sole path to a child
`AgentSession`. Injecting here rather than inside a provider is what keeps
the two providers from drifting apart on this behavior.

The repo has already been burned once by exactly that failure: for a while,
`openai-compatible` shipped without the graceful wind-down that
`anthropic-direct` had already gotten, because the wind-down logic lived
inside the anthropic-direct provider instead of at a shared, provider-neutral
site. Every provider must render `systemPrompt` to function at all, so
injecting the budget preamble into `systemPrompt` at the fork site means no
provider has to separately cooperate, remember, or re-implement anything for
this to work — the same structural fix as the shared wind-down note.

## Where the block lands in the assembled prompt

`injectToolBudgetPreamble` appends the preamble block after any
caller-supplied `config.systemPrompt`, so within the fork's OWN prompt
literal the block sits last — operational trailer rather than mission,
keeping the child's actual instructions at top salience.

That is "last" only relative to the caller-supplied prompt, not last in the
prompt actually sent to the model. The fork's `config.systemPrompt` becomes
the `userSystem` argument to `assembleSystemPrompt`
(`providers/anthropic-direct/query/system-prompt.ts`, mirrored by the
equivalent assembly in `providers/openai-compatible/index.ts`), which places
`userSystem` at position 2 of 6 in the final prompt — after `toolBase`, and
before `memoryPrompt`, `hotMemory`, the `# Environment` fragment, and the
skill `manifest`. All of those later sections are appended AFTER the budget
preamble in what the model actually receives.

## Continuing a capped child

Hitting the cap no longer forces a restart from a summary. A capped (or
otherwise incomplete) result carries a `[continuation: chain_id=…]` line.
The parent can pass that id as `continuation_chain_id` to start a fresh child
from the capped child's full conversation, with a new round allowance. A
chain-wide aggregate budget (`AFK_SUBAGENT_CONTINUATION_MAX_ROUNDS`, default
150) and a continuation count (`AFK_SUBAGENT_CONTINUATION_MAX_CONTINUATIONS`,
default 3) bound the total. See
[`subagent-continuation.md`](subagent-continuation.md).

## Open gaps

- The runtime still has no non-convergence detector. The preamble's closing
  sentence ("If new evidence has stopped changing your conclusion, stop
  gathering and answer now.") is a prose stand-in for that missing
  mechanism, not a substitute with the same reliability — nothing today
  actually terminates a child whose queries keep varying while its
  conclusion stops changing.
- Post-merge, watch a metric pair, not a single number: the cap rate (forks
  hitting `tool_use_loop_capped`) should fall, but answer completeness must
  not fall with it. A drop in cap rate that comes from children truncating
  their investigation early to stay "under budget" would be a regression
  wearing the shape of an improvement.

## Mid-turn context relief for child sessions

Child agents run their entire task as a single provider turn, so the
turn-boundary auto-compaction that fires between turns never applies to them.
On a 131,072-token model, two implementation children hit the 95%
context-pressure guard after 88 and 113 tool calls and were forced into the
wind-down with half-finished work.

To address this, both the openai-compatible and anthropic-direct providers add
a child-only mid-turn relief pass that fires in the tool loop on each round,
after results are committed to the journal and before any inter-round steering
is injected.

**What triggers it.** When a forked child's projected context (last-round
footprint plus appended bytes divided by 3) crosses a configurable relief
threshold (default 80 percent of the effective provider-route limit), old tool
results that are 2 KB or larger, excluding the 4 most recent, are cleared in
place and replaced with compact placeholder text. The journal records the edit.
If nothing qualifies, the pass is a no-op. The tool loop then continues
normally to the next model round with the reduced history.

The limit is the model's context window from `contextLimitFor`. For Claude
models that is the full window (1,000,000 tokens at the time of writing), not
the 200,000-token working budget that turn-boundary auto-compaction applies to
top-level sessions. Relief on a Claude child therefore fires at about 800,000
tokens: it is a safety net against the provider's hard limit, not a cost
control. On a small-window model, such as a 131,072-token local model, it
fires at about 105,000 tokens and is expected to run routinely on long tasks.

**Scope.** Child-only. Every forked child qualifies on both providers,
including skill and compose forks. Top-level sessions are never affected.

**Provider difference.** The openai-compatible path retains a separate 95%
wind-down guard (`windDownForContextPressure`) that fires above the relief
mark and forces a graceful final-synthesis round. The anthropic-direct path has
no such guard: if relief cannot keep the projected context below the model
limit, the next `messages.create` call will fail with an HTTP 400 from the
provider, the same as before this feature existed.

**What the child sees.** Cleared tool results appear as a one-line placeholder
noting that the content was compacted; the tool name and tool_use_id are
preserved so the message pairing stays valid. The child's own next assistant
message sees the reduced history.

**Configuration.** `AFK_CONTEXT_RELIEF_PCT` (default 80, valid 1 to 99). Set
to `0`, `off`, `false`, or `no` to disable. Setting it at or above
`AFK_CONTEXT_GUARD_PCT` (default 95) means the guard fires before relief can
on the openai-compatible path, so choose a value clearly below the guard
threshold.

**Idempotence.** Already-cleared results are skipped by
`microcompactToolResults`, so repeated passes are safe. If relief stops
reclaiming enough to prevent the projection from climbing to 95% (openai) or
the raw model limit (anthropic), the respective failure path applies.
