/**
 * Agent session configuration types.
 * @module agent/types/config-types
 */

import type {
  AgentDefinition,
  EffortLevel,
  HookCallbackMatcher,
  HookEvent,
  OnElicitation,
  PermissionMode,
  SdkPluginConfig,
  SettingSource,
  ThinkingConfig,
} from './sdk-types.js';
import type { HookRegistry } from '../hooks.js';
import type { ModelProvider } from '../provider.js';
import type { TraceSink } from '../trace/index.js';
import type { JournalMessage, MessageJournal } from '../journal/types.js';
import type { AgentModelInput } from './model-types.js';
import type { ModelSlots } from '../session/model-slots.js';
import type { CanUseTool, PermissionBubbler } from './permission-types.js';
import type { Surface } from '../awareness/types.js';

/** Tool permissions configuration */
export interface ToolConfig {
  /** List of allowed tool names. Empty array means no tools allowed. */
  allowedTools?: string[];
  /** List of tool names that are disallowed. */
  disallowedTools?: string[];
}

/** Text-only turns restored from an AFK session sidecar. */
export interface ResumeHistoryTurn {
  user: string;
  assistant: string;
  /**
   * Context-window token count from the last completed turn before resume
   * (i.e. `contextWindowTokens ?? inputTokens` from the stored TurnRecord).
   * Used to seed `lastUsage` on session restore so the context-overflow guard
   * (#1294) fires correctly on the first resumed turn instead of being skipped.
   * Optional for backward compat — absent on history entries that predate the fix.
   */
  inputTokens?: number;
  /** Structured content blocks from the API response. Optional; absent in pre-v5.226 sidecars. */
  userContentBlocks?: import('@anthropic-ai/sdk/resources').ContentBlockParam[];
  /** Structured content blocks from the API response. Optional; absent in pre-v5.226 sidecars. */
  assistantContentBlocks?: import('@anthropic-ai/sdk/resources').ContentBlockParam[];
}

/**
 * Session-control callbacks handed to the model-callable `exit_plan_mode` tool
 * so an approved plan exit can queue the crafted implement-turn for the REPL to
 * auto-submit after the current turn — reproducing `/plan off`'s
 * save-and-implement handoff from a model-proposed, elicitation-confirmed exit.
 *
 * **Deferred-flip contract**: the handler does NOT flip the permission mode
 * mid-turn. Instead it records the approved mode alongside the seed message via
 * `requestImplementSeed`. The mode flip is deferred to the post-turn drain
 * boundary in `src/cli/commands/interactive/loop-iteration.ts`, where
 * `takePendingPlanExitSeed()` atomically applies the flip and promotes the seed
 * — so the gate stays locked in plan mode for the entire current turn and only
 * opens for the clean, seeded implement-turn that follows.
 *
 * Populated by `AgentSession` for top-level sessions only (plan mode is a REPL
 * affordance); the `exit_plan_mode` schema is offered solely while
 * `permissionMode === 'plan'`, so these callbacks are inert on every other
 * surface. See `src/agent/tools/handlers/exit-plan-mode.ts` and the seed drain
 * at `src/cli/commands/interactive/loop-iteration.ts`.
 */
export interface PlanExitControls {
  /** Flip the live session permission mode on approval (e.g. 'plan' | 'bypassPermissions'). */
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /**
   * Queue the crafted implement-turn message AND the approved mode for the REPL
   * to apply atomically at the post-turn drain boundary. The mode flip is NOT
   * applied here — it is deferred to `takePendingPlanExitSeed()`.
   */
  requestImplementSeed(message: string, mode: PermissionMode): void;
  /**
   * The permission mode the session was in immediately BEFORE it entered plan
   * mode — captured by `AgentSession.setPermissionMode` on the flip into 'plan'.
   * An approved exit restores THIS mode, so a user who was (say) in bypass
   * before planning lands back in bypass. Returns `undefined` when nothing was
   * captured (the session started in plan); callers fall back to
   * 'bypassPermissions'.
   */
  getPrePlanMode(): PermissionMode | undefined;
  /**
   * Optional predicate wired by the REPL layer to check whether the user has
   * typed ahead a queued message while the current turn is still running. When
   * this returns `true`, the `exit_plan_mode` handler skips the elicitation
   * picker and tells the model to end its turn — so the queued message is
   * delivered first and the model sees it before deciding whether to exit plan
   * mode. Wired post-construction via
   * {@link import('../../session/agent-session.js').AgentSession.setPlanExitQueueCheck}.
   */
  hasPendingUserMessage?: () => boolean;
  /**
   * Optional visible-plan-text gate, wired by `AgentSession` to its
   * `PlanTextTracker`. Called by the `exit_plan_mode` handler before the
   * approval picker: `'ok'` shows the picker, `'refuse'` returns a tool result
   * telling the model to write its plan as visible text first, and `'warn'`
   * (refusal budget spent) shows the picker with a warning. Absent means no
   * gate (the picker always shows), which keeps custom bridges working.
   */
  checkPlanText?: () => 'ok' | 'refuse' | 'warn';
}

/** Agent session configuration */
export interface AgentConfig {
  /**
   * Model to use. Accepts short aliases (`opus`, `opus_1m`, `sonnet`,
   * `sonnet_1m`, `haiku`) that get expanded to full Claude model IDs, OR
   * any raw string that downstream providers understand (e.g. `auto` when
   * routing through `cursor-api-proxy`, or a full `claude-*` ID).
   * Unknown strings pass through to the SDK untouched — see `resolveModelId`.
   */
  model: AgentModelInput;

  /**
   * User-configurable model-slot bindings (Stage 1). Rebinds the four
   * capability tiers (`local`/`small`/`medium`/`large`) to concrete model ids.
   * When present, installed process-globally so every routing call site resolves
   * tier aliases correctly. Normally populated by `loadConfig()` from the
   * `models` block in afk.config.json + `AFK_MODEL_{LOCAL,SMALL,MEDIUM,LARGE}` env;
   * passing it directly here is supported for library/test use. Stage 2 will
   * add per-slot provider/baseUrl/apiKey. See `agent/session/model-slots.ts`.
   */
  models?: ModelSlots;

  /** Anthropic API key. Optional when using system claude binary with OAuth. */
  apiKey?: string;

  /** Base URL for Anthropic API (optional) */
  baseUrl?: string;

  /**
   * Per-endpoint concurrency cap resolved from the active slot's `maxConcurrency`
   * by {@link applySlotCredentials}. When set, at most N concurrent model HTTP
   * requests to `baseUrl` are in flight at once. Unset = no cap. Part of #3886.
   */
  endpointConcurrency?: number;

