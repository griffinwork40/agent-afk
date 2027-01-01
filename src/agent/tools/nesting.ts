/**
 * Shared nesting constants and factories for Agent + Skill tool child sessions.
 *
 * Extracted here to avoid circular imports between subagent-executor and
 * skill-executor and to de-duplicate the identical factory lambdas that were
 * copy-pasted across chat.ts, bootstrap.ts, and telegram.ts.
 *
 * @module agent/tools/nesting
 */

import { env } from '../../config/env.js';
import { resolveDelegationProfile } from '../../config/delegation-profiles.js';
import type { IAgentSession } from '../types.js';
import type { ModelProvider } from '../provider.js';
import type { AgentModelInput, CanUseTool } from '../types.js';
import type { Surface } from '../awareness/types.js';
import type { ReadScopeInputs } from '../subagent-read-scope.js';
import type { JournalParent } from '../subagent/fork-types.js';
import { AnthropicDirectProvider } from '../providers/anthropic-direct/index.js';
import { OpenAICompatibleProvider } from '../providers/openai-compatible/index.js';
import { XaiProvider, type XaiProviderOptions } from '../providers/xai/index.js';
import { resolveXaiConstructionAuthMode } from '../providers/xai/force-mode.js';
import { normalizeProviderId } from '../providers/provider-id.js';
import type { WorkspaceStore } from '../workspace/workspace-store.js';
import { WORKSPACE_CHILD_TOOL_NAMES } from '../workspace/index.js';
import { providerForModel, type ProviderId } from '../providers/index.js';
import { BUILTIN_TOOL_NAMES } from './schemas.js';
import { AWARENESS_TOOL_NAMES } from '../awareness/index.js';
import { READ_ONLY_PHASE_TOOLS } from '../tool-category.js';
import { SkillExecutor } from './skill-executor.js';
import type { SubagentExecutor } from './subagent-executor.js';
import type { TraceSink } from '../trace/index.js';
import type { BackgroundAgentRegistry } from '../background-registry.js';
import type { AgentRegistry } from '../agents/types.js';
import type { SdkPluginConfig } from '../types/sdk-types.js';
import type { HookRegistry } from '../hooks.js';
import { attachChildGate, childGateOpt, type ChildGateArgs, type ChildGateOptions } from './nesting.can-use-tool.js';

const isXaiRoute = (route: ProviderId): route is 'xai' | 'xai-oauth' => route === 'xai' || route === 'xai-oauth';

/** xAI child provider. Honours an AFK_PROVIDER auth pin, as `resolveProvider` does for a parent. */
function xaiChildProvider(route: 'xai' | 'xai-oauth', opts: XaiProviderOptions): XaiProvider {
  const pin = normalizeProviderId(env.AFK_PROVIDER);
  const authMode = resolveXaiConstructionAuthMode(route, pin === 'xai' || pin === 'xai-oauth');
  return new XaiProvider({ ...opts, ...(authMode !== undefined ? { authMode } : {}) });
}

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

/** Minimal session stub for child executors that only need an abort signal. */
export function createStubParentSession(
  signal: AbortSignal,
): Pick<IAgentSession, 'sessionId' | 'getInputStreamRef' | 'abortSignal'> {
  return {
    sessionId: undefined,
    getInputStreamRef: () => ({ pushUserMessage: () => {} }),
    abortSignal: signal,
  };
}

