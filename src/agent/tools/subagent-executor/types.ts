/**
 * Shared types for the subagent-executor module family.
 *
 * Extracted from `subagent-executor.ts` to keep the main file under the
 * 350-code-line ratchet. Consumer imports should go through the
 * `subagent-executor.ts` facade re-exports, not this file directly.
 *
 * @module agent/tools/subagent-executor/types
 */

import type { SubagentManager } from '../../subagent.js';
import type { JournalParent } from '../../subagent/fork-types.js';
import type { ReadScopeInputs } from '../../subagent-read-scope.js';
import type { BackgroundAgentRegistry } from '../../background-registry.js';
import type { ModelProvider } from '../../provider.js';
import type { AgentModelInput, IAgentSession } from '../../types.js';
import type { AgentConfig } from '../../types/config-types.js';
import type { ChildProviderFactoryArgs } from '../nesting.js';
import type { AgentRegistry } from '../../agents/index.js';
import type { SkillExecutor } from '../skill-executor.js';
import type { Surface } from '../../awareness/types.js';
import type { TraceSink } from '../../trace/index.js';
import type { InboundAttachmentReader } from '../../content/attachment-registry.js';
import type { DelegationBudget } from '../delegation-budget.js';
import type { HookRegistry } from '../../hooks.js';
import type { QueuedNoteClaim } from '../subagent/queued-note.js';
import type { PromotedSubagentInfo } from '../subagent/foreground-promotion.js';
import type { DelegationCeiling } from '../tool-policy.js';

export type { PromotedSubagentInfo, QueuedNoteClaim };

