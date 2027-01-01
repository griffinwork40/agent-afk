/**
 * Shared fork → run → teardown driver for forked skill dispatch.
 *
 * Extracted from `fork-dispatch.ts` (#363 / ceiling split): the
 * `runForkedSkillToResult` skeleton and its private `skillForkModelFallback`
 * helper are identical across the two forked-dispatch paths and live here as
 * a single source of truth. The per-path setup (model/credential resolution,
 * `buildForkedChildConfig` arity, plugin `PLUGIN_ROOT` + `$ARGUMENT`
 * substitution) stays in `fork-dispatch-registry.ts` and
 * `fork-dispatch-plugin.ts`.
 *
 * @module agent/tools/skill-executor/fork-dispatch-runner
 */

import { appendInjectContext } from '../subagent/inject-context.js';
import type { ToolResult } from '../types.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { ForkSubagentOptions } from '../../subagent/fork-types.js';
import { SubagentManager } from '../../subagent.js';
import { debugLog } from '../../../utils/debug.js';
import { renderForkOutcome, renderGroundStateForkOutcome } from './fork-result.js';
import { observeShipFork } from './ship-preflight-shadow.js';
import type { JournalParentHolder } from './fork-child-config.js';
import type { SkillExecutorInternals } from './types.js';
import { errorMessage } from '../../../utils/errors.js';

/**
 * Shared fork → run → teardown driver for the two forked-skill dispatch
 * paths (executeForkedRegistrySkill + executePluginSkill). Their SETUP
 * differs (model/credential resolution, buildForkedChildConfig arity, plugin
 * PLUGIN_ROOT + $ARGUMENT substitution) and stays per-caller; the identical
 * run/teardown skeleton lives here so it has one source of truth.
 *
 * Invariant: `handle` is declared OUTSIDE the try so the finally can call
 * `handle.teardown()` — the only path that runs `session.close()` →
 * `dispatchSessionEndOnce()` → `emitClosure()` + `sealTraceWriter()`.
 * `manager.teardownAll()` alone is NOT sufficient: a handle that completed a
 * run has already self-removed from `active` (subagent.ts:340-343,412-414),
 * so without an explicit `handle.teardown()` the child's traceWriter never
 * seals — blinding every closure-event-dependent improve detector.
 *
 * Invariant: in-turn SubagentStop delivery. SubagentStop fires from
 * `handle.teardown()` in the finally, before this resolves, so the stop
 * hook's injectContext (e.g. the shadow-verify nudge) rides THIS skill's
 * tool_result in-turn instead of the deferred queue. The completion
 * ToolResult is hoisted into `toolResult` and the note appended after
 * teardown. Exactly-once: `deferInjectContextToCaller` suppresses the queue
 * push for this stop.
 */