// 'compose' is intentionally excluded from child allowed tools. Compose nodes
// are task workers — if they could use the compose tool they could spawn nested
// DAGs, leading to unbounded fan-out and recursive orchestration. Do NOT add
// 'compose' here without a depth-limit mechanism similar to DEFAULT_MAX_NESTING_DEPTH.
//
// Awareness tools (`get_runtime_state`) are critical for children — the tool's
// description explicitly invites callers to use it "when uncertain about your
// current nesting depth". Source of truth: `agent/awareness/tool.ts`.
//
// 'memory_search' is included because READ_ONLY_PHASE_TOOLS (src/agent/tool-category.ts:175)
// — the most restricted role in the system (mint's spec/research/plan phases) — already trusts
// it ("read-only by construction"). Excluding memory_search for general sub-agents while
// allowing it in the more restricted role is incoherent.
//
// 'memory_update' is NOW included so sub-agents can persist non-volatile findings (target:
// "fact") across sessions. Writing to target:"hot" (HOT.md, injected into every future
// session's system prompt) is the only dangerous write — its blast radius is too large for
// unsupervised children. That specific call is blocked at runtime by the
// `createChildMemoryHotBlockHook` PreToolUse hook registered in default-hook-registry.ts, so
// the schema can be present without opening the hot-write path.
//
// 'procedure_write' is deliberately NOT included: there is no analogous safe subset — a
// procedure is either written or not. Per-skill opt-in remains the intended route.
//
// desktop_* tools are deliberately excluded (integration-risk I1): desktop tools
// drive the pointer and keyboard of the host machine. A forked child that can call
// desktop_screenshot shares the same physical display as its parent and any other
// sibling — there is no per-child isolation. Any delegation of desktop capability
// must be explicit and single-owner. The host-wide exclusive ownership lock (Tranche 2)
// will enforce the single-owner invariant; for now, exclusion from children is the
// conservative safe default. `desktop_*` tools start with 'desktop_' and are
// identified by that prefix so future input tools are excluded automatically.
export const CHILD_ALLOWED_TOOLS = [
  ...BUILTIN_TOOL_NAMES.filter((t) => !t.startsWith('desktop_')),
  ...AWARENESS_TOOL_NAMES,
  'memory_search',
  'memory_update',
  ...WORKSPACE_CHILD_TOOL_NAMES,
  'agent',
  'skill',
  'state_get',
  'state_query',
];

// Recon allowlist for a READ-ONLY skill's forked child. This is the tool half
// of read-only-skill enforcement (the bash half is the dispatcher's
// `readOnlyBash` gate). A read-only skill (e.g. `ground-state`) is pure
// pre-flight reconnaissance: it reads files, greps, lists, scrapes, recalls
// memory, runs read-only bash (git status/log/diff for dirty-tree detection),
// and fans out surveyors via `agent`/`skill`. It must NOT mutate the repo — so
// `write_file` and `edit_file` are excluded entirely, and `bash` is admitted
// only behind the mutating-command guard.
//
// Excluded vs CHILD_ALLOWED_TOOLS: write_file, edit_file (file mutation),
// config_set (mutates ~/.afk/config — config_get IS included for recon reads),
// send_telegram (side-effecting notification), browser_* (stateful automation
// that can submit forms / mutate remote state),
// ask_question (operator-prompt tool with no recon role), and
// all schedule tools (create/list/get_history/cancel — scheduling is a
// mutation of daemon state). `bash` IS included (read-only recon needs it) and
// is gated by classifyBashCommand in the dispatcher. `agent`/`skill` ARE
// included so the surveyor fan-out the SKILL.md prescribes still works.
//
// `workspace_publish` IS included for the same reason READ_ONLY_PHASE_TOOLS
// (tool-category.ts) admits it: the shared workspace is EPHEMERAL per-root-session
// in-memory state, closed with the session — unlike memory_update, nothing it
// records survives the run or reaches disk. A recon skill's whole job is
// gathering findings for the surveyors it fans out, so denying the publish would
// leave its `agent`/`skill` children unable to see what it already discovered
// while the tool still appeared in their schema (provider-schemas.ts registers it
// for every session). Read-only means "does not mutate the repo", not "cannot
// talk to its own siblings".
export const RECON_ALLOWED_TOOLS: readonly string[] = [
  'read_file',
  'glob',
  'grep',
  'list_directory',
  // config_get is a masked read of ~/.afk/config — recon may inspect config but
  // config_set (write) is deliberately excluded, mirroring READ_ONLY_PHASE_TOOLS.
  'config_get',
  'bash',
  'web_scrape',
  ...AWARENESS_TOOL_NAMES,
  'memory_search',
  // Ephemeral per-session workspace publish + query — see this block's header note.
  // workspace_subscribe excluded: recon children have no SubagentHandle delivery buffer.
  'workspace_publish',
  'workspace_query',
  'agent',
  'skill',
  // State store reads — read-only by construction, no repo mutation.
  // Same rationale as memory_search inclusion above.
  'state_get', 'state_query',
  'artifact_get', 'artifact_list', 'artifact_read',
];