export interface SubagentExecutorContext {
  subagentManager: SubagentManager;
  parentSession: Pick<IAgentSession, 'sessionId' | 'getInputStreamRef' | 'abortSignal'> &
    // Optional: when the parent exposes its hook registry, forked children
    // dispatch SubagentStart/Stop (incl. the shadow-verify nudge) against it
    // and inherit it. Nested stub parents omit it, so depth-2+ forks stay
    // unhooked (no nudges injected into intermediate subagents).
    Partial<Pick<IAgentSession, 'hookRegistry'>> &
    // Optional: the parent's message journal; forks journal to its
    // `forSubagent(id)` child. Stub parents omit it (child unjournaled).
    JournalParent;
  /**
   * `systemPrompt` is the raw base prompt (pre-assembly), intentionally
   * excluding TOOL_SYSTEM_PROMPT and ROUTING_DIRECTIVE — subagents are task
   * workers that must not inherit routing directives. See ComposeExecutorContext.
   *
   * `operatorOverlay` is the BARE operator overlay (AFK.md / afk.config.json
   * `systemPrompt` / AFK_SYSTEM_PROMPT, or a per-chat override) with no
   * framework base and no header. Unnamed `agent` children do NOT inherit the
   * composed `systemPrompt` (#3242); they get the lean worker prompt plus this
   * overlay (`composeUnnamedWorkerPrompt`, #3324). Absent → no overlay. Not an
   * AgentConfig field: it is consumed by `buildChildConfig` and never copied
   * onto a child config. Inherited by nested child executors with the rest of
   * `defaultConfig`.
   */
  defaultConfig: Pick<AgentConfig, 'apiKey' | 'systemPrompt' | 'baseUrl' | 'openaiBaseUrl' | 'xaiBaseUrl' | 'skillDispatchName'> & {
    operatorOverlay?: string;
  };
  /**
   * User-facing surface of the session that owns this executor (cli/telegram/
   * daemon). Set at top-level wiring sites; inherited by nested child executors.
   * Recorded as `origin` on the routing-decision rows this executor emits.
   * Optional/back-compat: when unset, rows omit `origin`/`actor`. The `actor`
   * role itself is derived from {@link SubagentExecutorContext.depth}, not from
   * a separate field.
   */
  surface?: Surface;
  /**
   * Per-model credential resolver. When provided, the executor calls this
   * with the child's effective model string to resolve the appropriate API
   * key at fork time — rather than forwarding the parent's pre-captured
   * `defaultConfig.apiKey` verbatim.
   *
   * This fixes the "Anthropic child starves when parent is OpenAI-routed"
   * bug: `getApiKey()` captures a single credential keyed to the *main*
   * model at bootstrap. When the main model is OpenAI-routed, that credential
   * is an OpenAI key (or undefined), but child subagents default to `'sonnet'`
   * (Anthropic-routed) and need a keychain/env Anthropic credential instead.
   *
   * The resolver must implement the cross-provider credential anti-leak
   * invariant: Anthropic credentials must never reach OpenAI-routed
   * children (commits 263e25e2 / d17fb890 / dc58d5e0). The canonical
   * implementation is `getApiKeyForModel` from `src/cli/shared-helpers.ts`,
   * which gates on `providerForModel(model)` and routes to the correct
   * credential chain. The existing `childIsOpenAI ? undefined : apiKey`
   * guard below is ALSO preserved as a defense-in-depth layer.
   *
   * Optional for backward compat: when absent, the executor falls back to
   * `defaultConfig.apiKey` (the pre-6xx behavior).
   */
  resolveApiKeyForModel?: (model: string) => string | undefined;
  /**
   * Default model when a dispatched `agent` tool call omits `model`. Sourced
   * from `AFK_DEFAULT_SUBAGENT_MODEL`; falls back to `'sonnet'` when unset.
   * Intentionally decoupled from the parent session — a high-tier parent
   * (e.g. opus) should not silently dispatch high-tier subagents.
   */
  defaultSubagentModel: AgentModelInput;
  childProviderFactory?: (args: ChildProviderFactoryArgs) => ModelProvider;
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
   * Nesting depth this executor sits at. **Required** — pass explicit `0`
   * at top-level wiring sites (CLI, telegram, threads) and `parent.depth + 1`
   * when constructing a child executor.
   *
   * Contract: an undefined value used to silently coerce to `0`, which
   * conflated "top-level wiring (intended)" with "misconfigured construction
   * (bug)". Making it required surfaces the second case as a TypeScript
   * compile error so the awareness layer's "depth for a top-level session is
   * null" snapshot rule (see {@link RuntimeSelf.depth}) is not undermined by
   * a silent fallback inside the fork-depth math at execute() below.
   *
   * The snapshot's `depth: null` reporting for top-level sessions is sourced
   * from `AgentConfig.depth === undefined`, not from this field — they are
   * intentionally decoupled: the runtime internally treats top-level as
   * depth 0 for nesting math, while the model-facing snapshot reports null.
   */
  depth: number;
  maxDepth?: number;
  /**
   * Optional registry for background-mode dispatches. When undefined, an
   * `agent` tool call with `mode: 'background'` falls back to a synthesized
   * error rather than silently downgrading to foreground — the operator
   * needs to see that background dispatch is not configured in this surface
   * (e.g. one-shot CLI, daemon turn).
   */
  backgroundRegistry?: BackgroundAgentRegistry;
  /**
   * Live probe: does this surface wake an idle prompt when a background result
   * lands? Only the TTY REPL wires it (depth 0). Read at dispatch time by
   * `resolveBackgroundDelivery` to pick a truthful model-facing note. Never
   * forwarded to nested executors: depth >= 1 results go to the root session.
   */
  backgroundAutoWake?: () => boolean;
  /**
   * Live probe: will BgResultNotifier buffer the result for the next user
   * message? Returns false when AFK_BG_AUTO_DELIVER=0 — the notifier's
   * `onSettled` guard returns early, so no injection is queued. When false at
   * depth 0, `resolveBackgroundDelivery` returns `manual-join` instead of
   * `next-message`, so the model is told to use /bgsub:join rather than
   * promised an automatic delivery that never arrives. Never forwarded to
   * nested executors (same rationale as backgroundAutoWake).
   */
  backgroundAutoDeliver?: () => boolean;
  /**
   * Worktree cwd inherited from the parent session. Forwarded to the
   * per-depth child {@link SubagentManager} and to the recursive child
   * {@link SubagentExecutor} so depth ≥ 2 forks (a depth-1 subagent calling
   * the `agent` tool) keep operating in the worktree instead of falling
   * back to the Node host's `process.cwd()`.
   *
   * Invariant: depth-1 forks already inherit cwd because the parent's root
   * SubagentManager was constructed with it (see bootstrap.ts:158,
   * chat.ts:376). The bug this field fixes is silent at depth ≥ 2 — the
   * child manager constructed below was not receiving cwd, so its forks'
   * bash/grep/read_file fell back to the host repo. Same shape as the
   * SkillExecutorContext.cwd fix; see skill-executor.ts.
   *
   * Optional: surfaces without a worktree (telegram, threads without an
   * explicit cwd) leave this unset and the legacy `process.cwd()` fallback
   * applies.
   */
  cwd?: string;
  /** Inherited by nested agents unless assigned a new isolated checkout. */
  isolatedWorktreePath?: string;
  /**
   * Witness-layer trace writer inherited from the owning surface. Forwarded
   * into the per-call child {@link SubagentManager} built by
   * `buildChildConfig` so depth ≥ 2 `agent` forks (a depth-1 subagent calling
   * the `agent` tool) emit `subagent_lifecycle` events into the same trace
   * file as the root session. Depth-1 forks are covered separately by the
   * root manager's own manager-level writer (bootstrap/chat/telegram wiring);
   * this field closes the same gap for the nested managers, mirroring how
   * `cwd` chains through every depth.
   *
   * `workspaceStore` (declared on the same line below) is the exact parallel for
   * the workspace READ channel: forwarded into the same per-call child manager so
   * depth ≥ 2 `agent` forks receive the sibling-findings preamble
   * `injectWorkspacePreamble` builds from it. Depth-1 forks are likewise covered
   * by the root manager's own store (wire-executors.ts). Without it the READ
   * channel stopped at depth 1 while the WRITE channel (the provider's
   * `workspace_publish` handler) reached every depth — so a grandchild could
   * publish into a store whose contents it was never shown.
   *
   * The two share one declaration line because this file is grandfathered in
   * .filesize-baseline.json, whose ratchet permits only shrinkage.
   *
   * `delegationBudget` (declared on the same line below) is the tree-wide
   * spawn-limit tracker threaded by reference from the root session. See
   * delegation-budget.ts. Opt-in: undefined when no budget env vars are set.
   */
  // Delegation budget: shared by reference across the entire session tree.
  // See delegation-budget.ts. Opt-in: undefined when no budget env vars are set.
  traceWriter?: TraceSink; workspaceStore?: import('../../workspace/index.js').WorkspaceStore; delegationBudget?: DelegationBudget;
  /** Root-session continuation chains (D2), shared by reference like delegationBudget. */
  continuationRegistry?: import('../../subagent/continuation-registry.js').ContinuationRegistry;
  /**
   * Hook registry for the depth-2+ child {@link SubagentManager} this executor
   * builds (child-config.ts buildNestedChildManager), whose stub parent carries
   * none. Forwarded to the recursive child executor so the chain holds to
   * maxDepth. Undefined => nested managers resolve hooks as before.
   */
  hookRegistry?: HookRegistry;
  /**
   * Tool allowlist to propagate to grandchild providers when this executor
   * is itself a read-only skill's child. Forwarded into `childProviderFactory`
   * so the read-only constraint survives `agent` fan-out (depth ≥ 2).
   * When undefined, `childProviderFactory` defaults to `CHILD_ALLOWED_TOOLS`.
   */
  allowedTools?: string[];
  /**
   * When true, the mutating-bash gate is forwarded to grandchild providers.
   * Set together with `allowedTools` for read-only skill fan-out propagation.
   */
  readOnlyBash?: boolean;
  /**
   * Nested-dispatch allowlist for the agent that OWNS this executor. Set when
   * the dispatching agent declared a scoped `Agent(x)` grant (e.g.
   * research-agent's `Agent(git-investigator)`, surfaced by resolve.ts as
   * `nestedAgentTypes`). When present, {@link SubagentExecutor.execute} rejects
   * any `agent_type` not in the list — and any bare/no-type dispatch — before a
   * fork happens. An EMPTY array `[]` is a deny-all (from an `Agent()` grant):
   * the check is on presence, not length, so `[]` matches nothing and rejects
   * every dispatch. `undefined` = no restriction (top-level executors, or an
   * inherit-all / bare-`Agent` agent).
   *
   * Why this is the safety boundary: a dispatched child's own grandchild
   * executor inherits the parent CAGE ({@link allowedTools}), NOT the child's
   * definition (see the childExecutor wiring below). At top level that cage is
   * unrestricted, so a read-only agent granted the `agent` tool could otherwise
   * spawn an unrestricted `general-purpose` (or bare) grandchild with full
   * bash/write. This allowlist scopes the child to exactly the leaf agents its
   * definition named — each of which is self-caged by its own definition.
   */
  nestedAgentAllowlist?: readonly string[];
  /**
   * Hard bound for scoped delegation from this executor (#5638 regression).
   * Set next to {@link nestedAgentAllowlist} by `wireChildNesting`. When a
   * dispatch targets a type in the allowlist, the target keeps the tools its
   * own definition declares, intersected with this ceiling, instead of being
   * narrowed to {@link allowedTools}. Absent → no widening (fail-closed).
   */
  delegationCeiling?: DelegationCeiling;
  /**
   * Session-wide named-agent registry (see `agent/agents/`). When present,
   * the `agent` tool accepts an `agent_type` (alias `subagent_type`) input
   * that dispatches the named definition: its body becomes the child's
   * system prompt, its resolved tool allowlist is mechanically enforced at
   * the child provider's permission gate, and its `model`/`maxTurns` act as
   * defaults under explicit per-call values. Threaded by reference through
   * nested executors so depth ≥ 2 dispatches resolve the same registry.
   * When absent, `agent_type` inputs fail with an "available: (none)" error
   * and the legacy dispatch path is byte-identical.
   */
  agentRegistry?: AgentRegistry;
  /** Read-only session attachment lookup; paths are loaded only at dispatch. */
  inboundAttachmentRegistry?: InboundAttachmentReader;
  /**
   * The dispatching session's own model. Used to resolve a named agent's
   * `model: inherit` (and the omitted-model default for NAMED dispatches,
   * Claude Code parity). Distinct from `defaultSubagentModel`, which is the
   * cost-policy default for UNNAMED dispatches and stays authoritative for
   * them. When unset, `inherit` falls back to the policy default chain.
   */
  parentModel?: AgentModelInput;
  /**
   * Root (depth-0) session id, forwarded from the root session and threaded
   * unchanged through every depth. Always undefined at depth-0 (the root
   * session has no ancestor to inherit from). Threaded into
   * {@link BuildChildConfigArgs.parentRootSessionId} so the grandchild manager
   * can seed depth-2+ forks with the real root id for child-attribution.
   *
   * Future-proofing note: compose executors run exclusively at depth 0 today
   * (compose is excluded from {@link CHILD_ALLOWED_TOOLS}), so this field is
   * never set on a compose-owned executor context — compose DAG nodes are
   * depth-1 forks whose attribution falls back to `parentSessionId` via
   * `resolveRootSessionId`. If compose is ever permitted at depth > 0, this
   * field should be threaded into the compose {@link SubagentManager}
   * alongside the other inherited parent fields.
   */
  parentRootSessionId?: string;
}

