/**
 * Child provider builders with a restricted surface: read-only recon, compose
 * nodes, `tools:`-restricted skills, and read-only phases.
 *
 * Invariant: these are security boundaries, and they differ in which
 * restrictions they set. Do not normalise them as a cleanup: changing what one
 * sets changes what that child may do, so it needs its own reviewed change.
 * `nesting.builder-options.test.ts` pins the exact options of each.
 *
 * Import these through `./nesting.js`, which re-exports them.
 *
 * @module agent/tools/nesting.restricted-providers
 */

import type { ModelProvider } from '../provider.js';
import type { AgentModelInput, CanUseTool } from '../types.js';
import type { WorkspaceStore } from '../workspace/workspace-store.js';
import { READ_ONLY_PHASE_TOOLS } from '../tool-category.js';
import { CHILD_ALLOWED_TOOLS, COMPOSE_LEAF_STRIPPED_TOOLS, RECON_ALLOWED_TOOLS } from './nesting.allowlists.js';
import { buildRoutedChildProvider } from './nesting.route-provider.js';

/**
 * Build a provider for a READ-ONLY skill's forked child when the normal
 * factory path is NOT available — i.e. when `childProviderFactory` is unset or
 * the nesting depth cap was hit (the branch in
 * {@link SkillExecutor.buildForkedChildConfig} that returns early without a
 * factory-built provider). In that fallback the child would otherwise inherit
 * the bare provider singleton — with the full write surface and no bash gate —
 * silently defeating read-only enforcement.
 *
 * This helper builds a minimal provider with:
 *   - `permissions.allowedTools = allowedTools ?? RECON_ALLOWED_TOOLS`
 *     (no write_file/edit_file — the caller passes the read-only-intersected
 *     `tools:` allowlist so the child is never granted tools the SKILL.md never
 *     declared; falls back to the full RECON set when the skill declares no
 *     `tools:`)
 *   - `readOnlyBash: true` (dispatcher blocks mutating bash)
 *   - `readOnlyMemory: true` (read-only recon: no memory_update / procedure_write)
 *   - `readOnlyState: true` (children cannot write to the state store)
 *   - NO `subagentExecutor` / `skillExecutor` — at the depth cap the child
 *     cannot fan out further anyway, so `agent`/`skill` would be dead schema.
 *
 * Routed by `providerForModel(model)` exactly like
 * {@link createChildProviderFactory} and {@link buildPhaseRestrictedProvider}.
 */
export function buildReadOnlyReconProvider(
  model: AgentModelInput | undefined,
  // Endpoint for an OpenAI-routed child. Mirrors createChildProviderFactory's
  // openaiBaseUrl: without it, a read-only recon child at the depth cap builds
  // an OpenAICompatibleProvider with no baseURL and POSTs to api.openai.com
  // (defense-in-depth with openai-compatible/base-url.ts's query-time fallback).
  openaiBaseUrl?: string,
  // Effective read-only allowlist. When the read-only skill declared a `tools:`
  // list, the caller passes its intersection with RECON_ALLOWED_TOOLS here so
  // the depth-cap child is restricted to the declared subset — NOT the full
  // RECON superset (issue #499, finding 2: least-privilege). Undefined → the
  // full RECON set (a read-only skill with no `tools:` declaration). Every
  // value is already a subset of RECON, so readOnlyBash/readOnlyMemory below
  // still hold regardless of what is passed.
  allowedTools?: readonly string[],
  // Fork context's workspace store (#4073). RECON_ALLOWED_TOOLS grants
  // workspace_publish / workspace_query on purpose, but a provider only
  // advertises and handles them when it holds a store, so without this the
  // grant was dead at the depth cap. The allowlist stays the authority: a
  // store never grants a tool the allowlist omits (see grantsTool). Undefined
  // when workspace is disabled (AFK_WORKSPACE_DISABLED).
  workspaceStore?: WorkspaceStore,
  // Surface approval gate (nesting.can-use-tool.ts); runs after the allowlist.
  canUseTool?: CanUseTool,
  // When true, every workspace_publish entry from this provider receives the
  // ground-state unverified prefix (#5013 item 4). Must only be set for
  // ground-state forks — NOT for every read-only skill. The caller
  // (applyCapPathProvider) derives this from skillDispatchName === 'ground-state'.
  isGroundState = false,
): ModelProvider {
  // Materialize the allowlist per call so test/runtime mutation of the shared
  // array doesn't bleed across siblings (mirrors buildPhaseRestrictedProvider).
  const permissions = { allowedTools: [...(allowedTools ?? RECON_ALLOWED_TOOLS)] };
  return buildRoutedChildProvider(model, {
    permissions,
    readOnlyBash: true,
    readOnlyMemory: true,
    blockDestructiveGit: true,
    ...(isGroundState ? { isGroundStateSession: true } : {}),
    ...(workspaceStore !== undefined ? { workspaceStore } : {}),
    ...(canUseTool !== undefined ? { canUseTool } : {}),
  }, openaiBaseUrl);
}