// Skills treated as read-only by NAME, independent of their SKILL.md
// frontmatter. Keying on name (not just the `read-only:` frontmatter flag)
// protects users running ANY copy of the SKILL.md — including a bundled or
// vendored copy whose frontmatter has not been (or cannot be) edited. A skill
// is enforced read-only when `frontmatter.readOnly === true` OR its name is in
// this set. Initially contains only `ground-state` (the proven offender: it
// made 22 edit_file + 27 bash calls in one session despite "never edits files"
// prose). Add a name here only for skills that are genuinely read-only recon.
export const DEFAULT_READ_ONLY_SKILLS: ReadonlySet<string> = new Set(['ground-state']);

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
      // Bash gate (read-only skill child). Forwarded into BOTH provider
      // constructors so the per-query dispatcher blocks mutating shell commands.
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
      ...childGateOpt(opts.childCanUseTool, origin), // surface approval gate (nesting.can-use-tool.ts)
    };
    const route = providerForModel(typeof model === 'string' ? model : undefined);
    if (route === 'openai-compatible') {
      return new OpenAICompatibleProvider({
        ...providerOpts,
        ...(opts.openaiBaseUrl !== undefined ? { baseURL: opts.openaiBaseUrl } : {}),
        ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
      });
    }
    // Invariant: a Grok child's config carries the xAI key, so every builder here
    // needs this branch; the Anthropic default would send that key to Anthropic.
    if (isXaiRoute(route)) return xaiChildProvider(route, { ...providerOpts, ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}) });
    // Child sessions may call memory_search AND memory_update (target:"fact").
    // Writing to target:"hot" (HOT.md, injected into every future session's system
    // prompt) is rejected structurally by guardChildHotWrites (keyed on readOnlyState,
    // no hook registry required); createChildMemoryHotBlockHook is a first-party backstop.
    return new AnthropicDirectProvider({
      ...providerOpts,
      ...(opts.workspaceStore !== undefined ? { workspaceStore: opts.workspaceStore } : {}),
    });
  }, opts.childCanUseTool);
}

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
  const route = providerForModel(typeof model === 'string' ? model : undefined);
  const store = { ...(workspaceStore !== undefined ? { workspaceStore } : {}), ...(canUseTool !== undefined ? { canUseTool } : {}) };
  if (route === 'openai-compatible') {
    return new OpenAICompatibleProvider({
      permissions,
      readOnlyBash: true,
      readOnlyMemory: true,
      blockDestructiveGit: true,
      ...(isGroundState ? { isGroundStateSession: true } : {}),
      ...(openaiBaseUrl !== undefined ? { baseURL: openaiBaseUrl } : {}),
      ...store,
    });
  }
  const reconOpts = { permissions, readOnlyBash: true, readOnlyMemory: true, blockDestructiveGit: true, ...(isGroundState ? { isGroundStateSession: true } : {}), ...store };
  return isXaiRoute(route) ? xaiChildProvider(route, reconOpts) : new AnthropicDirectProvider(reconOpts);
}

/**
 * Executor-backed tools a compose node can never run: buildComposeNodeProvider
 * omits subagentExecutor/skillExecutor (leaf invariant below), so these are
 * removed from every compose node's tool surface, named or not (#3579).
 * `compose` itself is not in CHILD_ALLOWED_TOOLS, so it needs no entry.
 */