  /**
   * Base URL for an OpenAI-compatible Chat Completions endpoint (optional).
   * Forwarded as the SDK's `baseURL` option when the openai-compatible
   * provider builds its client — overrides any construction-time default.
   *
   * Symmetric counterpart of `baseUrl` (Anthropic): used to point at
   * self-hosted OpenAI-compatible servers like `mlx_lm.server`, Ollama's
   * OpenAI-compat endpoint, vLLM, LM Studio, llama.cpp's server, etc.
   *
   * When set via `AFK_OPENAI_BASE_URL`, the env loader also injects a
   * placeholder `apiKey` (sourced from `AFK_OPENAI_API_KEY`, default
   * `'local'`) so the OpenAI SDK can construct a client against servers
   * that do not validate keys.
   */
  openaiBaseUrl?: string;

  /**
   * Per-slot signal set by `applySlotCredentials` for a `provider:
   * 'chatgpt-oauth'` tier: force ChatGPT-subscription OAuth for this session's
   * openai-compatible provider — selecting the `~/.codex/auth.json` ChatGPT
   * token over `OPENAI_API_KEY`/`CODEX_API_KEY` and any explicit key. Lets a ChatGPT-subscription model coexist
   * with a custom keyed OpenAI model in one session. See `resolveOpenAIAuth`.
   */
  forceChatgptOAuth?: boolean;

  /**
   * Per-slot / provider signal for SuperGrok OAuth: force `xai-oauth` mode for
   * the xAI provider (stored SuperGrok / SuperGrok Heavy / X Premium+ tokens
   * only; never XAI_API_KEY). Set by `applySlotCredentials` for
   * `provider: 'xai-oauth'`, or by constructing `XaiProvider` with
   * `authMode: 'oauth'`. See `resolveXaiAuth`.
   */
  forceXaiOAuth?: boolean;

  /**
   * Symmetric force for metered API-key mode (`provider: 'xai'`, `--provider xai`,
   * `AFK_PROVIDER=xai`). When true, SuperGrok OAuth is ignored even if tokens
   * exist. Cleared when switching away from an xAI apikey slot.
   */
  forceXaiApiKey?: boolean;

  /**
   * Intentional xAI endpoint override from a model-slot `baseUrl` only.
   * Must never be set from global `AFK_OPENAI_BASE_URL` (that would hijack
   * Grok onto OpenAI-compatible local shims). Consumed by `XaiProvider`.
   */
  xaiBaseUrl?: string;

  /** Maximum number of conversation turns (optional) */
  maxTurns?: number;

  /**
   * Hard cap on tool-use rounds within a single user turn. Honored uniformly by
   * both providers (anthropic-direct and openai-compatible) via the shared
   * policy in `providers/shared/tool-loop-cap.ts`; when it fires, the provider
   * runs one tools-stripped "wind-down" round so the model still returns a real
   * answer. `0` or unset means no cap — the top-level default for both
   * providers. Subagent forks set a non-zero default (see
   * `SUBAGENT_DEFAULT_MAX_TOOL_USE_ITERATIONS` in subagent.ts) so a runaway
   * child tool-loop cannot hang the parent, which is suspended awaiting the
   * child's result.
   *
   * Top-level sessions leave this unset by default (unlimited). An operator can
   * opt into a top-level ceiling with the `AFK_MAX_TOOL_USE_ITERATIONS` env var
   * (`getMaxToolUseIterations()` in cli/shared-helpers.ts): unset/`<=0` →
   * unlimited (no change); a positive integer fills this field at every
   * top-level session surface via `explicit ?? getMaxToolUseIterations()`, so an
   * explicit config value still wins. The env var never touches subagent forks.
   */
  maxToolUseIterations?: number;

  /**
   * Milliseconds from turn start after which the provider loop winds down
   * gracefully; `0`/unset = off. The TIME sibling of
   * {@link maxToolUseIterations} (the ROUND budget): both trip the same
   * mechanism — one tools-stripped round so the model synthesizes a real answer
   * — but the terminal `stopReason` differs so a turn that ran out of clock is
   * never misreported as one that ran out of rounds.
   *
   * Set by the subagent fork site from its wall-clock budget — see
   * `resolveSoftDeadlineMs` in `providers/shared/soft-deadline.ts`, which
   * reserves a slice of the hard budget for the synthesis round and returns `0`
   * for budgets too short to split. An explicit caller value wins over the
   * derived one. The hard `withTimeout` abort stays armed underneath as the
   * backstop for a genuinely wedged child.
   */
  softDeadlineMs?: number;

  /**
   * Controls Claude's extended-thinking / reasoning behavior. When omitted,
   * the SDK picks the model-appropriate default (adaptive on Opus 4.6+).
   * See the SDK's `ThinkingConfig` union.
   */
  thinking?: ThinkingConfig;

  /**
   * Effort level guiding adaptive thinking depth. `'xhigh'` is Opus 4.7 only;
   * `'max'` is Opus 4.6/4.7 only — the SDK/API rejects unsupported pairs.
   */
  effort?: EffortLevel;

  /**
   * Sampling temperature forwarded to the model API. Ranges from `0.0` to
   * `1.0` for Anthropic (higher = more random). When `undefined`, the provider
   * omits the field and the server applies its own default (typically `1.0`).
   *
   * Sourced from `CliConfig.temperature` / `AFK_TEMPERATURE` /
   * `afk.config.json#temperature` at the CLI surface; threaded through both
   * the anthropic-direct and openai-compatible providers.
   */
  temperature?: number;

  /** Tool configuration (optional) */
  tools?: ToolConfig;

  /** Claude SDK permission mode */
  permissionMode?: PermissionMode;

  /** Hook callbacks for SDK events (V2). */
  hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>;

  /** Custom permission handler for tool usage (V2). */
  canUseTool?: CanUseTool;

  /**
   * Bubbles tool permission requests to a parent handler.
   * Used by SubagentManager to forward canUseTool from child sessions to the
   * parent. Takes lower precedence than an explicit `canUseTool`.
   */
  permissionBubbler?: PermissionBubbler;

  /** Which settings to load (user, project, local). Passed through when SDK V2 supports it. */
  settingSources?: SettingSource[];

  /**
   * Extra plugins to load on top of whatever AFK auto-discovers under
   * `~/.afk/plugins/`. Each entry is passed to the SDK's `plugins:` option as
   * `{ type: 'local', path }`. Useful for dev paths outside the plugins dir or
   * for programmatic overrides.
   */
  plugins?: SdkPluginConfig[];

  /** System prompt: string or preset with optional append. Passed through when SDK V2 supports it. */
  systemPrompt?:
    | string
    | { type: 'preset'; preset: 'claude_code'; append?: string };