/**
 * Build a provider for a compose DAG node that carries the workspace store
 * (so nodes can call `workspace_publish` / `workspace_query`) but deliberately
 * omits `subagentExecutor` and `skillExecutor`.
 *
 * Safety invariant: compose nodes are task-worker leaves. Granting them
 * `subagentExecutor` / `skillExecutor` would let them spawn nested DAGs or
 * invoke skills, leading to unbounded recursive fan-out. This function is the
 * ONLY approved path for seeding a workspace-aware provider onto compose nodes;
 * `childProviderFactory` (which bundles both executors) must never be used for
 * this purpose.
 *
 * Tool surface: `CHILD_ALLOWED_TOOLS` minus `COMPOSE_LEAF_STRIPPED_TOOLS` —
 * `compose` is already absent from `CHILD_ALLOWED_TOOLS`, and `agent`/`skill`
 * are stripped via `COMPOSE_LEAF_STRIPPED_TOOLS` (compose nodes are leaves and
 * have no `subagentExecutor`/`skillExecutor` to back those tools).
 *
 * @param model      Effective model for this node. Drives provider routing so
 *                   OpenAI-routed nodes get `OpenAICompatibleProvider`,
 *                   Grok-routed nodes get `XaiProvider`, and Anthropic-routed
 *                   nodes get `AnthropicDirectProvider`.
 * @param workspaceStore  Parent session's workspace store, shared with every node.
 * @param opts            Optional per-node configuration:
 *   - `openaiBaseUrl`  Local-shim endpoint (e.g. mlx_lm / vLLM). Forwarded
 *                      as `baseURL` when the node routes to `openai-compatible`.
 *   - `readOnlyBash`   When `true`, the node's dispatcher blocks mutating bash
 *                      commands (named agents declaring `bashReadOnly`, e.g.
 *                      git-investigator). `true | undefined` — never `false`.
 *   - `canUseTool`     Named-agent allowlist callback for this node.
 *
 * Invariant: `canUseTool` / `readOnlyBash` MUST arrive here, at construction.
 * A preset `AgentConfig.provider` is queried directly (provider-lifecycle.ts),
 * and both providers read these only from constructor options — a callback
 * left on the fork config alone never reaches the dispatcher and fails open.
 * `workspaceStore` is undefined on the AFK_WORKSPACE_DISABLED fallback.
 *
 * Routing: mirrors `resolveProvider()` in providers/index.ts — xAI/Grok
 * models (`grok-*`) route to `XaiProvider` (which composes
 * `OpenAICompatibleProvider` internally), not to `AnthropicDirectProvider`.
 * Without this branch a node declared with `model: 'grok-3'` would silently
 * POST to api.anthropic.com and receive a 400/404, bypassing auth and tool
 * restrictions that only land on the correctly-routed provider constructor.
 * `subagentExecutor` / `skillExecutor` are intentionally absent — compose
 * nodes are leaves and must not spawn nested DAGs or invoke skills.
 */