export const COMPOSE_LEAF_STRIPPED_TOOLS: ReadonlySet<string> = new Set(['agent', 'skill']);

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
  const route = providerForModel(typeof model === 'string' ? model : undefined);
  if (route === 'openai-compatible') {
    return new OpenAICompatibleProvider({
      ...common,
      ...(openaiBaseUrl !== undefined ? { baseURL: openaiBaseUrl } : {}),
    });
  }
  // xAI/Grok models route to XaiProvider, which wraps OpenAICompatibleProvider
  // for the Chat Completions wire path while adding xAI-specific auth logic.
  // Without this branch, grok-* nodes silently fall through to AnthropicDirectProvider,
  // misrouting requests to api.anthropic.com and bypassing restrictions.
  // No subagentExecutor / skillExecutor — compose nodes are leaves.
  if (isXaiRoute(route)) return xaiChildProvider(route, common);
  return new AnthropicDirectProvider(common);
}

/**
 * Build a depth-aware factory that produces a {@link SkillExecutor} for a
 * grandchild session at the given `depth`. Closes over `childProviderFactory`
 * so the grandchild itself can fan out further. The factory references itself
 * recursively so any depth in the chain — skill→skill→skill — gets the same
 * nesting wiring. Without propagation, skill grandchildren silently fall back
 * to the bare provider (no `agent`/`skill` tools).
 *
 * `defaultSubagentModel` threads the resolved policy through every depth so
 * nested SkillExecutors inherit it rather than falling back independently.
 *
 * Invariant: this parameter closes the "subagent model falls back to
 * Anthropic sonnet under an OpenAI-routed parent" leak. The canonical
 * resolution chain lives in `resolveChildModel()`
 * (src/agent/subagent/resolve-child-model.ts); `defaultSubagentModel` is
 * now a REQUIRED field on every executor context interface, so TypeScript
 * catches a missing wire at compile time. Threading the resolved value
 * here keeps every depth on the parent's provider. Explicit
 * `agent.model` / SKILL.md `model:` still win — this only governs the
 * no-model-specified default.
 */
