/**
 * Shared types for the session-level tool system.
 *
 * Re-exports `ToolCall` and `ToolResult` from the provider boundary so
 * tool handlers and the session dispatcher don't import from
 * `providers/anthropic-direct/` directly.
 *
 * @module agent/tools/types
 */

export type { ToolCall } from '../providers/anthropic-direct/types.js';
export type { ToolResult, RenderHints } from '../providers/shared/tool-result.js';
export type { AnthropicToolDef } from '../providers/anthropic-direct/types.js';
export type { ToolDispatcher } from '../providers/anthropic-direct/tool-dispatcher.js';

import type { ToolResult } from '../providers/shared/tool-result.js';
import type { TraceSink } from '../trace/index.js';
import type { TurnTrace } from '../providers/shared/turn-trace.js';
import type { SpawnedPidRegistry } from './handlers/pid-registry.js';
import type { UserAttention } from './user-yield.js';
import type { DetachableToolRegistry } from './detach-registry.js';
import type { ProcessJobRegistry } from '../shell-jobs/process-jobs.js';
import type { FileCheckpointRegistry } from '../file-checkpoint/file-checkpoint.js';

/**
 * Per-invocation context forwarded to every tool handler.
 *
 * All fields are optional so callers that don't set a field retain the
 * same behavior as before this type was introduced (back-compat default).
 *
 * Containment model:
 *   - `resolveBase` anchors relative-path resolution and is the
 *     non-revocable session anchor.
 *   - `readRoots`  gates read-class tools  (read_file, glob, grep,
 *     list_directory). Defaults to `[resolveBase]` when unset.
 *   - `writeRoots` gates write-class tools (write_file, edit_file).
 *     Defaults to `[resolveBase]` when unset.
 *   - A path is allowed if it falls inside ANY root in the list.
 */
export interface ToolHandlerContext {
  /** Path-resolution anchor for relative paths. */
  resolveBase?: string;
  /**
   * @deprecated Use `resolveBase` instead. Populated at runtime as a direct
   * alias of `resolveBase` for back-compatibility with custom tools that read
   * `context.cwd`. Will be removed in 8.0.0.
   *
   * `context.cwd` was removed in #2748 as an internal clean-up. It reaches the
   * public npm surface via the exported `tool()` API (`custom-tool.ts`), making
   * the removal a silent breaking change for JS consumers. This alias restores
   * the field so existing third-party tools continue to work; migrate to
   * `context.resolveBase` before the next major version.
   */
  cwd?: string;