export interface BuildComposeNodeProviderOpts {
  openaiBaseUrl?: string;
  /** `true` blocks mutating bash for read-only named agents (e.g. git-investigator). */
  readOnlyBash?: true;
  canUseTool?: CanUseTool;
  /**
   * Static string allowlist that mirrors what `canUseTool` enforces at
   * runtime.  When present, `permissions.allowedTools` is set to the
   * intersection of `CHILD_ALLOWED_TOOLS` and this list so that `toolDefs`
   * (the schema surface advertised to the model) exactly matches the enforced
   * surface — closing the drift that caused the 'Unknown tool' error to list
   * blocked tools (issue #3580).
   *
   * Must be present whenever `canUseTool` is set.  When absent (inherit-all
   * named agents and unnamed nodes), `permissions.allowedTools` stays as the
   * full `CHILD_ALLOWED_TOOLS` list.
   *
   * Seam for #3579: executor-backed tools (`agent`, `skill`, `compose`) that
   * the sibling PR strips from compose-leaf allowlists should be removed from
   * this array before it reaches here, not from `canUseTool` (async/opaque).
   */
  namedAgentAllowedTools?: string[];
}

export function buildComposeNodeProvider(
  model: AgentModelInput | undefined,
  workspaceStore: WorkspaceStore | undefined,
  opts: BuildComposeNodeProviderOpts = {},
): ModelProvider {
  const { openaiBaseUrl, readOnlyBash, canUseTool, namedAgentAllowedTools } = opts;
  // Effective tool surface: when the named agent declares an allowlist, use
  // the intersection of CHILD_ALLOWED_TOOLS and that list so that toolDefs
  // (the per-turn schema sent to the model) matches the canUseTool enforcement
  // gate exactly.  Without this intersection the model sees the full
  // CHILD_ALLOWED_TOOLS surface in the API schema, calls a blocked tool, and
  // gets a confusing denial — and the 'Unknown tool' suggestion list leaks the
  // same blocked names (issue #3580).
  // When namedAgentAllowedTools is absent (inherit-all agents, unnamed nodes),
  // fall back to the full CHILD_ALLOWED_TOOLS list unchanged.
  const leafTools = CHILD_ALLOWED_TOOLS.filter((t) => !COMPOSE_LEAF_STRIPPED_TOOLS.has(t));
  const effectiveAllowedTools =
    namedAgentAllowedTools !== undefined
      ? leafTools.filter((t) => namedAgentAllowedTools.includes(t))
      : leafTools;
  // Materialize the allowlist per call so runtime array mutations don't bleed
  // across sibling nodes (mirrors buildPhaseRestrictedProvider / buildReadOnlyReconProvider).
  const common = {
    permissions: { allowedTools: effectiveAllowedTools },
    readOnlyMemory: true,
    blockDestructiveGit: true as const,
    ...(workspaceStore !== undefined ? { workspaceStore } : {}),
    ...(readOnlyBash === true ? { readOnlyBash: true } : {}),
    ...(canUseTool !== undefined ? { canUseTool } : {}),
  };
  // Routing, including the xAI branch grok-* nodes depend on, lives in
  // buildRoutedChildProvider.
  // No subagentExecutor / skillExecutor — compose nodes are leaves.
  return buildRoutedChildProvider(model, common, openaiBaseUrl);
}

/**
 * Phase roles for forked subagents in orchestration skills (e.g. mint).
 *
 * - `'read-only'`: dispatcher rejects any tool not in `READ_ONLY_PHASE_TOOLS`.
 *   Used for plan-only phases (spec, research, plan) that must not mutate the
 *   repo before user approval.
 * - `'read-write'`: no enforcement; default behavior.
 *
 * Type lives here (not in `subagent.ts`) so the dispatcher and the
 * fork-time helper share the same authoritative source.
 */
export type PhaseRole = 'read-only' | 'read-write';

/**
 * Build a provider whose `permissions.allowedTools` is restricted to the
 * explicit `allowedTools` list parsed from a plugin SKILL.md `tools:` field.
 *
 * Invariant: this is the ONLY path that connects a SKILL.md `tools:` frontmatter
 * list to the dispatcher's permission gate. Setting `AgentConfig.tools.allowedTools`
 * directly is NOT equivalent — that field is read only by `emitSubagentLifecycle`
 * for telemetry and does not reach the dispatcher.
 *
 * @see {@link buildPhaseRestrictedProvider} for the analogous read-only-phase path.
 * @see `SkillExecutor.executePluginSkill` for the caller wiring.
 */
