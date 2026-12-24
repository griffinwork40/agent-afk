/**
 * Shared types for the skill-executor module family.
 *
 * `SkillExecutorContext` is the public wiring surface (re-exported through
 * the `skill-executor.ts` facade so consumer imports never change).
 * `SkillExecutorInternals` is the private deps object the extracted
 * per-strategy modules (`load-mode.ts`, `fork-child-config.ts`,
 * `fork-dispatch.ts`) receive from the `SkillExecutor` class — it exposes
 * exactly the executor state those free functions read (`ctx` +
 * `currentCwd`), keeping the coupling visible at the call site. Mirrors the
 * `BuildChildConfigArgs` seam in `subagent/child-config.ts`.
 *
 * @module agent/tools/skill-executor/types
 */

import type { AgentModelInput, IAgentSession } from '../../types.js';
import type { ModelProvider } from '../../provider.js';
import type { TraceSink } from '../../trace/index.js';
import type { BackgroundAgentRegistry } from '../../background-registry.js';
import type { SdkPluginConfig } from '../../types/sdk-types.js';
import type { HookRegistry } from '../../hooks.js';
import type { ChildProviderFactoryArgs } from '../nesting.js';
import type { Surface } from '../../awareness/types.js';
import type { ReadScopeInputs } from '../../subagent-read-scope.js';
import type { SkillExecutor } from '../skill-executor.js';
import type { JournalParent } from '../../subagent/fork-types.js';

