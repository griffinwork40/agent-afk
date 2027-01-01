/**
 * Shared nesting constants and factories for Agent + Skill tool child sessions.
 *
 * Extracted here to avoid circular imports between subagent-executor and
 * skill-executor and to de-duplicate the identical factory lambdas that were
 * copy-pasted across chat.ts, bootstrap.ts, and telegram.ts.
 *
 * Split by concern into `nesting.*.ts` siblings. This file keeps the depth
 * settings and the unrestricted child factory, and re-exports the rest, so it
 * is the import path for all of it.
 *
 * @module agent/tools/nesting
 */

import { env } from '../../config/env.js';
import { resolveDelegationProfile } from '../../config/delegation-profiles.js';
import type { ModelProvider } from '../provider.js';
import type { AgentModelInput } from '../types.js';
import type { WorkspaceStore } from '../workspace/workspace-store.js';
import type { SkillExecutor } from './skill-executor.js';
import type { SubagentExecutor } from './subagent-executor.js';
import { CHILD_ALLOWED_TOOLS } from './nesting.allowlists.js';
import { attachChildGate, childGateOpt, type ChildGateArgs, type ChildGateOptions } from './nesting.can-use-tool.js';
import { buildRoutedChildProvider } from './nesting.route-provider.js';

export {
  CHILD_ALLOWED_TOOLS,
  COMPOSE_LEAF_STRIPPED_TOOLS,
  DEFAULT_READ_ONLY_SKILLS,
  RECON_ALLOWED_TOOLS,
} from './nesting.allowlists.js';
export {
  buildComposeNodeProvider,
  buildPhaseRestrictedProvider,
  buildReadOnlyReconProvider,
  buildSkillRestrictedProvider,
  type BuildComposeNodeProviderOpts,
  type PhaseRole,
} from './nesting.restricted-providers.js';
export { createStubParentSession } from './nesting.stub-session.js';
export { createChildSkillExecutorFactory } from './nesting.skill-factory.js';

export const DEFAULT_MAX_NESTING_DEPTH = 3;

/**
 * Upper bound accepted from `AFK_MAX_NESTING_DEPTH`.
 *
 * Invariant: depth is a fan-out EXPONENT, not a linear budget — a width-N wave
 * repeated at depth D reaches on the order of N^D concurrent children, all
 * sharing one provider rate limit. The cap is what keeps a typo (`30` for `3`)
 * from turning a single dispatch into a 429 cascade that kills the whole tree.
 * Anything above 4 is already unadvisable; 6 is the hard refusal point.
 */
export const MAX_NESTING_DEPTH_CEILING = 6;

/**
 * Resolve the default nesting-depth cap from `AFK_MAX_NESTING_DEPTH`.
 *
 * Mirrors {@link resolveSubagentTimeoutMs} (src/agent/subagent/constants.ts):
 * returns the parsed value when it is a finite integer within
 * `[0, MAX_NESTING_DEPTH_CEILING]`. `0` is the explicit escape hatch that
 * disables nested delegation entirely — the `agent`, `skill`, AND `compose`
 * tools all refuse at depth 0. Unset, empty, unparseable, negative, or
 * above-ceiling input falls back to {@link DEFAULT_MAX_NESTING_DEPTH}.
 *
 * Contract: this resolves the DEFAULT only. An explicit `ctx.maxDepth`
 * (SubagentExecutorContext / SkillExecutorContext) still wins via the `??` at
 * each call site — which is also why children never re-read the environment:
 * the root resolves once and threads the number down through child
 * `AgentConfig.maxDepth` and `childSkillExecutorFactory(depth + 1, maxDepth,…)`,
 * so a mid-process env mutation cannot desynchronise one branch of the tree
 * from another.
 */