  /**
   * Provenance string describing where `systemPrompt` came from — e.g.
   * `"env:AFK_SYSTEM_PROMPT"`, `"file:/abs/path/afk.config.json"`,
   * `"afk-md:/abs/path/AFK.md"`, `"none"`.
   *
   * Provenance-only: consumed by the prompt-dump debug feature
   * (`src/agent/session/prompt-dump.ts`). Must NOT be forwarded to the
   * SDK options object in `buildQueryOptions`.
   */
  systemPromptSource?: string;

  /**
   * Hot-memory block (HOT.md wrapped in `<cross-session-memory>` tags),
   * populated by {@link injectHotMemory} at the top-level surfaces. Carried
   * as its own field — NOT prepended into {@link systemPrompt} — so the
   * provider can place it in the cross-session-memory region of the assembled
   * prompt (after the memory instructions) independently of where the
   * `# Agent AFK` doctrine + operator overlay (`systemPrompt`) is placed.
   *
   * Unset for child sessions (subagents / skills never inject hot memory).
   * Empty / whitespace is treated as absent by the provider assembler.
   */
  hotMemory?: string;

  /**
   * Episode-recall block (`<recent-episodes>` block) populated by
   * {@link injectEpisodeRecall} at top-level surfaces when
   * `AFK_EPISODE_RECALL=1`. Carried as a dedicated field — separate from
   * {@link hotMemory} — to preserve the epistemic distinction between
   * operator-curated context (HOT.md) and probabilistic associative recall
   * (episodes). The provider places this in the volatile tail of the system
   * prompt, after the `# Environment` block, so it never thrashes the
   * stable-prefix cache (the prefix up to `# Environment` is shared across
   * sessions; episodes vary per-session based on git context).
   *
   * Unset when `AFK_EPISODE_RECALL` is not `'1'` or no relevant episodes
   * exist. Empty / whitespace is treated as absent by the provider assembler.
   * Never set for child sessions (subagents / skills).
   */
  episodeRecall?: string;

  /**
   * Project-recall block (`<project-recall>` block) populated by
   * {@link injectProjectRecall} at top-level surfaces when
   * `AFK_FACT_RECALL=1`. Carries facts from the memory archive that match
   * the current project name (basename of cwd). Placed in the volatile tail
   * of the system prompt, before `episodeRecall`, so it never thrashes the
   * stable-prefix cache.
   *
   * Unset when `AFK_FACT_RECALL` is not `'1'` or no relevant facts exist.
   * Empty / whitespace is treated as absent by the provider assembler.
   * Never set for child sessions (subagents / skills).
   */
  projectRecall?: string;

  /**
   * Active goal prompt fragment — injected into the system prompt between
   * hot memory and the `# Environment` block. Built by
   * `buildGoalPromptFragment()` at session construction; empty string or
   * unset when no active goal exists.
   */
  goalPrompt?: string;

  /**
   * MCP server config — typed entry-point for `~/.afk/config/mcp.json`.
   *
   * Populated by `loadMcpConfig()` and consumed by the bootstrap path
   * which constructs an `McpManager` and threads it into the provider.
   * Forwarded provider-side; not part of the Anthropic Messages API
   * request payload.
   */
  mcpServers?: Record<string, import('../mcp/types.js').McpServerConfig>;

  /**
   * Live MCP manager for the session. Entry points that own MCP lifecycle
   * construct this with `McpManager.fromConfig()` and close it after the
   * AgentSession shuts down; provider/session wiring only consumes it.
   */
  mcpManager?: import('../mcp/index.js').McpManager;

  /**
   * Programmatic named-agent definitions, merged into the session's
   * named-agent registry at the HIGHEST precedence (above project/user file
   * scopes — the analog of Claude Code's `--agents` CLI tier).
   *
   * NOT wired into any built-in surface today: the one-shot chat, daemon,
   * REPL, and Telegram bootstraps all call `loadAgentRegistry({ cwd })`
   * WITHOUT `configAgents`, and no config-file field populates this — so it
   * is a no-op unless a programmatic embedder builds the registry itself via
   * `loadAgentRegistry({ configAgents })`. File-scope agents (`.afk/agents/`,
   * `.claude/agents/`, `~/.afk/agents/`) are the supported path today.
   *
   * The registry powers the `agent` tool's `agent_type` dispatch (see
   * `src/agent/agents/`). Keys are agent names; values follow the
   * {@link AgentDefinition} shape (`prompt` = system prompt, `tools`/
   * `disallowedTools` in Claude Code or AFK tool vocabulary, `model`,
   * `maxTurns`; long-tail fields are tolerated but not honored yet).
   */
  agents?: Record<string, AgentDefinition>;

  /**
   * Main agent name when using `agents`. NOT currently consumed (reserved for
   * future SDK V2 support); has no effect today.
   */
  agent?: string;

  /**
   * Working directory for the session.
   *
   * Used as the `cwd` option for shell-spawning tool handlers (bash, grep)
   * and as the default base path for glob/grep when the model omits an
   * explicit `path` argument. Also forwarded to child subagent configs so
   * forked sessions inherit the parent's working tree.
   *
   * The Node process's `process.cwd()` is NEVER mutated — multiple sessions
   * with distinct `cwd` values can run concurrently in the same process.
   * Falls back to `process.cwd()` when unset.
   */
  cwd?: string;

  /**
   * Allowed roots for read-class tools (read_file, glob, grep,
   * list_directory). When omitted the dispatcher defaults to `[cwd]`.
   */
  readRoots?: string[];

  /**
   * Allowed roots for write-class tools (write_file, edit_file). When
   * omitted the dispatcher defaults to `[cwd]`.
   */
  writeRoots?: string[];

  /** Runtime-assigned checkout for an isolated fork or descendant. Not a revocable grant or inferred from cwd. */
  isolatedWorktreePath?: string;

  /**
   * Additive extra READ roots from the `agent`-tool `readRoots` param (#662).
   * DISTINCT from {@link readRoots}: `readRoots` PINS the read scope (the
   * `afk farm` "confine to exactly these roots" path — setting it SUPPRESSES
   * read-scope inheritance in `forkSubagent`). This field instead COMPOSES with
   * the child's inherited read scope (union, in `forkSubagent`), so the fork
   * keeps its repo/worktree/state reach AND gains the named out-of-repo dirs.
   * Writes stay confined. Not the farm pin — never suppresses inheritance.
   */
  extraReadRoots?: string[];

  /**
   * Extra environment variables to inject into Bash-tool subprocess spawns
   * for THIS session. Merged into the child's env on top of `process.env`,
   * with these entries winning on collision.
   *
   * Forwarded to the dispatcher and surfaced via `ToolHandlerContext.env`
   * on every handler invocation. Per-session (not process-global) so
   * concurrent forked subagents — e.g. plugin-skill dispatches — don't
   * clobber each other's `PLUGIN_ROOT`.
   *
   * Currently consumed only by the Bash handler; other handlers are free
   * to read this same key when env-aware behavior is added.
   */
  env?: Record<string, string>;