export function buildSkillRestrictedProvider(
  allowedTools: string[],
  model: AgentModelInput | undefined,
  readOnlyBash = false,
  // Endpoint for an OpenAI-routed child — see buildReadOnlyReconProvider. Trailing
  // optional so existing positional callers are unaffected.
  openaiBaseUrl?: string,
  // Item 4 (PR #1986): when present, the workspace store is threaded into the
  // provider so agents whose declared allowlist includes workspace_publish /
  // workspace_query retain access even when their tool surface is restricted.
  // Contract (#4073): callers pass the fork context's store unconditionally.
  // The allowedTools list is the authority — a store on a provider whose
  // allowlist omits the workspace tools grants nothing (permissions drive both
  // schemas and the dispatcher gate; grantsTool reports false). Trailing
  // optional so all existing positional callers are unaffected.
  workspaceStore?: WorkspaceStore,
  // Surface approval gate (nesting.can-use-tool.ts); runs after the allowlist.
  canUseTool?: CanUseTool,
): ModelProvider {
  // Materialise once per fork so runtime array mutations don't bleed across siblings.
  const permissions = { allowedTools: [...allowedTools] };
  // readOnlyBash: forwarded when the restricted surface additionally gates
  // mutating shell (named agents with `bash: read-only`, cage cap paths).
  // Default false preserves the original skill-tools call sites unchanged.
  return buildRoutedChildProvider(model, {
    permissions,
    ...(readOnlyBash ? { readOnlyBash: true } : {}),
    ...(workspaceStore !== undefined ? { workspaceStore } : {}),
    ...(canUseTool !== undefined ? { canUseTool } : {}),
  }, openaiBaseUrl);
}

/**
 * Build a provider whose `permissions.allowedTools` is restricted to
 * `READ_ONLY_PHASE_TOOLS`. Routed by model through
 * {@link buildRoutedChildProvider}. Every provider threads `permissions` through to
 * its per-query `SessionToolDispatcher`, which enforces the allowlist at
 * `dispatcher.ts:348` via `checkToolPermission`.
 *
 * Invariant: this is the ONLY path that connects a phase role to the
 * dispatcher's permission gate. Setting `AgentConfig.tools.allowedTools`
 * directly is NOT equivalent — that field is read only by
 * `emitSubagentLifecycle` for telemetry (`subagent.ts:380-382`) and does
 * not reach the dispatcher.
 *
 * @see {@link READ_ONLY_PHASE_TOOLS} for the allowed-tool set.
 * @see `SubagentManager.forkSubagent` for the caller wiring.
 */
export function buildPhaseRestrictedProvider(
  // Parameter kept for forward-compat: future phase roles (e.g.
  // 'read-only-with-network', 'read-only-no-memory') will pass distinct
  // values here. The `_` prefix silences `noUnusedParameters` until then.
  _role: 'read-only',
  model: AgentModelInput | undefined,
  // Fork context's workspace store (#4073). READ_ONLY_PHASE_TOOLS lists
  // workspace_publish / workspace_query deliberately (the workspace is
  // ephemeral per root session), but the provider only advertises and handles
  // them when it holds a store. Undefined when workspace is disabled.
  workspaceStore?: WorkspaceStore,
  // The fork config's `canUseTool` (e.g. a surface approval gate). A prebuilt
  // provider ignores `config.canUseTool`, so it must arrive here; runs after
  // the phase allowlist. Absent => options unchanged.
  canUseTool?: CanUseTool,
): ModelProvider {
  // The allowlist is materialized once per fork so any test or runtime
  // mutation of the array doesn't bleed across sibling subagents.
  const permissions = { allowedTools: [...READ_ONLY_PHASE_TOOLS] };
  // No endpoint is forwarded: unlike its siblings, this builder takes none.
  return buildRoutedChildProvider(model, {
    permissions,
    ...(workspaceStore !== undefined ? { workspaceStore } : {}),
    ...(canUseTool !== undefined ? { canUseTool } : {}),
  }, undefined);
}
