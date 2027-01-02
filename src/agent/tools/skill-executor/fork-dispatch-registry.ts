/**
 * Forked dispatch for registry skills (`context: fork`).
 *
 * Extracted from `fork-dispatch.ts` (#363 / ceiling split): the
 * `executeForkedRegistrySkill` path and its private `buildSkillForkManager`
 * factory. The plugin-SKILL.md path lives in `fork-dispatch-plugin.ts`; the
 * shared run/teardown driver lives in `fork-dispatch-runner.ts`.
 *
 * @module agent/tools/skill-executor/fork-dispatch-registry
 */

import { endpointKeysOpt } from '../../auth/endpoint-keys.js';
import { withSkillIdentity } from './fork-identity.js';
import type { SkillIdentity } from '../../types/skill-identity.js';
import { SubagentManager } from '../../subagent.js';
import { resolveChildManagerReadRoots } from '../../subagent-read-scope.js';
import type { ToolCall, ToolResult } from '../types.js';
import type { AgentConfig } from '../../types/config-types.js';
import { DEFAULT_READ_ONLY_SKILLS } from '../nesting.js';
import { applyParentCredentialFallback } from '../child-credential.js';
import { resolveChildModel, defaultTierModelFallback } from '../../subagent/resolve-child-model.js';
import { resolveCredentialForModel } from '../../auth/credential-resolver.js';
import { getCurrentSink } from '../../_lib/skill-sink-channel.js';
import { loadSkillPrompts } from '../../../skills/_lib/prompt-loader.js';
import { buildForkedChildConfig, type JournalParentHolder } from './fork-child-config.js';
import { runForkedSkillToResult, skillForkModelFallback } from './fork-dispatch-runner.js';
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
 * fork-wiring implementation detail of this file and `fork-dispatch-plugin.ts`.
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
export function buildSkillForkManager(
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
    ...endpointKeysOpt(ctx.resolveApiKeyForModel),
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
