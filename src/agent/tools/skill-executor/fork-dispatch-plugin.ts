/**
 * Forked dispatch for plugin SKILL.md skills (`context: fork`).
 *
 * Extracted from `fork-dispatch.ts` (#363 / ceiling split): the
 * `executePluginSkill` path. The registry-skill path lives in
 * `fork-dispatch-registry.ts`; the shared run/teardown driver lives in
 * `fork-dispatch-runner.ts`.
 *
 * @module agent/tools/skill-executor/fork-dispatch-plugin
 */

import type { ToolCall, ToolResult } from '../types.js';
import type { AgentConfig } from '../../types/config-types.js';
import { applyParentCredentialFallback } from '../child-credential.js';
import { resolveChildModel, defaultTierModelFallback } from '../../subagent/resolve-child-model.js';
import { resolveCredentialForModel } from '../../auth/credential-resolver.js';
import { buildForkedChildConfig, type JournalParentHolder } from './fork-child-config.js';
import { buildSkillForkManager } from './fork-dispatch-registry.js';
import { runForkedSkillToResult, skillForkModelFallback } from './fork-dispatch-runner.js';
import { substituteSkillArgs } from './load-mode.js';
import type { SkillExecutorInternals } from './types.js';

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