  /**
   * Allowed roots for read-class tools (read_file, glob, grep,
   * list_directory). Defaults to `[resolveBase]` when unset.
   */
  readRoots?: string[];
  /**
   * Allowed roots for write-class tools (write_file, edit_file) and bash
   * spawn cwd. Defaults to `[resolveBase]` when unset.
   */
  writeRoots?: string[];
  /** Independent checkout boundary; bypass and write grants cannot widen it. */
  isolatedWorktreePath?: string;
  /**
   * Extra environment variables to inject into Bash-tool subprocess
   * spawns. Merged into the child's env on top of `process.env`, with
   * these entries winning on collision.
   *
   * Used by `executePluginSkill` to inject `PLUGIN_ROOT=<plugin.path>`
   * so that shell commands inside plugin SKILL.md bodies — e.g.
   * `python3 "${PLUGIN_ROOT}/scripts/foo.py"` — resolve correctly.
   * Per-context (not per-process) so concurrent plugin-skill subagents
   * don't clobber each other's PLUGIN_ROOT.
   *
   * Tool handlers other than Bash currently ignore this field; if a
   * future handler needs env-aware behavior, it can read this same key.
   */
  env?: Record<string, string>;
  /**
   * When true, grant-based containment is bypassed (not credential or
   * isolated checkout checks). Set by the dispatcher when the session
   * runs in `bypassPermissions` mode. This is the single switch that makes
   * "bypass" actually skip the path-approval prompt AND the handler containment
   * throw. Default (unset) enforces containment against the granted roots.
   */
  allowAll?: boolean;
  /**
   * Witness-layer trace writer. Forwarded from the session dispatcher so
   * tool handlers can emit domain-specific trace events (e.g. `browser_event`)
   * without knowing about the session's full trace plumbing.
   *
   * Optional — handlers that don't emit trace events ignore this field.
   * Never required: missing writer is a no-op at the emit helper level.
   */
  traceWriter?: TraceSink;
  /**
   * Stable identifier for the current tool use block. Correlates handler-emitted
   * trace events with the surrounding `tool_call` started/completed records.
   * Populated by the dispatcher from `ToolCall.id`; absent for inline test
   * invocations that construct a context without a live dispatch cycle.
   */
  toolUseId?: string;
  /**
   * Session id of the session executing this tool call. Forwarded by the
   * dispatcher from its construction-bound id.
   *
   * Consumed by the human-blocking handlers (`ask_question`, `exit_plan_mode`),
   * which pass it into `elicitationRouter.route()` so the router can stamp a
   * `blockedSince` marker on THIS session's presence file while the operator is
   * being prompted. The router is module-scope and a process can host several
   * concurrent top-level sessions, so the id has to arrive per-call — there is no
   * safe process-global "current session".
   *
   * Optional: absent for inline test invocations and for dispatchers constructed
   * without a session id, in which case the blocked marker is simply not written.
   */
  sessionId?: string;
  /**
   * Fork identity, forwarded from the dispatcher (all undefined on a
   * top-level session). `rootSessionId` is the depth-0 SDK id whose journal
   * dir holds every descendant's `subagents/<subagentId>.jsonl`;
   * `subagentId` is this fork's own handle; `parentSessionId` is the
   * dispatching session (the root id at depth 1, a sibling handle deeper).
   * Consumed by read_journal's `current`/`self`/`parent` aliases.
   */
  rootSessionId?: string;
  subagentId?: string;
  parentSessionId?: string;
  /** {@link AgentConfig.elicitationKey}; ask_question routes by it before `sessionId`. */
  elicitationKey?: string;
  /** Trusted top-level interactive install eligibility; still requires live human consent. */
  lspInstallAllowed?: boolean;
  /**
   * Session-scoped registry of PIDs spawned by the bash tool.
   *
   * When present, `evaluateProcess` in the `wait_for` handler restricts PID
   * probing to PIDs that appear in this registry — i.e. child processes that
   * this session actually spawned. Any PID not in the registry is rejected
   * with `blocked: true` so the model cannot probe arbitrary host processes.
   *
   * All current session construction paths supply this field. When absent,
   * the pre-registry behaviour is preserved: any PID > 1 is probed.
   */
  spawnedPidRegistry?: SpawnedPidRegistry;
  /**
   * Live output tail callback for the bash tool (issue #1506).
   *
   * When present, the bash handler creates a RollingTailBuffer and feeds it
   * every stdout/stderr chunk during execution. The buffer calls this callback
   * (throttled to ~300 ms) with a snapshot of the last N sanitized output lines
   * so the TUI can render in-flight progress without waiting for the command to
   * finish. Called with `undefined` when the command completes or is aborted so
   * the TUI knows to erase the tail from the overlay.
   *
   * Contract:
   *   - Ephemeral display ONLY. The tail snapshot is NEVER forwarded to the
   *     model or stored in conversation history. Only the completed output from
   *     the bash handler's accumulator reaches the model.
   *   - Optional. When absent, the bash handler behaves exactly as before.
   *   - The callback must not throw — the bash handler swallows any exception
   *     from this callback to preserve the "never blocks execution" guarantee.
   */
  onBashOutputTail?: (tail: string | undefined) => void;
  /**
   * Operator-attention probe for the yield contract (see `./user-yield.ts`).
   *
   * Attached by the dispatcher ONLY for tools in `YIELDABLE_TOOLS` and only on
   * top-level interactive sessions. A yieldable handler checks it and, when the
   * operator has a queued message, stops early and tells the model to end its
   * turn. Absent for every non-yieldable tool (bash never sees it), for
   * subagents, and for headless surfaces.
   */
  userAttention?: UserAttention;
  /**
   * Detach registry for the Ctrl+B backgrounding contract (#2542).
   *
   * Attached by the dispatcher ONLY for tools in `DETACHABLE_TOOLS` and
   * only on interactive sessions that have a detach registry wired. A
   * detachable handler calls `register(toolUseId)` to obtain a
   * {@link import('./detach-registry.js').DetachToken}, polls
   * `token.shouldDetach()`, and on fire returns `token.detachResult()` while
   * keeping the underlying operation alive, then calls `token.deliver()` when
   * the operation eventually completes.
   *
   * Absent for non-detachable tools, subagents, and headless surfaces.
   */
  detachRegistry?: DetachableToolRegistry;
  /**
   * Registry for model-started background processes (`bash` with
   * `run_in_background: true`). Attached by the dispatcher to `bash` only, and
   * only on root interactive sessions that wire one. Absent for subagent
   * children, Telegram, daemon and one-shot runs, where the bash handler
   * refuses background launches with an explicit "unavailable" error.
   */
  processJobs?: ProcessJobRegistry;
  /**
   * File-checkpoint registry for the current user turn.
   *
   * When present (i.e. when `enableFileCheckpointing` is true), write-class
   * tool handlers (`write_file`, `edit_file`, `patch_apply`) call
   * `registry.snapshotFile(absPath)` BEFORE mutating the file so that
   * `rewindFiles(turnId)` can restore the pre-turn state later.
   *
   * Absent when file checkpointing is disabled or when no sessionId is
   * available (headless one-shot runs). The first snapshot of a path in a
   * given turn wins; subsequent calls for the same path are no-ops.
   *
   * Bash-made file mutations are NOT tracked (out of scope).
   */
  fileCheckpoint?: FileCheckpointRegistry;
  /**
   * When true, the bash handler asks for the OS-level `read-only` sandbox
   * policy regardless of what `AFK_BASH_SANDBOX` says. Forwarded from the
   * dispatcher's `readOnlyBash` flag, so it covers every bash spawn of a
   * read-only child (git-investigator, read-only skills and compose nodes).
   *
   * On a host with no sandbox mechanism the command runs WITHOUT filesystem
   * isolation and a warning is shown, unless `AFK_BASH_SANDBOX` explicitly
   * requires a sandbox. See `resolveSandbox` in `handlers/bash.spawn.ts`.
   *
   * Absent (or false) on write-capable surfaces — the ambient `AFK_BASH_SANDBOX`
   * value governs normally.
   */
  readOnlyBash?: boolean;
  /**
   * The active turn's witness bracket. When present, human-blocking handlers
   * (`ask_question`, `exit_plan_mode`, `clipboard`) record the wall-clock
   * duration of each elicitation call via {@link TurnTrace.addAwaitingUser}
   * so that `loop_end` can report `awaitingUserMs` separately from the total
   * `durationMs`. Absent for headless surfaces and test invocations where no
   * `TurnTrace` was created.
   */
  turnTrace?: TurnTrace;
}

/**
 * A tool handler function. Receives the model's decoded JSON input, a
 * per-turn cancellation signal, and an optional per-session context.
 * Returns a `ToolResult` with the content to feed back to the model.
 * May throw — the `SessionToolDispatcher` catches and wraps as `{ isError: true }`.
 */
export type ToolHandler = (
  input: unknown,
  signal: AbortSignal,
  context?: ToolHandlerContext,
) => Promise<ToolResult>;

/**
 * Returns `true` when a tool call is safe to run concurrently with other
 * safe calls in the same batch. The `input` parameter is provided for
 * future input-dependent classification (e.g., read-only bash commands).
 */
export type ConcurrencyClassifier = (
  toolName: string,
  input?: unknown,
) => boolean;