export function resolveMaxNestingDepth(): number {
  const raw = env.AFK_MAX_NESTING_DEPTH;
  // Individual env var wins over any profile value.
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isInteger(n) && n >= 0 && n <= MAX_NESTING_DEPTH_CEILING) {
        return n;
      }
      // Parseable but out-of-range (e.g. "7" above the ceiling of 6): the env
      // var was explicitly set to an invalid value, so the profile must NOT win.
      // Return the default immediately rather than falling through.
      return DEFAULT_MAX_NESTING_DEPTH;
    }
    // Unparseable (non-decimal, NaN, etc.): the env var was explicitly set but
    // is not a valid value. Return the default immediately — do NOT fall through
    // to the profile, because "individual env vars always override profile values".
    // A set-but-broken var must win over any profile, same as the out-of-range path above.
    return DEFAULT_MAX_NESTING_DEPTH;
  }
  // Consult the delegation profile when no explicit depth var is set.
  const profile = resolveDelegationProfile(env.AFK_DELEGATION_PROFILE);
  if (profile !== undefined) {
    const profileDepth = profile.maxNestingDepth;
    // Profile values are internally validated at definition time; clamp anyway.
    if (profileDepth >= 0 && profileDepth <= MAX_NESTING_DEPTH_CEILING) {
      return profileDepth;
    }
  }
  return DEFAULT_MAX_NESTING_DEPTH;
}

export interface ChildProviderFactoryArgs extends ChildGateArgs {
  childExecutor: SubagentExecutor;
  childSkillExecutor?: SkillExecutor;
  /**
   * Resolved child model. Drives the provider selection so an OpenAI-routed
   * child (gpt-*, o*, codex-*, HF-style `org/model`) gets an
   * `OpenAICompatibleProvider` instead of inheriting the hardcoded
   * `AnthropicDirectProvider` — which previously caused local-only sessions
   * (e.g. `afk interactive --model gpt-4o`) to silently dispatch every
   * `agent`/`skill` subagent to api.anthropic.com.
   *
   * When undefined, the factory falls back to `AnthropicDirectProvider`
   * (legacy default, preserved for the Anthropic-everywhere path).
   */
  model?: AgentModelInput;
  /**
   * Tool allowlist for the forked child's provider. When set, becomes the
   * child provider's `permissions.allowedTools`. Used to pass
   * {@link RECON_ALLOWED_TOOLS} for a read-only skill's child (stripping
   * `write_file`/`edit_file`). When undefined, defaults to
   * {@link CHILD_ALLOWED_TOOLS} (full write surface — the legacy default).
   */
  allowedTools?: string[];
  /**
   * When true, the child provider's per-query dispatcher blocks mutating
   * `bash` commands. Set together with `allowedTools: RECON_ALLOWED_TOOLS`
   * for a read-only skill's forked child. Defaults to false.
   */
  readOnlyBash?: boolean;
  /**
   * When true, the provider exposes only `state_get` and `state_query`
   * (no `state_put` or `state_delete`). Independent of
   * `readOnlyMemory` so children can write facts to the memory archive while
   * still being denied state-store mutations. Always set for child sessions.
   */
  readOnlyState?: boolean;
  /**
   * Custom tools to register on the child's provider. Threaded from
   * `childConfig.customTools` so tools injected at fork time (e.g.
   * `emit_progress` via `wireProgressEvents`) reach the provider's
   * dispatcher — which is the only read point for custom tool schemas.
   */
  customTools?: import('../tools/custom-tool.js').CustomToolDef[];
  /**
   * Optional workspace_subscribe handler wired by workspace-subscription-wiring.ts.
   * Passed to the child's provider so its per-query dispatcher registers the
   * handler alongside workspace_publish / workspace_query.
   */
  subscribeHandler?: import('../tools/types.js').ToolHandler;
  /**
   * When true, every `workspace_publish` call from this child prepends the
   * ground-state unverified prefix to the stored content (#5013 item 4).
   * Must only be set for ground-state forks — NOT for every read-only skill.
   * Set by fork-child-config.ts when `skillDispatchName === 'ground-state'`.
   */
  isGroundState?: boolean;
}

/**
 * Bootstrap-time options captured by closure into the factory returned by
 * {@link createChildProviderFactory}. Held at factory-construction (not
 * passed per-call) because the values are session-wide and rarely change
 * between sibling dispatches — folding them into closure keeps every
 * call site in the executors free of provider-routing detail.
 */