export interface SkillExecutorContext {
  parentSession: Pick<IAgentSession, 'sessionId' | 'getInputStreamRef' | 'abortSignal'> &
    // Optional: a skill orchestrator forked under a parent that exposes its
    // hook registry dispatches SubagentStop (incl. the shadow-verify nudge)
    // back to that parent. See SubagentManager.forkSubagent's parent fallback.
    Partial<Pick<IAgentSession, 'hookRegistry'>> &
    // Optional journal view; skill forks journal to its `forSubagent(id)`.
    JournalParent;
  defaultModel?: string;
  /**
   * User-facing surface of the session that owns this executor (cli/telegram/
   * daemon). Set at top-level wiring sites. Recorded as `origin` on the
   * skill-invocation + routing rows this executor emits. `actor` is derived
   * from {@link SkillExecutorContext.depth}. Optional/back-compat: when unset,
   * rows omit `origin`/`actor`.
   */
  surface?: Surface;
  /**
   * Default model for forked skill subagents, overriding `defaultModel` when
   * set. Sourced from `AFK_DEFAULT_SUBAGENT_MODEL`; falls back to `'sonnet'`
   * when both are unset. Mirrors `SubagentExecutorContext.defaultSubagentModel`.
   */
  defaultSubagentModel: AgentModelInput;
  /** API key / OAuth token forwarded to SubagentManager for child sessions. */
  apiKey?: string;
  /**
   * Per-model credential resolver. When provided, the executor calls this
   * with the child's effective model string to resolve the appropriate API
   * key at fork time — rather than forwarding `ctx.apiKey` verbatim.
   *
   * Fixes the same "Anthropic child starves when parent is OpenAI-routed"
   * bug that `SubagentExecutorContext.resolveApiKeyForModel` fixes for the
   * `agent` tool path. The cross-provider credential anti-leak invariant is enforced by the
   * resolver itself (`getApiKeyForModel` gates on `providerForModel`).
   *
   * Optional for backward compat: when absent, falls back to `ctx.apiKey`.
   */
  resolveApiKeyForModel?: (model: string) => string | undefined;
  /**
   * Local-server base URL forwarded to child skill subagents. Required so a
   * skill running under a local-model session keeps hitting the local server
   * instead of falling back to api.anthropic.com.
   */
  baseUrl?: string;
  /**
   * OpenAI-compatible endpoint forwarded to child skill subagents, so an
   * OpenAI-routed child built via the restricted/depth-cap provider builders
   * (buildReadOnlyReconProvider / buildSkillRestrictedProvider) points at the
   * configured endpoint instead of defaulting to api.openai.com. Sourced from
   * `cliConfig.openaiBaseUrl` (env `AFK_OPENAI_BASE_URL`); the OpenAI peer of `baseUrl`.
   */
  openaiBaseUrl?: string;
  /** xAI endpoint forwarded through skill-forked agent descendants. */
  xaiBaseUrl?: string;
  /**
   * Plugin source for this executor's skill discovery (registry refresh and
   * plugin SKILL.md bodies). Defined => the SOLE plugin source (`[]` => no
   * plugins); undefined => scan every plugin root (today's behaviour).
   * Threaded to nested executors by the depth-aware factory (nesting.ts).
   */
  pluginConfigs?: SdkPluginConfig[];
  /**
   * Skill allowlist (#3442). Exact string equality on the requested skill
   * name: `plugin:name` / `user:name` / `project:name` must be listed
   * verbatim, and a bare `name` authorizes only the entry keyed exactly
   * `name`. Enforced in `SkillExecutor.execute` before any registry lookup;
   * undefined => no gate.
   */
  skillAllowlist?: readonly string[];
  /**
   * Hook registry for the per-call {@link SubagentManager}s this executor
   * builds (fork-dispatch.ts, fork-child-config.ts), whose stub parents carry
   * none, so SubagentStart/Stop fire for skill forks at every depth.
   */
  hookRegistry?: HookRegistry;
  /** Tree-wide accounting sink, shared by skill forks and every descendant manager. */
  onSubagentSucceeded?: import('../../subagent/fork-types.js').SubagentManagerOptions['onSubagentSucceeded'];
  /**
   * Shared billing-stream registry owned by the root manager (#3961).
   * Threaded into every per-call SubagentManager built by skill fork paths
   * so depth-2+ abandoned streams surface in rootManager.getPendingChildBillingStreams().
   */
  parentBillingStreams?: Set<Promise<void>>;
  depth?: number;
  maxDepth?: number;
  /**
   * Factory for building a child provider with `agent`/`skill` tools wired
   * in, so forked skill children can dispatch further subagents. Mirrors
   * {@link SubagentExecutorContext.childProviderFactory}. When unset (or
   * when depth >= maxDepth), the skill child falls back to the default
   * provider singleton, which has **no `agent` tool in its schema** — and
   * the SKILL.md's "dispatch sub-agents via the Agent tool" instructions
   * become unimplementable. Skill children silently lose the ability to
   * fan out and fall back to inline Write/Bash work.
   */
  childProviderFactory?: (args: ChildProviderFactoryArgs) => ModelProvider;
  /**
   * Factory for building a child {@link SkillExecutor} at depth+1, so a
   * skill child can in turn dispatch sibling skills. Mirrors
   * {@link SubagentExecutorContext.childSkillExecutorFactory}.
   *
   * The optional `skillDispatchName` 6th argument threads the originating
   * skill name into the created executor's context so the execution-level
   * self-recursion guard (Fix A, #skill-recursion) fires at every depth —
   * not only at the direct skill-fork level.
   */
  childSkillExecutorFactory?: (
    depth: number,
    maxDepth: number,
    signal: AbortSignal,
    inheritedCwd?: string,
    inheritedReadScope?: ReadScopeInputs,
    skillDispatchName?: string,
    // Forking child's journal view (read lazily): nested skill forks journal
    // via its `forSubagent(id)`. Absent → nested skill forks run unjournaled.
    journalParent?: JournalParent,
    // Root (depth-0) session id for child-attribution (#2442); becomes the
    // nested executor's `parentRootSessionId`.
    rootSessionId?: string,
    // L4-02 (#5546): caller's effective allowlist (the cage). Threaded into the
    // nested SkillExecutor so its `ctx.allowedTools` is set and
    // `buildForkedChildConfig` intersects skill tool lists with it.
    callerAllowedTools?: string[],
    isolatedWorktreePath?: string,
  ) => SkillExecutor;
  /**
   * Witness-layer trace writer. When provided, the per-call
   * {@link SubagentManager} that wraps each skill fork is constructed with
   * it (so cascade aborts emit `abort` events) AND the child
   * {@link AgentConfig.traceWriter} is set so the forked subagent's own
   * tool_use, hook decision, and lifecycle events land in the parent's
   * trace. Without this, **every** skill-forked subagent is invisible to
   * `~/.afk/state/witness/<sessionLabel>/trace.jsonl` — the diagnostic
   * surface used to debug subagent behavior. (Confirmed empirically:
   * pre-wire, zero `subagent_lifecycle` events for any skill invocation
   * across 306 trace files.)
   */
  traceWriter?: TraceSink;
  /**
   * Background-mode dispatch registry forwarded to forked child
   * {@link SubagentExecutor}s so a plugin/registry skill whose subagent
   * calls `agent` with `mode: "background"` can register the job rather
   * than fast-failing with "BackgroundAgentRegistry is not wired".
   *
   * Invariant: every `SubagentExecutor` in the dispatch chain — from the
   * REPL root down through skill-forked grandchildren — must share the
   * SAME registry instance, otherwise jobs spawned from inside a skill
   * are invisible to `/bgsub:list` / `/bgsub:join` on the parent REPL.
   *
   * Optional because one-shot surfaces (`afk chat`, threads) deliberately
   * do not run a registry — background dispatch is interactive-only by
   * contract (see subagent-executor.ts:387 error string).
   */
  backgroundRegistry?: BackgroundAgentRegistry;
  /**
   * Worktree cwd inherited from the parent session. Forwarded to each
   * per-call {@link SubagentManager} this executor constructs (the fork +
   * plugin + nested-child paths in {@link SkillExecutor.executeForkedRegistrySkill},
   * {@link SkillExecutor.executePluginSkill}, and
   * {@link SkillExecutor.buildForkedChildConfig}) and to the recursive
   * {@link SubagentExecutor} built for skill-forked-grandchild `agent`
   * dispatch.
   *
   * Without this field, skills invoked via the `skill` tool — `/diagnose`,
   * `/mint`, `/gather`, etc. — spawn their internal subagents through a
   * SubagentManager constructed with no `cwd`. SubagentManager.forkSubagent
   * (subagent.ts:291-297) then declines to inject `cwd` into the child
   * config, and the child's bash/grep/read_file tools fall back to the
   * Node host's `process.cwd()` — defeating worktree isolation for the
   * entire skill dispatch tree. Same shape as
   * {@link SubagentExecutorContext.cwd}.
   *
   * Optional: surfaces without a worktree (telegram) leave this unset.
   */
  cwd?: string;
  isolatedWorktreePath?: string;
  /**
   * Reads the parent session's read scope ({@link ReadScopeInputs}) at
   * dispatch time. Wired at each surface to the root
   * {@link SubagentManager.getReadScopeInputs}, so a skill-forked child
   * inherits the parent session's full read scope — the same invariant #544
   * established for the `agent` tool, now applied to `skill`-tool dispatch
   * (#547). Every `new SubagentManager(...)` this executor builds
   * (fork-dispatch.ts, fork-child-config.ts) computes its `parentReadRoots`
   * via {@link resolveChildManagerReadRoots} from this callback's result and
   * the child's cwd.
   *
   * A callback (not a snapshot) so it reflects mid-session `setCwd` re-anchors
   * — matching the `agent` tool, which reads `getReadScopeInputs()` fresh on
   * every dispatch. Optional/back-compat: when unset (older wiring, test
   * stubs), the fork paths fall back to cwd-only derivation, unchanged.
   */
  getReadScopeInputs?: () => ReadScopeInputs;
  /**
   * Session-wide named-agent registry, forwarded to the child
   * {@link SubagentExecutor}s this executor constructs so skill-forked
   * children (the primary orchestrators — review waves, shadow verifiers)
   * can dispatch `agent_type`-named sub-agents. Same reference at every
   * depth; see {@link SubagentExecutorContext.agentRegistry}.
   */
  agentRegistry?: import('../../agents/index.js').AgentRegistry;
  /**
   * Name of the skill this executor is running on behalf of — set when this
   * executor was wired for a skill fork. Used by {@link SkillExecutor.execute}
   * as an execution-level self-recursion guard: if the model calls
   * `skill(skillDispatchName)`, the call is rejected immediately rather than
   * forking a recursive copy of the same skill.
   *
   * Mirrors `AgentConfig.skillDispatchName` but lives on the executor context
   * so the guard fires BEFORE `fork-dispatch.ts` sets up a subagent — no
   * subagent is ever forked for a self-recursive call.
   *
   * Propagated through agent grandchildren via `buildChildConfig` (Fix B):
   * when a skill fork's agent child dispatches its own agent grandchildren,
   * those grandchildren inherit this name so the guard holds at all depths.
   */
  skillDispatchName?: string;
  /**
   * The session's shared workspace store, forwarded to INLINE registry-skill
   * handlers as {@link SkillExecutionContext.workspaceStore} so the sub-agents
   * they fork through their own `new SubagentManager(...)` (`/mint` phases,
   * `/audit-fit`, user skills) inherit the workspace READ channel — the
   * system-prompt preamble of sibling findings built by
   * `injectWorkspacePreamble`.
   *
   * Scope note: this covers the INLINE handler path only. Skill children on the
   * FORK path already inherit the store through `childProviderFactory` (WRITE)
   * and the root manager (READ), because both are wired with it at the surface;
   * an inline handler bypasses both by constructing its own manager, which is
   * why the store has to travel as data on the context.
   *
   * Optional: surfaces without a workspace leave it unset and inline forks then
   * carry no preamble, as before.
   */
  workspaceStore?: import('../../workspace/index.js').WorkspaceStore;
  /**
   * Caller's effective tool allowlist (the cage). Set when the invoking agent
   * runs under a restricted tool surface. Used by {@link buildForkedChildConfig}
   * to intersect the skill's own tool list with the caller's cage so a
   * restricted agent that is permitted to invoke `skill` cannot fork a skill
   * whose tool surface exceeds its own allowlist (L4-02, #5546).
   * Mirrors {@link SubagentExecutorContext.allowedTools}.
   */
  allowedTools?: string[];
  /** Tree-wide delegation budget. Opt-in: undefined when no budget env vars set. */
  delegationBudget?: import('../../tools/delegation-budget.js').DelegationBudget;
  /**
   * Root (depth-0) session id inherited by this executor's parent. Threaded
   * into the per-call {@link SubagentManager} so skill-forked sub-agents
   * are attributed to the root record. Parity with
   * {@link SubagentExecutorContext.parentRootSessionId}.
   */
  parentRootSessionId?: string;
}

export interface SkillInput {
  name: string;
  arguments?: string;
}

/**
 * The executor state the extracted per-strategy modules read. Built fresh by
 * `SkillExecutor.internals()` at each call site so `currentCwd` reflects any
 * intervening `setCwd()` re-anchor. Read-only by contract: the extracted
 * functions never mutate executor state (the `pluginBodies` cache stays
 * inside the class).
 */
export interface SkillExecutorInternals {
  readonly ctx: SkillExecutorContext;
  readonly currentCwd: string | undefined;
}
