/**
 * Forked execution strategies for the `skill` tool.
 *
 * Extracted verbatim from `SkillExecutor` (#363): the two forked dispatch
 * paths — `executeForkedRegistrySkill` (registry skill with `context: fork`)
 * and `executePluginSkill` (plugin SKILL.md with `context: fork`) — plus
 * their shared fork → run → teardown driver `runForkedSkillToResult`. Free
 * functions receive {@link SkillExecutorInternals} in place of `this` —
 * read-only by contract. Permission wiring lives in `fork-child-config.ts`;
 * `$ARGUMENT` substitution comes from `load-mode.ts`.
 *
 * @module agent/tools/skill-executor/fork-dispatch
 */

import { withSkillIdentity } from './fork-identity.js';
import type { SkillIdentity } from '../../types/skill-identity.js';
import { SubagentManager } from '../../subagent.js';
import { resolveChildManagerReadRoots } from '../../subagent-read-scope.js';
import { appendInjectContext } from '../subagent/inject-context.js';
import type { ToolCall, ToolResult } from '../types.js';
import type { AgentConfig } from '../../types/config-types.js';
import { DEFAULT_READ_ONLY_SKILLS } from '../nesting.js';
import { applyParentCredentialFallback } from '../child-credential.js';
import { resolveChildModel, defaultTierModelFallback } from '../../subagent/resolve-child-model.js';
import type { ForkSubagentOptions } from '../../subagent/fork-types.js';
import { resolveCredentialForModel } from '../../auth/credential-resolver.js';
import { getCurrentSink } from '../../_lib/skill-sink-channel.js';
import { loadSkillPrompts } from '../../../skills/_lib/prompt-loader.js';
import { debugLog } from '../../../utils/debug.js';
import { buildForkedChildConfig, type JournalParentHolder } from './fork-child-config.js';
import { renderForkOutcome, renderGroundStateForkOutcome } from './fork-result.js';
import { observeShipFork } from './ship-preflight-shadow.js';
import { substituteSkillArgs } from './load-mode.js';
import type { SkillExecutorInternals } from './types.js';
import { errorMessage } from '../../../utils/errors.js';

/**
 * Build the per-call `SubagentManager` that forks a skill sub-agent. The two
 * forked-skill paths (`executeForkedRegistrySkill` + `executePluginSkill`)
 * construct byte-identical managers EXCEPT for the per-child-model credential
 * (`apiKey`) and the model it was resolved for (`parentModel`) — everything
 * else (baseUrl / traceWriter / surface / cwd optional spreads, progressSink,
 * and the read-scope computation) is shared, so it lives here as the single
 * source of truth. Module-private by design (not exported): the manager is a
 * fork-wiring implementation detail of this file.
 *
 * The load-bearing per-field rationale:
 * - Trace origin (#469): thread `ctx.surface` so `forkSubagent` fills the skill
 *   subagent's `config.surface` (subagent.ts parentSurface fill); without it the
 *   fork's session_init records origin:'unknown' instead of cli/telegram/daemon.
 * - Read-scope inheritance (#547): the fork's read scope ⊇ the parent session's,
 *   mirroring the `agent` tool. `childReadRoots` seeds parentReadRoots from the
 *   session scope + this fork's cwd; forkSubagent folds in the worktree main
 *   root. Without it the fork narrowed to cwd whenever the parent was read-open /
 *   `/allow-dir`-widened. Writes stay confined to the worktree.
 * - Worktree isolation: cwd forwarding is what anchors the skill subagent's
 *   bash/grep/file tools to the worktree; without it every `/diagnose`, `/mint`,
 *   etc. runs its first-tier subagents against the host repo.
 * - Workspace READ channel: `workspaceStore` must be threaded HERE, not just on
 *   the root manager, because this path does NOT use the root manager — it
 *   constructs its own. Every `context: 'fork'` skill (the bundled plugins:
 *   `/diagnose`, `/review`, `/spec`, `/ground-state`) forks through this
 *   function, so omitting the store left them able to publish but blind to
 *   sibling findings, exactly the asymmetry the root-manager fix closed for the
 *   `agent` tool. See SkillExecutorContext.workspaceStore.
 */