  /**
   * Snapshot files before write_file / edit_file / patch_apply mutate them,
   * per user turn, so `rewindFiles` and `/rewind` → files/both can restore
   * them. Consumed by both the anthropic-direct and openai-compatible
   * providers. Default off; the interactive REPL turns it on unless
   * `fileCheckpoints: false` is configured (#4271).
   */
  enableFileCheckpointing?: boolean;

  /**
   * Path to a Claude Code executable. NOT currently consumed — AFK runs its own
   * provider harness and never spawns a Claude Code CLI. Reserved for future
   * SDK V2 support; has no effect today.
   */
  pathToClaudeCodeExecutable?: string;

  /** Continue the most recent persisted session in the current working directory */
  continue?: boolean;

  /**
   * Resume a specific persisted session ID.
   *
   * When set (and {@link resumeMessages} and {@link resumeHistory} are absent
   * and {@link persistSession} is not `false`), `AgentSession` automatically loads the on-disk message
   * journal for this id and seeds `resumeMessages` — so SDK consumers get the
   * same full-fidelity conversation rehydration the CLI achieves via
   * `resumeConfigFor()`. The caller's explicit `resumeMessages` or
   * `resumeHistory` always wins; passing either suppresses the auto-load.
   * `sessionId` alone never triggers it. Journal-disabled environments
   * (`AFK_MESSAGE_JOURNAL_DISABLED=1`) and subagent forks are excluded.
   */
  resume?: string;

  /**
   * Text transcript to seed providers that do not have native session
   * persistence. Native providers can ignore this and use {@link resume}.
   */
  resumeHistory?: ResumeHistoryTurn[];

  /**
   * Full-fidelity conversation to seed on resume, folded + hydrated from the
   * session's message journal (docs/message-journal.md). When present,
   * providers seed from this and IGNORE {@link resumeHistory}; each provider
   * converts it with its own `JournalAdapter.fromJournalMessages`.
   */
  resumeMessages?: JournalMessage[];

  /**
   * Durable message-journal sink for this session (or, on a subagent fork,
   * the child's journal from `parent.forSubagent(id)`). Providers wrap it in
   * a `JournalSync` and call `sync(messages)` at their commit points.
   * Absent = journaling off (disabled, tests, one-shot callers).
   */
  messageJournal?: MessageJournal;

  /** Override or seed the SDK session ID */
  sessionId?: string;

  /**
   * Contract: the key a surface installed this session's elicitation handler
   * under (`elicitationRouter.installForSession`). The ask-question gate and
   * tool look the handler up by this key, falling back to the session id.
   * Daemon ticks set it to their trace label. Identity-neutral: it never
   * changes the session id, journal, resume, presence or receipts.
   */
  elicitationKey?: string;

  /** Resume a persisted session at a specific assistant message UUID */
  resumeSessionAt?: string;

  /** Fork a resumed session into a new session ID */
  forkSession?: boolean;

  /** Persist the Claude session to disk. Defaults to true. */
  persistSession?: boolean;

  /**
   * External abort signal. When it fires the session aborts its internal
   * controller, interrupts the SDK, and subsequent {@link IAgentSession.sendMessage}
   * calls throw {@link AbortError}.
   */
  abortSignal?: AbortSignal;

  /**
   * Per-turn timeout in ms for {@link IAgentSession.sendMessage}. On expiry the
   * session's internal controller aborts (cascading to subagents) and the call
   * throws {@link TimeoutError}. Defaults to `0` (no timeout) — set explicitly
   * to enforce a per-turn deadline.
   */
  timeoutMs?: number;

  /**
   * Per-fork progress-aware idle-watchdog window in ms, applied ONLY to forked
   * sub-agent turns (v1 scope — top-level/daemon sessions are a fast-follow).
   * Fires when the child produces NO observable `OutputEvent` for this window,
   * distinct from the blunt wall-clock {@link timeoutMs} that bounds total turn
   * time. On fire the watchdog aborts the same controller `withTimeout` targets,
   * so the existing timeout-abort → partial-output path applies unchanged and
   * the termination classifies as `failed` (own-budget expiry).
   *
   * Precedence at the fork site mirrors {@link timeoutMs}:
   * `config.idleTimeoutMs ?? resolveSubagentIdleTimeoutMs()`. Unset → the
   * env-tunable default (`AFK_SUBAGENT_IDLE_TIMEOUT_MS`, default 8 min). `0`
   * disables the watchdog for this fork (the wall-clock still applies). Ignored
   * for top-level sessions, which never run through `forkSubagent`.
   */
  idleTimeoutMs?: number;

  /**
   * Harness-owned hook registry. When provided, `AgentSession` dispatches
   * `SessionStart` before the SDK query is consumed and `SessionEnd` when
   * the session closes. `SubagentManager` uses the same registry (or a
   * child-specific one) to dispatch `SubagentStart` / `SubagentStop`.
   *
   * Distinct from {@link AgentConfig.hooks}, which configures native SDK
   * hook callbacks. The two can coexist — this is harness policy; that is
   * SDK event plumbing.
   */
  hookRegistry?: HookRegistry;

  /**
   * Session-control bridge for the model-callable `exit_plan_mode` tool. When
   * present (top-level sessions), the providers register the `exit_plan_mode`
   * handler + schema while `permissionMode === 'plan'`. Absent → the tool is
   * never offered. See {@link PlanExitControls}.
   */
  planExitControls?: PlanExitControls;

  /**
   * Session-scoped `/persistent` state. Attached by `AgentSession` to
   * top-level sessions only (see `agent/persistent/wiring.ts`); forks never
   * receive it because child configs are built field-by-field.
   */
  persistentMode?: import('../persistent/state.js').PersistentModeState;

  /**
   * Witness-layer trace writer. When provided, {@link IAgentSession}
   * emits structured trace events for tool calls, hook decisions,
   * subagent lifecycle transitions, budget breaches, aborts,
   * compaction, closure, and the terminal seal. Subagent forks
   * **share** the parent's writer — child events appear in the same
   * trace file with a `subagentId` annotation in their payload.
   *
   * See `docs/philosophy/afk-contract.md` for the contract this
   * writer makes enforceable, and `src/agent/trace/` for shapes.
   *
   * Writing is the only capability a session needs here. Ending the shared
   * file's life is a separate, non-inherited capability supplied directly to
   * the `AgentSession` constructor by the writer's owner.
   */
  traceWriter?: TraceSink;