export function createChildSkillExecutorFactory(
  defaultModel: AgentModelInput,
  apiKey: string | undefined,
  childProviderFactory: (args: ChildProviderFactoryArgs) => ModelProvider,
  baseUrl?: string,
  traceWriter?: TraceSink,
  backgroundRegistry?: BackgroundAgentRegistry,
  cwd?: string,
  resolveApiKeyForModel?: (model: string) => string | undefined,
  surface?: Surface,
  defaultSubagentModel?: AgentModelInput,
  agentRegistry?: AgentRegistry,
  // OpenAI-compatible endpoint, propagated to every depth so a nested skill
  // child's restricted/depth-cap provider builders point at the configured
  // endpoint. Trailing optional — legacy positional callers stay valid.
  openaiBaseUrl?: string,
  // xAI endpoint propagated to skill-forked agent descendants.
  xaiBaseUrl?: string,
  // Shared workspace store, propagated to every depth so a nested SkillExecutor's
  // own fork managers (fork-dispatch.ts / fork-child-config.ts) carry it too.
  // Without it the workspace READ channel stopped at depth 1: a skill dispatched
  // BY a skill got a store-less executor, so its forks lost the sibling-findings
  // preamble even though the depth-0 wiring was correct — the same shape as the
  // cwd / traceWriter / defaultSubagentModel propagation leaks documented above.
  // Trailing optional so legacy positional callers stay valid.
  workspaceStore?: WorkspaceStore,
  // Tree-wide delegation budget threaded from root. Trailing optional.
  delegationBudget?: import('./delegation-budget.js').DelegationBudget,
  // Executor-tree scope (#3442), threaded to every depth via the recursive
  // `factory` (and to agent-tool children, which inherit this factory):
  // pluginConfigs defined => sole plugin source ([] => none); skillAllowlist =>
  // exact-name skill gate; hookRegistry => reaches the nested executors' fork
  // managers, whose stub parents carry none. Trailing optional; undefined =>
  // byte-identical to before.
  pluginConfigs?: SdkPluginConfig[],
  skillAllowlist?: readonly string[],
  hookRegistry?: HookRegistry,
  onSubagentSucceeded?: import('../subagent/fork-types.js').SubagentManagerOptions['onSubagentSucceeded'],
  // #3961: shared billing-stream registry owned by the root manager. Trailing optional
  // so all existing positional callers remain valid.
  parentBillingStreams?: Set<Promise<void>>,
  // #5597: mutable ref so /subagent-model updates propagate to nested skill
  // children at depth ≥ 2 without rebuilding the factory. When present, wins
  // over the plain `defaultSubagentModel` param captured at bootstrap time.
  // Trailing optional — all existing positional callers remain valid.
  defaultSubagentModelRef?: { current: AgentModelInput | undefined },
): (
  depth: number,
  maxDepth: number,
  signal: AbortSignal,
  inheritedCwd?: string,
  inheritedReadScope?: ReadScopeInputs,
  skillDispatchName?: string,
  journalParent?: JournalParent,
  rootSessionId?: string,
  callerAllowedTools?: string[],
  isolatedWorktreePath?: string,
) => SkillExecutor {
  const factory: (
    depth: number,
    maxDepth: number,
    signal: AbortSignal,
    inheritedCwd?: string,
    inheritedReadScope?: ReadScopeInputs,
    skillDispatchName?: string,
    journalParent?: JournalParent,
    rootSessionId?: string,
    // L4-02 (#5546): caller's effective allowlist — threaded into the nested
    // SkillExecutor so `ctx.allowedTools` is populated and
    // `buildForkedChildConfig` intersects skill tool lists with it.
    callerAllowedTools?: string[],
    isolatedWorktreePath?: string,
  ) => SkillExecutor = (depth, maxDepth, signal, inheritedCwd, inheritedReadScope, skillDispatchName, journalParent, rootSessionId, callerAllowedTools, isolatedWorktreePath) => {
    // Invariant: the closure-captured `cwd` is frozen at bootstrap. For
    // born-named `afk -w` worktrees it is `undefined` (the worktree is
    // created on turn 1 via worktree-autoname, after bootstrap). A later
    // `setCwd` re-anchors the live SkillExecutor / SubagentExecutor but
    // NOT this closure. The `inheritedCwd` parameter (passed by the
    // depth-1 caller) carries the live value so grandchild SkillExecutors
    // anchor to the worktree, not the host's process.cwd().
    const effectiveCwd = inheritedCwd ?? cwd;
    // Journal view AND session id are read LAZILY: the forking child's journal
    // and id are backfilled only after its fork returns (subagent-executor /
    // fork-dispatch). The live id gives nested skill forks a real
    // `parentSessionId`, without which child-attribution drops them (#2442).
    const stub = createStubParentSession(signal);
    return new SkillExecutor({
      parentSession: journalParent === undefined
        ? stub
        : {
            ...stub,
            get sessionId() { return journalParent.sessionId; },
            get messageJournal() { return journalParent.messageJournal; },
          },
      // Root (depth-0) session id (#2442): the nested executor's skill forks
      // and their `agent` grandchildren credit artifacts to the root record.
      ...(rootSessionId !== undefined ? { parentRootSessionId: rootSessionId } : {}),
      defaultModel,
      ...(onSubagentSucceeded !== undefined ? { onSubagentSucceeded } : {}),
      // Resolved default-subagent policy threaded through every depth so a
      // nested skill child (and the SubagentExecutor it builds) defaults to the
      // parent's provider rather than the Anthropic `sonnet` literal. Falls
      // back to 'sonnet' when the caller omits the arg (legacy/test callers).
      defaultSubagentModel: defaultSubagentModelRef?.current ?? defaultSubagentModel ?? 'sonnet',
      apiKey,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      // Endpoint threads through every depth (factory closes over openaiBaseUrl,
      // so the recursive childSkillExecutorFactory below carries it too).
      ...(openaiBaseUrl !== undefined ? { openaiBaseUrl } : {}),
      ...(xaiBaseUrl !== undefined ? { xaiBaseUrl } : {}),
      depth,
      maxDepth,
      childProviderFactory,
      childSkillExecutorFactory: factory,
      // Trace writer propagates through every depth so grandchild skill forks
      // remain visible. Optional so non-traced call sites (tests, telegram,
      // threads) keep working.
      ...(traceWriter !== undefined ? { traceWriter } : {}),
      // Invariant: background-mode dispatch requires the registry on every
      // SkillExecutor in the nesting chain too, not just the root. A
      // grandchild plugin-skill subagent calling `agent` with
      // `mode:"background"` reaches the registry through SkillExecutor →
      // buildForkedChildConfig → SubagentExecutor.ctx.backgroundRegistry.
      // Optional: chat/threads/telegram surfaces deliberately omit it.
      ...(backgroundRegistry !== undefined ? { backgroundRegistry } : {}),
      // Worktree isolation: forward cwd through every depth so a
      // grandchild SkillExecutor's per-call SubagentManager (and its
      // recursive SubagentExecutor's childManager) all anchor to the
      // worktree. Mirrors traceWriter / backgroundRegistry propagation.
      // Without this, a depth ≥ 2 skill dispatch silently loses worktree
      // isolation even though the depth-0 wiring was correct.
      //
      // Invariant: prefer `inheritedCwd` (passed by the depth-1 caller's
      // live `this.currentCwd`) over the closure-captured `cwd`. The
      // closure value is frozen at bootstrap; for born-named `afk -w`
      // worktrees it is `undefined` and a later `setCwd` re-anchors the
      // live executors but NOT this closure. The `inheritedCwd` parameter
      // (threaded from skill-executor.ts:652 / subagent-executor.ts:850)
      // carries the live value so grandchild SkillExecutors anchor to the
      // worktree, not the host's process.cwd().
      ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      // Per-model credential resolver: propagates so every depth in the
      // skill chain resolves credentials by child model rather than the
      // pre-captured parent apiKey. Optional — backward compat fallback to
      // apiKey when absent.
      ...(resolveApiKeyForModel !== undefined ? { resolveApiKeyForModel } : {}),
      // Surface propagates through every depth so grandchild SkillExecutor
      // routing-decision rows carry the correct origin/actor. Mirrors how
      // SubagentExecutor threads surface into its recursive child executor
      // (subagent-executor.ts:626).
      ...(surface !== undefined ? { surface } : {}),
      // Named-agent registry propagates so nested skill children can
      // dispatch `agent_type`-named sub-agents at any depth.
      ...(agentRegistry !== undefined ? { agentRegistry } : {}),
      // Read-scope inheritance (#547): the depth-1 caller
      // (fork-child-config.ts / child-config.ts) passes THIS skill child's
      // inherited read scope so its own skill forks (great-grandchildren)
      // inherit ⊇ it, not the frozen bootstrap session scope. Unlike the
      // top-level SkillExecutors (wired directly to the root manager's
      // getReadScopeInputs), grandchild executors have no manager reference —
      // the scope is threaded through this factory param instead. Frozen at
      // call time via a closure, mirroring how `inheritedCwd` overrides the
      // stale closure `cwd`.
      ...(inheritedReadScope !== undefined
        ? { getReadScopeInputs: () => inheritedReadScope }
        : {}),
      // Workspace READ channel: propagates through every depth so this nested
      // executor's own fork managers seed the sibling-findings preamble. Mirrors
      // the traceWriter / cwd propagation above; see this factory's parameter.
      ...(workspaceStore !== undefined ? { workspaceStore } : {}),
      ...(delegationBudget !== undefined ? { delegationBudget } : {}),
      ...(pluginConfigs !== undefined ? { pluginConfigs } : {}),
      ...(skillAllowlist !== undefined ? { skillAllowlist } : {}),
      ...(hookRegistry !== undefined ? { hookRegistry } : {}),
      // Fix A (#skill-recursion): execution guard fires when grandchild calls same skill.
      ...(skillDispatchName !== undefined ? { skillDispatchName } : {}),
      // #3961: propagate root's billing-stream registry so depth-2+ abandoned streams
      // from skill-fork managers surface in rootManager.getPendingChildBillingStreams().
      ...(parentBillingStreams !== undefined ? { parentBillingStreams } : {}),
      // L4-02 (#5546): caller's effective allowlist. Without this, ctx.allowedTools
      // is always undefined in nested SkillExecutors and the three-branch intersection
      // in buildForkedChildConfig falls through — a restricted agent can fork a skill
      // whose tool list exceeds its own cage.
      ...(callerAllowedTools !== undefined ? { allowedTools: callerAllowedTools } : {}),
      ...(isolatedWorktreePath !== undefined ? { isolatedWorktreePath } : {}),
    });
  };
  return factory;
}