function buildSkillForkManager(
  internals: SkillExecutorInternals,
  perPath: {
    apiKey: string | undefined;
    // The model `apiKey` was resolved for — the provider source of truth for
    // the fork-time credential fallback (see SubagentManager.parentProvider).
    parentModel: string;
    parentAbortSignal: AbortSignal;
    callId: string;
    identity: SkillIdentity;
  },
): SubagentManager {
  const { ctx, currentCwd } = internals;
  const childReadRoots = resolveChildManagerReadRoots(ctx.getReadScopeInputs?.(), currentCwd);
  return new SubagentManager({
    parentAbortSignal: perPath.parentAbortSignal,
    ...(ctx.onSubagentSucceeded !== undefined ? { onSubagentSucceeded: ctx.onSubagentSucceeded } : {}),
    // #2844: pair the credential with its source model atomically.
    ...(perPath.apiKey !== undefined
      ? { parentCredential: { key: perPath.apiKey, sourceModel: perPath.parentModel } }
      : {}),
    // #652 coercion substitute: the session's real model, not the key's source model.
    ...(ctx.defaultModel !== undefined ? { sessionModel: ctx.defaultModel } : {}),
    ...(ctx.baseUrl !== undefined ? { baseUrl: ctx.baseUrl } : {}),
    ...(ctx.traceWriter !== undefined ? { traceWriter: ctx.traceWriter } : {}),
    ...(ctx.surface !== undefined ? { surface: ctx.surface } : {}),
    progressSink: withSkillIdentity(getCurrentSink(), perPath.callId, perPath.identity),
    ...(currentCwd !== undefined ? { cwd: currentCwd } : {}),
    ...(childReadRoots !== undefined ? { parentReadRoots: childReadRoots } : {}),
    ...(ctx.workspaceStore !== undefined ? { workspaceStore: ctx.workspaceStore } : {}),
    ...(ctx.parentRootSessionId !== undefined ? { parentRootSessionId: ctx.parentRootSessionId } : {}),
    ...(ctx.hookRegistry !== undefined ? { hookRegistry: ctx.hookRegistry } : {}),
    // #3961: propagate root's billing-stream registry so depth-2+ abandoned
    // streams surface in rootManager.getPendingChildBillingStreams() at shutdown.
    ...(ctx.parentBillingStreams !== undefined ? { parentBillingStreams: ctx.parentBillingStreams } : {}),
  });
}