  /**
   * Live bash output tail reporter factory (issue #1506). When present, the
   * per-query dispatcher calls this once per bash invocation and attaches the
   * returned callback as `context.onBashOutputTail` so the TUI can render a
   * rolling tail of in-flight bash progress. REPL-only; absent for forks.
   */
  bashOutputTailReporter?: (toolUseId: string) => (tail: string | undefined) => void;

  /**
   * Session-scoped detach registry for the Ctrl+B bash-backgrounding contract
   * (#2542, #2735). When present, each per-query dispatcher injects it into the
   * context of every tool in DETACHABLE_TOOLS (currently bash only) so the REPL
   * Ctrl+B handler and the dispatcher share the same instance. Absent for
   * headless surfaces, subagent children, and one-shot CLI runs that have no
   * REPL to inject the result into. The registry must be cancelled by session
   * teardown via cancelAll() (Invariant:D3 — see detach-registry.ts).
   */
  detachRegistry?: import('../tools/detach-registry.js').DetachableToolRegistry;

  /**
   * Session-scoped registry for model-started background processes (`bash`
   * with `run_in_background: true`). Root interactive REPL sessions only;
   * never copied into forked child configs, so subagents get an explicit
   * "unavailable" refusal. Teardown must call `killAll()`.
   */
  processJobs?: import('../shell-jobs/process-jobs.js').ProcessJobRegistry;

  /**
   * Cascade-abort and drain in-flight subagents before the trace writer is
   * sealed.
   *
   * `AgentSession` owns the seal but holds no reference to the
   * `SubagentManager` that owns the children, so the owner supplies this hook
   * at wiring time — typically `(reason) =>
   * rootManager.abortAllAndDrain(..., reason === 'reset')`. The lifecycle
   * reason lets reusable surfaces re-arm their manager after `/clear`.
   * Awaited (and never rethrown) at the top of `dispatchSessionEndOnce`.
   *
   * Omit it and a parent that ends mid-wave seals over its live children,
   * silently dropping their terminal rows (#733). Sessions with no subagent
   * tree — forks themselves, one-shot probes — correctly leave it undefined.
   */
  drainSubagents?: (reason: string) => Promise<unknown>;

  /**
   * Returns promises for any in-flight child terminal trace emits that were
   * started (e.g. fire-and-forget cancel emits) but may not have reached the
   * writer yet. Collected by `SubagentManager` from active handle
   * `_pendingCancellationWrite` fields immediately before the seal; passed
   * into `TraceWriter.seal()` so the rows land BEFORE `session_sealed` even
   * when the drain timed out or was not configured (#3714).
   */
  getPendingChildTerminalWrites?: () => readonly Promise<void>[];

  /** Pending abandoned child streams; shutdown bounds settlement before its accounting snapshot. */
  getPendingChildBillingStreams?: () => readonly Promise<void>[];

  /**
   * Stable credential/auth source id recorded at session start.
   *
   * Passed in from CLI/surface entry points that have already resolved which
   * auth tier is active, via `credentialSourceForModel()` in
   * `src/agent/auth/credential-source.ts` (provider-aware, #4882: the id names
   * the credential of the provider serving the session model).
   * Absent for subagent forks (they inherit the parent's auth implicitly).
   * Stored in the session sidecar and emitted on `session_init_start` so
   * post-session analysis can determine which auth tier was used without
   * consulting env vars or keychains.
   */
  credentialSource?: string;
  /**
   * True when this session is a forked subagent rather than the top-level
   * session. Stamped unconditionally by `SubagentManager.forkSubagent` — the
   * single choke point every built-in fork path converges through — and never
   * set by an entry point. Direct SDK consumers that predate this marker are
   * additionally protected by shared TraceWriter identity.
   *
   * History: this field's original job was witness-trace seal ownership —
   * preventing a fork from sealing the parent's shared TraceWriter. That role
   * was superseded by the TraceSink/TraceWriter type split: seal ownership is
   * now a separate constructor parameter (`ownedTraceWriter`), and
   * `AgentConfig.traceWriter` is typed as `TraceSink` (write-only), so forks
   * cannot express `seal()` at the type level. This field remains load-bearing
   * for subagent identification (e.g. gating the session ledger off for forks,
   * distinguishing forks in trace attribution).
   */
  isSubagentFork?: true;

  /**
   * Set to `true` by `assembleChildConfig` when `injectWorkspacePreamble`
   * appended a workspace preamble block to a forked child's system prompt.
   *
   * Threaded into `AnthropicDirectQueryOptions.hasWorkspacePreamble` so
   * `composeQuerySystem` gates `splitAtWorkspacePreamble` on actual fork
   * provenance rather than scanning for a marker string that could appear in
   * any operator prompt. Absent/false = root session, no split. See #3924.
   */
  hasWorkspacePreamble?: true;

  /**
   * Model provider. Defaults to the Anthropic SDK adapter
   * (`anthropicProvider`) when omitted. Supplying a custom provider lets
   * the harness drive non-Anthropic backends without touching session
   * logic. See `src/agent/provider.ts`.
   */
  provider?: ModelProvider;

  /**
   * Opt-in tool executors for the `agent`, `skill`, and `compose` tools
   * (#3442). Default: none, so a bare `new AgentSession(config)` exposes no
   * agent/skill/compose schemas (see `SessionMetadata.reducedToolSurface`).
   * Build the bundle with `createWiredExecutors`, one bundle per session.
   *
   * Contract: mutually exclusive with {@link provider} and
   * {@link providerFactory} (the constructor throws): an injected provider
   * already carries its own executors. The session calls `executors.bind()`
   * once before provider initialization, threads the defined executors into
   * every provider it builds (including cross-family `/model` swaps), and
   * calls `executors.drain(reason)` on close/reset alongside
   * {@link drainSubagents}.
   */
  executors?: import('../session/session-executors.js').SessionExecutors;

  /**
   * Fully-wired provider factory for mid-session cross-family model switching.
   *
   * When set (and `provider` is unset), `AgentSession` installs a `ProviderRouter`
   * that calls this factory to resolve the active provider for the current model
   * — once at session initialization and again on each cross-family `/model`
   * switch (the router reuses the active inner across turns of the same family,
   * so the factory is NOT called every turn). The factory receives the model
   * string and must return a fully-wired `ModelProvider` — one with
   * `subagentExecutor`, `skillExecutor`, `composeExecutor`, `memoryStore`,
   * `mcpManager`, and permission lists already configured. This is the mechanism
   * that allows the REPL's `/model` command to switch across provider families
   * (e.g. Claude → GPT) without dropping the `agent`/`skill`/`compose` tools or
   * MCP bridges.
   *
   * Implementations that hold per-instance state (e.g. `/allow-dir` grant roots)
   * should memoize by family so repeated calls for the same family return the
   * same instance — see `createMemoizedProviderFactory` in the REPL bootstrap.
   *
   * Ignored when `provider` is explicitly set (the injected-provider path takes
   * precedence), with one exception: when a `models.fallback` model is
   * configured and the session is not a subagent fork, a session given BOTH is
   * driven through `ProviderRouter` so it can switch to the fallback. The
   * injected provider still serves its own family; the factory builds the
   * provider for any other family, so it must wire it the same way (see
   * `routesInjectedProviderForFallback`). When both are unset, `AgentSession`
   * falls back to the bare `resolveProvider` function which builds providers
   * without executor/MCP wiring — suitable for one-shot and non-interactive paths.
   *
   * @param model - The resolved model string for the upcoming turn, or
   *   `undefined` when no model has been selected yet. Matches the value that
   *   would be passed to `providerForModel()`.
   */
  providerFactory?: (model: string | undefined) => ModelProvider;