/**
 * Narrow control seam exposed to the keyboard / REPL layer for user-triggered
 * promotion of a running foreground subagent to a detached background job
 * (Ctrl+B). Deliberately minimal — one query + one command — so the keyboard
 * never reaches into `SubagentHandle`, the manager's active map, or abort
 * internals. The composition root (bootstrap) injects the executor as a
 * `SubagentControl` into the turn handler's handles bag; the keyboard layer
 * depends only on this interface.
 *
 * Invariant: the only sanctioned cross-layer dependency from `src/cli/**`
 * onto subagent control is this interface. See the architectural boundary
 * test that forbids `src/cli/**` from importing `SubagentHandleImpl`, reading
 * `.active`, or calling `.promote(`.
 */
export interface SubagentControl {
  /**
   * True iff at least one foreground subagent dispatched by this executor is
   * currently running AND can be promoted (a `BackgroundAgentRegistry` is
   * wired). The keyboard uses this to decide whether Ctrl+B promotes the
   * in-flight subagent(s) or falls back to whole-turn backgrounding.
   */
  hasPromotableForeground(): boolean;
  /**
   * Promote every in-flight foreground subagent to a detached background job.
   * Resolves once each promotion has been handed to the registry. Entries that
   * could not be promoted (the subagent completed in the same tick, or the
   * background-job cap was hit) are omitted from the returned array.
   *
   * `queuedNote` optionally carries the REPL user's typed-ahead messages so they
   * reach the parent's still-running turn on the same keypress that backgrounded
   * the subagent (riding the synthetic promotion `tool_result`). The ticket is
   * shared across every trigger, so the note is folded in at most once. The
   * caller MUST re-read `queuedNote.claimed` after this resolves and keep its
   * message queued when it is still `false` — an unclaimed note means nothing
   * was promoted and the text has nowhere to ride.
   */
  promoteActiveForeground(queuedNote?: QueuedNoteClaim): Promise<PromotedSubagentInfo[]>;
  /**
   * Ids of promotable, not-yet-claimed foreground subagents, oldest
   * registration first. Empty when no `BackgroundAgentRegistry` is wired. The
   * Ctrl+B foreground resolver reads this to pick ONE target.
   */
  listPromotableForeground(): string[];
  /**
   * Targeted promotion of exactly one foreground subagent (Ctrl+B). Re-checks
   * the id at dispatch: a completed or already-claimed target resolves `null`
   * without touching siblings. `queuedNote` follows the same claim contract as
   * {@link promoteActiveForeground}.
   */
  promoteForeground(id: string, queuedNote?: QueuedNoteClaim): Promise<PromotedSubagentInfo | null>;
  /**
   * True iff at least one foreground subagent dispatched by this executor is
   * currently in flight. Unlike {@link hasPromotableForeground} this does NOT
   * require a `BackgroundAgentRegistry` — cancellation is always available. The
   * keyboard layer reads this to decide whether a soft-stop (ESC / first Ctrl+C)
   * must cancel in-flight subagents to unblock a turn suspended on a subagent
   * `await`.
   */
  hasActiveForeground(): boolean;
  /**
   * Cancel every in-flight foreground subagent dispatched by this executor.
   * Each cancellation resolves the subagent's suspended `runToResult` (as a
   * failed result carrying any streamed partial output), which lets the parent
   * turn's tool-use loop unblock and observe the pending soft-stop so the turn
   * ends cleanly instead of hanging for the subagent's entire lifetime (up to
   * the 2h usage-limit cap). Returns the number of subagents cancelled; a no-op
   * returning 0 when none are in flight.
   */
  cancelActiveForeground(): Promise<number>;
}