/**
 * Phase roles for forked subagents in orchestration skills (e.g. mint).
 *
 * - `'read-only'`: dispatcher rejects any tool not in `READ_ONLY_PHASE_TOOLS`.
 *   Used for plan-only phases (spec, research, plan) that must not mutate the
 *   repo before user approval.
 * - `'read-write'`: no enforcement; default behavior.
 *
 * Type lives in `nesting.ts` (not `subagent.ts`) so the dispatcher and the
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
  const gate = canUseTool !== undefined ? { canUseTool } : {};
  const route = providerForModel(typeof model === 'string' ? model : undefined);
  // readOnlyBash: forwarded when the restricted surface additionally gates
  // mutating shell (named agents with `bash: read-only`, cage cap paths).
  // Default false preserves the original skill-tools call sites unchanged.
  if (route === 'openai-compatible') {
    return new OpenAICompatibleProvider({
      permissions,
      ...(readOnlyBash ? { readOnlyBash: true } : {}),
      ...(openaiBaseUrl !== undefined ? { baseURL: openaiBaseUrl } : {}),
      ...(workspaceStore !== undefined ? { workspaceStore } : {}),
      ...gate,
    });
  }
  const restrictedOpts = {
    permissions,
    ...(readOnlyBash ? { readOnlyBash: true } : {}),
    ...(workspaceStore !== undefined ? { workspaceStore } : {}),
    ...gate,
  };
  return isXaiRoute(route) ? xaiChildProvider(route, restrictedOpts) : new AnthropicDirectProvider(restrictedOpts);
}

/**
 * Build a provider whose `permissions.allowedTools` is restricted to
 * `READ_ONLY_PHASE_TOOLS`. Routed by model: OpenAI-compatible models get an
 * `OpenAICompatibleProvider`; everything else falls back to
 * `AnthropicDirectProvider`. Both providers thread `permissions` through to
 * their per-query `SessionToolDispatcher`, which enforces the allowlist at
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
  const route = providerForModel(typeof model === 'string' ? model : undefined);
  const store = { ...(workspaceStore !== undefined ? { workspaceStore } : {}), ...(canUseTool !== undefined ? { canUseTool } : {}) };
  if (route === 'openai-compatible') {
    return new OpenAICompatibleProvider({ permissions, ...store });
  }
  if (isXaiRoute(route)) return xaiChildProvider(route, { permissions, ...store });
  // 'anthropic' and any other fallback route here. Mirrors the
  // resolveProvider() default to keep the read-only path consistent with
  // the unrestricted path.
  return new AnthropicDirectProvider({ permissions, ...store });
}