  // --- SDK adoption wave (Wave 0 shared surface) ---
  // Each field is a thin passthrough into the provider's underlying
  // request options. Guarded by buildQueryOptions so omitting them
  // preserves pre-adoption behavior.

  /**
   * Hard cost ceiling for the whole session, in USD. When the SDK detects
   * cumulative spend has crossed this threshold it aborts cleanly. Useful
   * as a safety net for the daemon + bypass-permissions posture.
   */
  maxBudgetUsd?: number;

  /**
   * Optional 80%-warning callback, preferred over the `defaultWarnBudget`
   * console notice when set. Implementors should push an operator notification
   * (e.g. Telegram push). Called at most once per session, whether the session's
   * own turn or a completed subagent reaches 80%; not called when spend goes
   * straight past 100%. A throw or rejection is swallowed.
   *
   * Wired by the Telegram session lifecycle when `maxBudgetUsd` is set and
   * `telegramChatId` is known. Absent on REPL, daemon, and one-shot sessions
   * (they retain the `console.warn` default).
   */
  warnBudget?: (runningCostUsd: number, maxBudgetUsd: number) => void;

  /**
   * Optional 100%-abort notification callback, fired once immediately before
   * the abort when the session spend first crosses `maxBudgetUsd`, whether its
   * own turn or a completed subagent crosses it.
   * Must be fire-and-forget: a notification failure must never delay or bypass
   * budget enforcement. Must never throw.
   *
   * Wired by the Telegram session lifecycle alongside `warnBudget`.
   */
  notifyBudgetAbort?: (runningCostUsd: number, maxBudgetUsd: number) => void;

  /**
   * Soft per-task token budget. When set, the SDK surfaces the remaining
   * token budget to the model so it can pace tool use. Unlike
   * {@link maxBudgetUsd} this does not forcibly abort — it just informs
   * task planning. Stored as a plain number for CLI ergonomics;
   * `buildQueryOptions` wraps it into the SDK's `{ total }` shape.
   *
   * @see https://docs.anthropic.com — `task-budgets-2026-03-13` beta header
   */
  taskBudget?: number;

  /**
   * Hard per-response output-token cap (the Messages-API `max_tokens`).
   * Resolved by `resolveMaxTokens` in the anthropic-direct provider and
   * clamped to the model's output ceiling (`maxOutputTokensFor`): an
   * over-ceiling value is reduced to the ceiling rather than sent verbatim
   * (which the API would reject with HTTP 400). Any non-finite or non-positive
   * value — including the `Number.POSITIVE_INFINITY` "model max" sentinel that
   * `parseMaxOutputTokens` emits for `--max-output-tokens max` — falls back to
   * the model ceiling.
   */
  maxOutputTokens?: number;

  /**
   * When true, the SDK streams partial assistant message chunks in addition
   * to final messages. Useful for richer TUI / bridge rendering.
   */
  includePartialMessages?: boolean;

  /**
   * When true, the SDK surfaces hook lifecycle events in the message stream
   * (PreToolUse / PostToolUse / Elicitation / etc). Complementary to the
   * harness's own {@link hookRegistry}; this is SDK-side visibility.
   */
  includeHookEvents?: boolean;

  /**
   * When true, the SDK emits human-readable progress summaries for long
   * subagent runs. Maps naturally to progress banners in the REPL and
   * incremental edits in Telegram/iMessage bridges.
   */
  agentProgressSummaries?: boolean;

  /**
   * Callback invoked when an MCP server requests elicitation (OAuth URL,
   * form field, consent prompt, etc.). When omitted the SDK auto-declines,
   * preserving current behavior. Agent-afk installs an elicitation router
   * in `src/agent/elicitation-router.ts` that the CLI wires to a REPL
   * prompt; bridges can install their own handler.
   */
  onElicitation?: OnElicitation;

  /**
   * When true (the default), the provider automatically waits for the
   * OAuth subscription reset and replays the in-flight turn instead of
   * surfacing a raw 429 error. Set to false to disable auto-resume and
   * surface the error immediately after showing the usage-limit card.
   */
  autoResumeOnUsageLimit?: boolean;

  /**
   * Set ONLY by `ProviderRouter` when it builds an inner provider for a
   * session that has a `models.fallback` model to switch to. Tells the retry
   * tiers to emit `model.fallback_request` instead of parking (`paused`) or
   * failing, provided nothing has been yielded for the turn yet. Never set by
   * users, config files, or env.
   *
   * The router passes a FUNCTION so the answer is live: an inner provider can
   * outlive the state it was built under (a same-endpoint `/model` change is
   * forwarded without a rebuild), and a frozen `true` would then ask to fall
   * back to the model already in use. Read it only through
   * `isModelFallbackArmed` (providers/shared/model-fallback-armed.ts).
   */
  modelFallbackArmed?: boolean | (() => boolean);

  // --- Awareness metadata (Phase 1: get_runtime_state) ---
  // Pure metadata fields surfaced through the `get_runtime_state` tool's
  // `self` view. All optional — top-level sessions leave them undefined and
  // the snapshot reports `null` for the missing values. Populated by
  // `SubagentManager.forkSubagent` + `SubagentExecutor` for forked children
  // so subagents can introspect their place in the topology.

  /**
   * User-facing execution surface that produced this session (the same value
   * the provider stores at `opts.surface`). Set by each top-level entrypoint
   * (REPL → 'cli', `afk chat` → 'cli', daemon/scheduler → 'daemon', Telegram →
   * 'telegram'); forked subagents inherit the parent's value. Persisted to the
   * witness trace as `origin` on `session_init_start` so trace-only analysis can
   * distinguish cli/telegram/daemon. Distinct from the JSONL telemetry
   * `surface: 'afk'|'plugin'` provenance tag. Optional/back-compat — undefined
   * maps to `origin: 'unknown'`.
   */
  surface?: Surface;