export async function executeForkedRegistrySkill(
  internals: SkillExecutorInternals,
  skill: {
    name: string;
    description?: string;
    context?: 'inline' | 'fork' | 'load';
    model?: string;
    readOnly?: boolean;
  },
  args: string | undefined,
  call: ToolCall,
): Promise<ToolResult> {
  const { ctx } = internals;
  if (call.signal.aborted) {
    return { content: 'Skill call aborted', isError: true };
  }

  // A skill is enforced read-only when its frontmatter declares it OR its
  // name is in DEFAULT_READ_ONLY_SKILLS (keying on name protects any copy of
  // the SKILL.md). Threaded into buildForkedChildConfig below.
  const readOnly = skill.readOnly === true || DEFAULT_READ_ONLY_SKILLS.has(skill.name);

  // Load prompts from the skill's directory
  let systemPrompt: string | undefined;
  try {
    const prompts = loadSkillPrompts(skill.name);
    systemPrompt = prompts['system.md'];
    if (!systemPrompt) {
      return {
        content: `Skill "${skill.name}" has context: "fork" but no prompts/system.md found`,
        isError: true,
      };
    }
  } catch (err) {
    const message = errorMessage(err);
    return { content: `Failed to load skill prompts: ${message}`, isError: true };
  }

  // Resolve the skill child's model first so we can derive the correct
  // credential for this specific child. The resolver is now available
  // directly from the agent layer (resolveCredentialForModel), so no
  // injection is required. `ctx.resolveApiKeyForModel` acts as an
  // optional override for callers that need a custom strategy (e.g. tests).
  const skillChildResolved = resolveChildModel({
    callSiteModel: skill.model,
    defaultSubagentModel: ctx.defaultSubagentModel,
    defaultModel: ctx.defaultModel,
  }, { withSource: true });
  const skillChildModel = skillChildResolved.model;
  const skillChildApiKey = applyParentCredentialFallback({
    childModel: skillChildModel,
    resolved: ctx.resolveApiKeyForModel
      ? ctx.resolveApiKeyForModel(skillChildModel)
      : resolveCredentialForModel(skillChildModel),
    parentApiKey: ctx.apiKey,
  });

  // Fork manager (shared construction — see buildSkillForkManager for the
  // #469 surface / #547 read-scope / worktree-cwd rationale). This path differs
  // from executePluginSkill only in the per-child-model credential + its model.
  const manager = buildSkillForkManager(internals, {
    apiKey: skillChildApiKey,
    parentModel: skillChildModel,
    callId: call.id,
    identity: { name: skill.name, ...(skill.description ? { purpose: skill.description } : {}), ...(args ? { arguments: args } : {}) },
    parentAbortSignal: call.signal,
  });

  // Thread traceWriter into the child's AgentConfig so its tool_use, hook,
  // and lifecycle events emit into the parent's trace. Without this,
  // SubagentManager.forkSubagent's emitSubagentLifecycle no-ops (it reads
  // options.config.traceWriter, not the manager's).
  const journalView: JournalParentHolder = {};
  const skillBaseConfig = {
      model: skillChildModel,
      systemPrompt,
      // Invariant: skill-dispatch sub-agents must not inherit the
      // SLASH_COMMAND_ROUTING_PROMPT paragraph. They receive a "Run the
      // <name> skill" directive with no <command-name> tag, so the routing
      // instruction (which keys off that tag) would push them to ask
      // "which skill?" instead of engaging with their SKILL.md body.
      isSkillDispatch: true,
      // Suppresses this skill's own entry in the child's manifest — without it
      // the fork can read its own catalogue entry and re-dispatch itself.
      // Uses the registry key (skill.name), which may be namespaced like
      // `user:<name>` or `project:<name>`. Both the exact key and bare-name
      // variants are safely excluded: skill-bridge's collectSkillEntries
      // filter matches `e.name === exclude || e.name.endsWith(':<exclude>'),
      // so a bare excludeName catches all namespaced aliases and vice-versa.
      skillDispatchName: skill.name,
      ...(ctx.traceWriter !== undefined ? { traceWriter: ctx.traceWriter } : {}),
    } as AgentConfig;
  const { childConfig, childManager } = buildForkedChildConfig(
    internals,
    skillBaseConfig,
    call.signal,
    readOnly,
    undefined,
    journalView,
  );

  // Fork → run → teardown skeleton is shared with executePluginSkill via
  // runForkedSkillToResult (the setup above — model/credential resolution,
  // buildForkedChildConfig — is what differs between the two paths).
  return runForkedSkillToResult(internals, {
    manager,
    childManager,
    childConfig,
    journalView,
    label: skill.name,
    idPrefix: `skill-fork-${skill.name}`,
    parentId: call.id,
    args,
    modelFallback: skillForkModelFallback(
      defaultTierModelFallback(skillChildResolved, ctx.defaultModel),
      (m) => buildForkedChildConfig(internals, { ...skillBaseConfig, model: m }, call.signal, readOnly, undefined, journalView).childConfig.provider,
    ),
    noOutputError: 'Forked skill failed with no output',
    errorPrefix: 'Forked skill execution error',
  });
}