export async function runForkedSkillToResult(
  internals: SkillExecutorInternals,
  params: {
    manager: SubagentManager;
    childManager: SubagentManager | undefined;
    childConfig: AgentConfig;
    /** Backfilled with the fork's own journal (see JournalParentHolder). */
    journalView?: JournalParentHolder;
    label: string;
    idPrefix: string;
    parentId: string;
    args: string | undefined;
    /** Default-tier model fallback (see subagent/handle.model-fallback.ts). */
    modelFallback?: ForkSubagentOptions['modelFallback'];
    noOutputError: string;
    errorPrefix: string;
  },
): Promise<ToolResult> {
  const {
    manager,
    childManager,
    childConfig,
    journalView,
    label,
    idPrefix,
    parentId,
    args,
    modelFallback,
    noOutputError,
    errorPrefix,
  } = params;
  let handle: Awaited<ReturnType<typeof manager.forkSubagent>> | undefined;
  let toolResult: ToolResult | undefined;
  let finishObservation: ReturnType<typeof observeShipFork>;

  // Item 3: charge the delegation budget before forking. Forked skills bypass
  // the agent-tool path (which gained its own budget check in Item 1), so
  // without this gate a skill fork is invisible to the budget counters.
  const { delegationBudget } = internals.ctx;
  let skillBudgetReceipt: import('../delegation-budget.js').SpawnReceipt | undefined;
  if (delegationBudget) {
    const budgetCheck = delegationBudget.canSpawn(internals.ctx.parentSession.sessionId ?? '');
    if (!budgetCheck.allowed) {
      return {
        content: `Skill fork blocked by delegation budget: ${budgetCheck.detail ?? budgetCheck.reason ?? 'budget exceeded'}`,
        isError: true,
      };
    }
    // Admitted: charge the slot synchronously before the first await.
    skillBudgetReceipt = delegationBudget.recordSpawn(internals.ctx.parentSession.sessionId ?? '');
  }

  try {
    // `parentId` (the skill's call.id) anchors the synthesized `Agent(<label>)`
    // entry as a child of THIS skill's tool-lane entry rather than at root.
    // Mirrors `ComposeExecutor` (compose-executor.ts:227-232); paired with
    // `'skill'` in NESTING_TOOLS so the renderer recurses into the children.
    // Intentional: `nestedAgentAllowlist` is NOT forwarded here. Skill forks are
    // not user-defined scoped agents (they carry no `Agent(x)` grant from a type
    // definition), so there is no caller-supplied allowlist to propagate. The
    // executor still enforces any allowlist the skill child's own session carries;
    // omitting it here is correct, not a gap. (#2848)
    handle = await manager.forkSubagent({
      parent: internals.ctx.parentSession,
      config: childConfig,
      yieldEnabled: true, // foreground skill-fork dispatch (#4297 F-C2)
      idPrefix,
      parentId,
      agentType: label,
      ...(modelFallback !== undefined ? { modelFallback } : {}),
    });
    // Nested forks of this skill child journal via ITS journal (forSubagent),
    // and carry ITS id as their parentSessionId (#2442 child-attribution).
    if (journalView !== undefined) {
      journalView.messageJournal = handle.session?.messageJournal;
      journalView.sessionId = handle.id;
    }

    // Invariant: the anchor is ALWAYS sent, args or not. Naming the skill
    // removes the "which skill?" ambiguity a bare "Run the skill." would leave;
    // sending it unconditionally fixes the inverse failure — when args were
    // present the anchor used to be REPLACED by them, so the fork's only
    // instruction was a task brief, which it could satisfy by re-dispatching the
    // very skill it already was (observed on `ground-state`). Args stay verbatim
    // under a labelled delimiter so a SKILL.md body that greps its arguments
    // (e.g. a fork skill whose handler anchors on a keyword like "approved")
    // still matches.
    const anchor = `You are now executing the ${label} skill. Its instructions are in your system prompt. Start the work directly with your tools; do not call the \`skill\` tool for ${label}.`;
    const userMessage =
      args && args.length > 0 ? `${anchor}\n\nSkill arguments:\n${args}` : anchor;
    finishObservation = observeShipFork(internals, label, handle);
    const result = await handle.runToResult(userMessage);
    finishObservation?.(result);
    finishObservation = undefined;

    // Assign (don't return) so the finally can append the in-turn
    // SubagentStop injectContext after teardown. Outcome triage — including
    // preserving partial output off a non-clean terminal status — lives in
    // `fork-result.ts` as a pure function. ground-state results receive a
    // runtime-inserted unverified label on the model-written content (#5013).
    toolResult = label === 'ground-state'
      ? renderGroundStateForkOutcome(result, noOutputError)
      : renderForkOutcome(result, noOutputError);
    return toolResult;
  } catch (err) {
    finishObservation?.();
    const message = errorMessage(err);
    // Item 2: rollback ALL budget counters on fork failure (handle undefined).
    // When handle IS defined the fork succeeded and the child ran — use release()
    // in the finally below.
    if (!handle) {
      skillBudgetReceipt?.rollback();
      skillBudgetReceipt = undefined;
    }
    return { content: `${errorPrefix}: ${message}`, isError: true };
  } finally {
    // Order: per-handle teardown (seals child trace) → child manager (any
    // grandchildren) → outer manager (any siblings that never ran). Guard
    // against `forkSubagent` throwing before assignment (subagent.ts:316-320).
    if (handle) await handle.teardown({ deferInjectContextToCaller: true }).catch(debugLog);
    // In-turn append: only when this run produced a completion ToolResult.
    // The catch path leaves toolResult unset — nothing to append to, note
    // dropped for that stop by design (the error string is the signal;
    // keep-drop confirmed in #392, queue-fallback rejected — rationale in
    // inject-context.ts).
    const injectContext = handle?.getLastStopInjectContext?.();
    appendInjectContext(toolResult, injectContext);
    await childManager?.teardownAll();
    await manager.teardownAll();
    // Item 2: release the concurrent budget slot (fork succeeded, child ran).
    // rollback() was already called in the catch block for fork-failure paths
    // where skillBudgetReceipt was cleared, so this is a no-op there.
    skillBudgetReceipt?.release();
  }
}

/**
 * Attach a provider rebuild to a skill fork's default-tier fallback. The
 * skill child's provider is built for its default model's family by
 * `buildForkedChildConfig`; the fallback model may be another family, so the
 * retry re-runs that SAME builder (same permissions, executors, bash gate,
 * journal view) keyed to the fallback model and takes its provider.
 */
export function skillForkModelFallback(
  fallback: { model: string } | undefined,
  rebuild: (model: string) => AgentConfig['provider'],
): ForkSubagentOptions['modelFallback'] {
  if (fallback === undefined) return undefined;
  return {
    ...fallback,
    buildProvider: (model) => {
      const provider = rebuild(model);
      if (provider === undefined) throw new Error(`model-fallback: no provider rebuilt for "${model}"`);
      return provider;
    },
  };
}