  /** Parent session ID when this session was forked as a subagent. */
  parentSessionId?: string;

  /**
   * Root session ID — the depth-0 session that owns the outcome record.
   *
   * Set once on a depth-1 child (to the root's sessionId) and inherited
   * unchanged by all deeper descendants. A depth-1 child with no grandchildren
   * sets this equal to `parentSessionId`; a grandchild's `rootSessionId` is
   * its grandparent's id, not its immediate parent's. Child-attribution uses
   * this to credit commit SHAs and PR URLs to the root record rather than to
   * an intermediate session id that never writes a sidecar.
   *
   * Undefined on top-level (depth-0) sessions — `parentSessionId` is also
   * undefined there, so hooks can treat both as the "no attribution" signal.
   */
  rootSessionId?: string;

  /**
   * This session's own subagent id when it was forked as a subagent — the
   * `SubagentHandle.id` assigned by `SubagentManager.forkSubagent`. Set on the
   * child config at the fork site (subagent.ts); undefined for a top-level
   * session. Threaded into the provider loop so the witness `tool_call`
   * started/completed events emitted by this session carry `subagentId`,
   * letting `afk trace show` attribute which child ran which tool when a fork
   * writes into the shared parent trace file (a child resumes the parent's
   * sessionId, so `sessionId` alone cannot disambiguate). Matches the id on the
   * `subagent_lifecycle.started` event for cross-correlation.
   */
  subagentId?: string;
  /** Witness-only local turn UUID captured at tool-driven fork time. */
  parentTurnId?: string | undefined;

  /**
   * Central per-result tool-output byte cap for THIS session's dispatcher, in
   * UTF-8 bytes (#661). Set UNCONDITIONALLY to {@link
   * import('../tools/handlers/_output-cap.js').MODEL_CAP_BYTES} by
   * `SubagentManager.forkSubagent` for EVERY forked child — the single choke
   * point through which the agent-tool, skill, and compose fork paths all
   * create their child session — so the provider's `buildDispatcher` can arm
   * the dispatcher's `maxOutputBytes` backstop declaratively from this value.
   *
   * This is the explicit "I am a forked subagent" signal that REPLACES the
   * prior `parentSessionId !== undefined` heuristic: `parentSessionId` is
   * undefined for forks whose parent carries no sessionId (a skill-forked
   * child built with `createStubParentSession`, plus every subagent it in turn
   * dispatches), so keying the cap on it left those descendants uncapped and
   * exposed to the tool-output-overflow crash class. Because `forkSubagent` is
   * the sole path to a child `AgentSession` and the top-level session is
   * ALWAYS constructed via `new AgentSession(...)` directly at the entry
   * points (never through `forkSubagent`), a value here means "forked child"
   * and its absence means "top-level" — so the top-level session is never
   * capped. Fork-only, like `subagentId`/`depth`/`isNonInteractive` above;
   * undefined on a top-level session ⇒ dispatcher `maxOutputBytes` unset ⇒ no
   * central capping (behavior unchanged).
   */
  subagentToolOutputCapBytes?: number;

  /** Nesting depth assigned at fork (0-indexed). Top-level → undefined. */
  depth?: number;

  /**
   * Maximum allowed nesting depth at fork time.
   *
   * Contract: an explicit value here (and on SubagentExecutorContext /
   * SkillExecutorContext) wins over `AFK_MAX_NESTING_DEPTH` and is NOT
   * checked against `MAX_NESTING_DEPTH_CEILING` — the ceiling guards the
   * env-parsed default only. An embedder that sets this field owns the
   * fan-out consequences. Not reachable from model tool-call input: neither
   * parseAgentInput nor parseSkillInput accepts a depth field.
   */
  maxDepth?: number;

  /** Phase enforcement tag inherited from `ForkSubagentOptions.phaseRole`. */
  phaseRole?: 'read-only' | 'read-write';

  /**
   * When true, the session is a skill-dispatch sub-agent (forked by
   * `SkillExecutor` or the user-skill handler in `skills/user-skills.ts`).
   * Providers use this flag to omit the `SLASH_COMMAND_ROUTING_PROMPT`
   * paragraph and to strip the `ask_question` escape-hatch tool from the
   * assembled toolset. Skill sub-agents receive a "Run the <name> skill"
   * directive (no `<command-name>` tag); without these adjustments the routing
   * instruction and the ask_question tool push them to ask the operator "which
   * skill?" instead of engaging with the SKILL.md body in their system prompt.
   *
   * Default: `false` (main sessions keep the routing instruction and tool).
   */
  isSkillDispatch?: boolean;

  /**
   * Name of the skill this session was forked to execute — set alongside
   * `isSkillDispatch` at every skill fork site.
   *
   * Contract: providers pass it to `buildSkillManifest` as `excludeName`, so the
   * fork's own entry is omitted from the skills catalogue in its system prompt.
   * Without it the fork reads a catalogue entry describing the very task it was
   * given, under a "prefer a skill" preamble, and re-dispatches itself instead
   * of executing its SKILL.md body. Scope: suppresses the affordance one level
   * down only — a fork that dispatches a plain `agent` which then calls the same
   * skill is NOT covered (the grandchild carries no skill identity). That gap is
   * bounded by the nesting depth cap and left deliberately unfixed rather than
   * threading skill identity through every child-config path.
   *
   * Default: `undefined` (main sessions see the complete manifest).
   */
  skillDispatchName?: string;

  /**
   * When true, the session is an unnamed (bare `agent` tool) subagent dispatch
   * — i.e. one built by `buildChildConfig` with `namedAgent === undefined`.
   *
   * Providers use this flag in `resolveToolSystemPrompt` to return an empty
   * string rather than the full tool conventions block.  The conventions are
   * already embedded in `UNNAMED_SUBAGENT_WORKER_PROMPT` (which becomes
   * `config.systemPrompt` for these sessions via `composeUnnamedWorkerPrompt`),
   * so prepending `toolBase` again would duplicate `TOOL_SYSTEM_PROMPT_BASE` in
   * the assembled system prompt (#3359).
   *
   * Default: `undefined` / `false` (all other sessions get `toolBase`).
   */
  isUnnamedWorker?: boolean;

  /**
   * When true, the session is a named-agent sub-agent (forked by `buildChildConfig`
   * with a non-undefined `namedAgent`). Providers use this flag in
   * `resolveToolSystemPrompt` to return base-only conventions (or read-only
   * conventions when `isReadOnlyAgent` is also true) rather than the full
   * interactive compound. Named agents cannot receive slash commands,
   * bash-passthrough blocks, background-subagent results, queued user messages,
   * or peer messages — those blocks are delivered only to top-level interactive
   * sessions (#5309). They also never host the skill manifest at 78 k chars; the
   * manifest gate (`includeSkillManifest`) covers that path.
   *
   * Default: `undefined` / `false`.
   */
  isNamedAgent?: boolean;