export async function executePluginSkill(
  internals: SkillExecutorInternals,
  skillName: string,
  body: string,
  pluginPath: string,
  args: string | undefined,
  call: ToolCall,
  // Read-only enforcement flag, computed at the call site from the plugin
  // body's `readOnly` frontmatter OR DEFAULT_READ_ONLY_SKILLS membership.
  readOnly = false,
  allowedTools?: string[],
  // Per-skill model override from the SKILL.md `model:` frontmatter field.
  // Threaded from `pluginSkill.model` at the call site (skill-executor.ts).
  model?: string,
  description?: string,
): Promise<ToolResult> {
  const { ctx } = internals;
  if (call.signal.aborted) {
    return { content: 'Skill call aborted', isError: true };
  }

  // Resolve the plugin skill child's model first (same resolver pattern as
  // executeForkedRegistrySkill) so we can derive the correct credential.
  // The resolver is now available directly from the agent layer
  // (resolveCredentialForModel), so no injection is required.
  //
  // The SKILL.md `model:` override (`model`) wins over the session defaults —
  // mirroring the registry fork path (executeForkedRegistrySkill:72
  // `skill.model ?? ...`). Without the leading `model ??` term a plugin skill
  // pinned to e.g. `model: opus` was silently downgraded to the session
  // default subagent model.
  const pluginChildResolved = resolveChildModel({
    callSiteModel: model,
    defaultSubagentModel: ctx.defaultSubagentModel,
    defaultModel: ctx.defaultModel,
  }, { withSource: true });
  const pluginChildModel = pluginChildResolved.model;
  const pluginChildApiKey = applyParentCredentialFallback({
    childModel: pluginChildModel,
    resolved: ctx.resolveApiKeyForModel
      ? ctx.resolveApiKeyForModel(pluginChildModel)
      : resolveCredentialForModel(pluginChildModel),
    parentApiKey: ctx.apiKey,
  });

  // Fork manager (shared construction — see buildSkillForkManager). Same
  // #469 surface / #547 read-scope / worktree-cwd wiring as
  // executeForkedRegistrySkill; differs only in the credential + its model.
  const manager = buildSkillForkManager(internals, {
    apiKey: pluginChildApiKey,
    parentModel: pluginChildModel,
    callId: call.id,
    identity: { name: skillName, ...(description ? { purpose: description } : {}), ...(args ? { arguments: args } : {}) },
    parentAbortSignal: call.signal,
  });

  // PLUGIN_ROOT is injected here so shell commands in the plugin SKILL.md
  // body — e.g. `python3 "${PLUGIN_ROOT}/scripts/foo.py"` — resolve to the
  // plugin's actual install path. The plugin's own Phase-1 fallback
  // (`${PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}`) means Claude Code keeps
  // working unchanged; AFK wins because it sets PLUGIN_ROOT directly.
  //
  // traceWriter on childConfig is what makes the fork visible in the
  // witness trace — SubagentManager.forkSubagent reads it off
  // options.config, not off the manager. Mirror in executeForkedRegistrySkill.
  const baseAgentConfig: AgentConfig = {
    model: pluginChildModel,
    // Invariant: $ARGUMENT/$ARGUMENTS placeholders in the SKILL.md body are
    // substituted with the caller-supplied args before the fork is configured,
    // matching slash-command semantics SKILL.md authors expect.
    systemPrompt: substituteSkillArgs(body, args),
    env: { PLUGIN_ROOT: pluginPath },
    // Invariant: skill-dispatch sub-agents must not inherit the
    // SLASH_COMMAND_ROUTING_PROMPT paragraph. They receive a "Run the <name>
    // skill" directive with no <command-name> tag, so the routing instruction
    // (which keys off that tag) would push them to ask "which skill?" instead
    // of engaging with their SKILL.md body.
    isSkillDispatch: true,
    // Suppresses this skill's own entry in the child's manifest — without it
    // the fork can read its own catalogue entry and re-dispatch itself.
    // Uses the bare skillName (the lookup key, not a namespaced registry key).
    // Safe: skill-bridge's suffix match (`endsWith(':<name>')`) ensures the
    // bare name also excludes any `user:<name>` / `project:<name>` aliases.
    skillDispatchName: skillName,
    ...(ctx.traceWriter !== undefined ? { traceWriter: ctx.traceWriter } : {}),
  } as AgentConfig;

  // Invariant (single source of truth): allowedTools is threaded into
  // buildForkedChildConfig so the factory-built provider keeps
  // subagentExecutor / skillExecutor / readOnlyMemory / readOnlyBash intact
  // while applying the correct effective allowlist. No post-fork provider
  // override — buildForkedChildConfig is the only place permissions are set.
  const journalView: JournalParentHolder = {};
  const { childConfig, childManager } = buildForkedChildConfig(
    internals,
    baseAgentConfig,
    call.signal,
    readOnly,
    allowedTools,
    journalView,
  );

  // Fork → run → teardown skeleton is shared with executeForkedRegistrySkill
  // via runForkedSkillToResult (the setup above — model/credential
  // resolution, PLUGIN_ROOT + $ARGUMENT substitution — is plugin-specific).
  return runForkedSkillToResult(internals, {
    manager,
    childManager,
    childConfig,
    journalView,
    label: skillName,
    idPrefix: `skill-${skillName}`,
    parentId: call.id,
    args,
    modelFallback: skillForkModelFallback(
      defaultTierModelFallback(pluginChildResolved, ctx.defaultModel),
      (m) => buildForkedChildConfig(internals, { ...baseAgentConfig, model: m }, call.signal, readOnly, allowedTools, journalView).childConfig.provider,
    ),
    noOutputError: 'Plugin skill failed with no output',
    errorPrefix: 'Plugin skill execution error',
  });
}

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
function skillForkModelFallback(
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