export interface CreateChildProviderFactoryOptions extends ChildGateOptions {
  /**
   * OpenAI-compatible endpoint URL. Forwarded as `baseURL` when the factory
   * builds an `OpenAICompatibleProvider` for an OpenAI-routed child. Sourced
   * at bootstrap from `cliConfig.openaiBaseUrl` (env `AFK_OPENAI_BASE_URL`)
   * so local-server runs (mlx_lm.server, Ollama, vLLM, llama.cpp,
   * LM Studio) keep hitting their configured shim rather than the default
   * api.openai.com.
   */
  openaiBaseUrl?: string;
  /**
   * Shared workspace store forwarded to child providers so every child
   * session registers the `workspace_publish` tool against the same
   * in-memory store as the parent.
   */
  workspaceStore?: WorkspaceStore;
  /**
   * Override the default destructive-git gate for child sessions. When
   * absent or `true` (the default), all child sessions are blocked from
   * running working-tree-destructive git commands. Pass `false` only for
   * callers that explicitly need to opt out (e.g. integration test harnesses).
   */
  blockDestructiveGit?: boolean;
}

/**
 * Build the factory the executors use to construct provider instances for
 * forked child sessions.
 *
 * Routing: branches on `providerForModel(model)` (passed per-call by the
 * executor) so a gpt-4o-routed child gets `OpenAICompatibleProvider` and a
 * sonnet-routed child gets `AnthropicDirectProvider`. Both providers accept
 * the same `{ permissions, subagentExecutor, skillExecutor }` surface
 * (verified at openai-compatible/index.ts:45-72 vs anthropic-direct).
 *
 * Without this routing the executors would inherit the historic hardcoded
 * `AnthropicDirectProvider`, and an OpenAI-routed parent would silently
 * dispatch every subagent to api.anthropic.com — the bug reported in the
 * "local models (openai) dispatching anthropic-direct subagents" thread.
 */
export function createChildProviderFactory(
  opts: CreateChildProviderFactoryOptions = {},
): (args: ChildProviderFactoryArgs) => ModelProvider {
  // The gate is also registered on the factory itself so depth-cap providers
  // and inline skill handlers can reach it (nesting.can-use-tool.ts).
  return attachChildGate(({ childExecutor, childSkillExecutor, model, allowedTools, readOnlyBash, customTools, subscribeHandler, origin, isGroundState }: ChildProviderFactoryArgs): ModelProvider => {
    const providerOpts = {
      // A read-only skill's child passes `allowedTools: RECON_ALLOWED_TOOLS`
      // (no write_file/edit_file); everyone else gets the full CHILD_ALLOWED_TOOLS.
      permissions: { allowedTools: allowedTools ?? CHILD_ALLOWED_TOOLS },
      subagentExecutor: childExecutor,
      ...(childSkillExecutor !== undefined ? { skillExecutor: childSkillExecutor } : {}),
      // Bash gate (read-only skill child). Forwarded into EVERY provider
      // constructor so the per-query dispatcher blocks mutating shell commands.
      ...(readOnlyBash === true ? { readOnlyBash: true } : {}),
      // Ground-state workspace guard (#5013 item 4): tag workspace_publish entries
      // only when the caller explicitly signals this is a ground-state fork.
      // readOnlyBash is NOT sufficient — it fires for all read-only skills.
      ...(isGroundState === true ? { isGroundStateSession: true } : {}),
      // State gate: children may call memory_update (target:"fact") but must
      // never write to the state store (state_put/cas/delete). Independent of
      // readOnlyMemory so fact writes remain open while state writes stay closed.
      readOnlyState: true as const,
      // Destructive-git gate: ALL child sessions are blocked by default; callers
      // may pass `blockDestructiveGit: false` via opts to opt out explicitly.
      ...(opts.blockDestructiveGit !== false ? { blockDestructiveGit: true as const } : {}),
      ...(subscribeHandler !== undefined ? { subscribeHandler } : {}),
      // Custom tools injected at fork time (e.g. emit_progress). The provider
      // constructor is the only read point — config.customTools is not consulted
      // at query time when a pre-built provider is set.
      ...(customTools !== undefined && customTools.length > 0 ? { customTools } : {}),
      ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
      ...childGateOpt(opts.childCanUseTool, origin), // surface approval gate (nesting.can-use-tool.ts)
    };
    // Child sessions may call memory_search AND memory_update (target:"fact").
    // Writing to target:"hot" (HOT.md, injected into every future session's system
    // prompt) is rejected structurally by guardChildHotWrites (keyed on readOnlyState,
    // no hook registry required); createChildMemoryHotBlockHook is a first-party backstop.
    return buildRoutedChildProvider(model, providerOpts, opts.openaiBaseUrl);
  }, opts.childCanUseTool);
}