  /**
   * When true (and `isNamedAgent` is also true), the session's granted tool
   * surface has no edit_file, write_file, or bash. Used by
   * `resolveToolSystemPrompt` to return `TOOL_SYSTEM_PROMPT_READONLY` instead
   * of `TOOL_SYSTEM_PROMPT_BASE` so the model is not instructed to prefer tools
   * it cannot call (#5312).
   *
   * Default: `undefined` / `false`.
   */
  isReadOnlyAgent?: boolean;

  /**
   * Effective tool allowlist for a named-agent sub-agent, captured at config-
   * build time from `effectiveAllowedTools` (the intersection of the agent's
   * declared `tools:` and any parent cage). Set only when `isNamedAgent=true`
   * and the agent declares a `tools:` list; `undefined` means inherit-all.
   *
   * Used by `resolveMemorySystemPrompt` to derive the memory-prompt tier from
   * the actual tool grant rather than the flag-based heuristic — if
   * `memory_update` is absent from this list the model must not be told it can
   * call it (#5310).
   *
   * Not set on unnamed workers or skill-dispatch sub-agents (they have their
   * own grant paths).
   */
  namedAgentGrantedTools?: readonly string[];

  /**
   * When true, the session runs on a non-interactive surface where no human is
   * available to answer an `ask_question` elicitation — the daemon, a
   * scheduler/cron-launched task, or a one-shot `afk chat` invocation. On these
   * surfaces no elicitation handler is installed (see `elicitation-router.ts`),
   * so an `ask_question` call can only auto-decline; offering the tool merely
   * lets the model burn a turn calling something that structurally cannot
   * succeed. Providers therefore strip `ask_question` from the assembled
   * toolset, forcing the model to proceed on a stated assumption or emit a
   * Blocked terminal state instead.
   *
   * Parallels the structural `ask_question` strip already applied for
   * skill-dispatch sub-agents (`isSkillDispatch`), but is intentionally
   * narrower: ONLY `ask_question` is removed.
   *
   * Interactive surfaces (REPL, Telegram) leave this unset so a human can still
   * be asked even when away-from-keyboard. Forked sub-agents default this to
   * `true` (see `subagent.ts`): a sub-agent has no human relationship of its own
   * and must return Blocked/Asking findings to its parent rather than eliciting
   * the operator directly. Callers may override a fork with
   * `isNonInteractive: false`.
   *
   * Default: `false`.
   */
  isNonInteractive?: boolean;

  /**
   * When true, the session is a trusted top-level interactive surface (REPL
   * or Telegram) where a human can answer LSP install consent prompts. Set
   * explicitly only in `bootstrap-session-builder.ts` (REPL) and
   * `session-manager.session-builder.ts` (Telegram). Never set on daemon,
   * cron, one-shot CLI, or forked subagents — the dispatcher enforces that
   * contract structurally by AND-ing out `parentSessionId`/`subagentId`/
   * `isNonInteractive` regardless of what is passed here.
   */
  lspInstallAllowed?: boolean;

  /**
   * Opt-in automatic compaction. When the context window fills past the
   * configured threshold, `compact()` fires automatically at the next idle
   * turn boundary (no tool call in flight, not already compacting).
   *
   * - `false` (default) — disabled; compact only via `/compact` or
   *   `session.compact()` programmatically.
   * - `true` — enabled with the default threshold of 0.90 (90%).
   * - `{ threshold: 0.85 }` — enabled with a custom fraction (0–1 exclusive).
   *
   * The threshold is evaluated against
   * `contextWindowTokensUsed(usage) / contextLimit` from the last completed
   * turn — i.e. the LAST ROUND's window occupancy (input + output + cache_read
   * + cache_creation for that single call), not a sum across the turn's
   * rounds. Summing the accumulated fields would double-count: input/output
   * accumulate across rounds while the cache counts are last-round-only, and
   * the latest cache_read already contains the earlier rounds' tokens.
   * Auto-compaction is guarded by
   * `abort.isIdle()` so it never fires while a turn is in flight, and
   * by the existing re-entrance lock in `compact-handler.ts`.
   */
  autoCompact?: boolean | { threshold: number };

  /**
   * Telegram chat id for this session — set by the Telegram session manager
   * before calling `createSession` so the `TelegramBgResultNotifier` can push
   * background job notifications to the originating chat rather than falling
   * back to the bot-global default notify targets.
   *
   * Telegram-scoped only: never set on REPL, daemon, or one-shot sessions.
   */
  telegramChatId?: number;

  /**
   * Telegram topic thread id for this session — set alongside `telegramChatId`
   * when the originating message arrived in a non-General supergroup topic.
   * Threaded to `TelegramBgResultNotifier` so background job push notifications
   * land in the correct topic thread rather than falling through to General.
   *
   * Telegram-scoped only: never set on REPL, daemon, or one-shot sessions.
   */
  telegramThreadId?: number;

  /**
   * Per-session idle-wake callback for the Telegram surface. When set,
   * `createTelegramSessionFactory` wires it as `bgNotifier.onInjectable` so
   * a settled background subagent automatically wakes the idle session instead
   * of waiting for the next user message. Mirrors the REPL's `tryAutoResume`
   * path in `loop-iteration.ts`.
   *
   * Set by `SessionManager` from `SessionManagerOptions.onInjectableForRoute`
   * immediately before calling `createSession`. Telegram-scoped only.
   */
  telegramOnInjectable?: () => void;

  /**
   * In-process custom tools available to the session. Each entry is created
   * via the `tool()` helper and provides both a JSON-schema `AnthropicToolDef`
   * (so the model knows the tool exists) and a validated `ToolHandler`
   * (so the dispatcher can execute it).
   *
   * Forwarded to the provider ONLY on the bare `resolveProvider` fallback path
   * (neither `provider` nor `providerFactory` set) — the common library
   * `query()` case. When `provider` (injected) or `providerFactory` is supplied,
   * that provider owns its own tool wiring and these `customTools` are NOT
   * auto-forwarded; register them on the injected/constructed provider yourself.
   * See `resolveProvider` (`src/agent/providers/index.ts`) and `agent-session.ts`.
   *
   * Permission gate and PreToolUse/PostToolUse hooks apply identically to
   * custom tools and built-in tools (no bypass). When an `allowedTools`
   * allowlist is configured, custom-tool names are unioned into it
   * automatically (see `withCustomToolsAllowed`), so registering a custom tool
   * is the grant — it is not denied by the gate.
   */
  customTools?: import('../tools/custom-tool.js').CustomToolDef[];
}
