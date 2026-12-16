import * as readline from 'node:readline';
import type { LiveNarrator } from '../../narration/live-narrator.js';
import type { TraceSink } from '../../../agent/trace/index.js';
import { statSync } from 'node:fs';
import { getQuotaSnapshot } from '../../../agent/quota-cache.js';
import type { HookRegistry } from '../../../agent/hooks.js';
import type { PreviewDiffRef } from '../../../agent/tools/hooks/edit-preview-hook.js';
import type { SessionRef } from '../../../agent/session-ref.js';
import type { MemoryStore } from '../../../agent/memory/index.js';
import type { StateStore } from '../../../agent/state/state-store.js';
import type { AgentModelInput } from '../../../agent/types.js';
import type { PermissionMode } from '../../../agent/types/sdk-types.js';
import type { BackgroundAgentRegistry } from '../../../agent/background-registry.js';
import type { BackgroundSummarizer } from '../../../agent/background-summarizer.js';
import type { SubagentControl } from '../../../agent/tools/subagent-executor.js';
import type { DetachableToolRegistry } from '../../../agent/tools/detach-registry.js';
import type { ProcessJobRegistry } from '../../../agent/shell-jobs/process-jobs.js';
import type { SubagentManager } from '../../../agent/subagent.js';
import type { SlashContext, SessionStats, ResumeSwapResult, ThinkingUiMode } from '../../slash/types.js';
import type { StoredSession } from '../../session-store.js';
import type { StatusLine } from '../../status-line.js';
import type { ReplRenderer } from './repl-renderer.js';
import type { ResolvedResumeTarget } from '../../resume-session.js';
import { contextLimitFor } from '../../model-limits.js';
import { ContextSampler } from '../../context-sampler.js';
import type { GitStatusSampler } from '../../git-status-sampler.js';
import { formatTurnSparkline } from '../../render/context-sparkline.js';
import { quotaWindowsFromRecord, quotaWindowsFromSnapshot } from '../../quota-indicator.js';
import { readUsageRecord, ANTHROPIC_OAUTH } from '../../../agent/usage/usage-snapshot.js';
import { setUsageAwareness } from '../../../agent/usage/usage-awareness-toggle.js';
import { palette } from '../../palette.js';
import { replayTurns } from './turn-record-renderer.replay.js';

/**
 * Result of a mid-session resume swap attempt.
 * Canonical definition lives in `slash/types.ts` (neutral layer).
 * Re-exported here so existing imports from this module continue to work.
 */
export type { ResumeSwapResult } from '../../slash/types.js';

/**
 * Hydrate `stats` from a `StoredSession` payload. Extracted as a shared
 * helper to keep `bootstrap.ts` (initial load) and `resume-swap.ts`
 * (mid-session swap) in sync — divergence caused bootstrap to miss
 * `stats.model` while swap set it, and neither set `stats.sessionStartTime`
 * consistently.
 *
 * Callers own any fields that are NOT derived from the stored payload
 * (e.g. `cwd`, `permissionMode`, `turnCosts`, `turnTokens` on initial bootstrap
 * may be managed differently).
 */
export function reseedStatsFromStored(
  stats: SessionStats,
  stored: StoredSession,
  resumeId: string,
): void {
  stats.totalTurns = stored.totalTurns;
  stats.totalCostUsd = stored.totalCostUsd;
  stats.unpricedTurns = stored.unpricedTurns ?? 0;
  stats.totalTokens = stored.totalTokens;
  stats.totalDurationMs = stored.totalDurationMs;
  stats.turns = [...stored.turns];
  stats.sessionId = stored.sessionId ?? resumeId;
  stats.name = stored.name;
  if (stored.nameExplicit) stats.nameExplicit = true;
  if (stored.nameExplicit && stored.displayName) stats.displayName = stored.displayName;
  stats.model = stored.model;
  // External constraint: legacy stored sessions saved before `startedAt`
  // was added lack the field, deserializing as undefined despite the type.
  // Default to now so the status-line duration is 0, not NaN.
  stats.sessionStartTime = stored.startedAt ?? Date.now();
  // Defense-in-depth: hydrate usageAwareness so the resume path stays in sync
  // even if the config bootstrap path is skipped or extended in the future.
  if (stored.usageAwareness !== undefined) {
    stats.usageAwareness = stored.usageAwareness;
    setUsageAwareness(stored.usageAwareness);
  }
}

/**
 * True iff `p` exists AND is a directory. A stored cwd that resolved to a
 * regular file (or a broken symlink) must NOT be used as a working directory,
 * so we stat rather than existsSync. Any stat error (ENOENT, EACCES, race)
 * degrades to false, so the caller falls back to process.cwd().
 */
function isExistingDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the effective working directory for a (possibly resumed) interactive
 * session. Precedence:
 *   1. An explicit `--worktree` override (`extrasCwd`) ALWAYS wins.
 *   2. Otherwise, fall back to the resumed session's stored cwd — but ONLY when
 *      it still exists on disk as a directory. A resumed session should run in
 *      the directory it was saved in (e.g. an `afk --worktree` session later
 *      `/fork`'d or `--resume`'d), not wherever the shell happens to be. A
 *      cleaned-up worktree degrades safely (the stored cwd is ignored, caller
 *      falls back to `process.cwd()`).
 *
 * Returns `undefined` when neither source applies, so callers keep their
 * existing `?? process.cwd()` fallback. Because it defaults to `extrasCwd` when
 * there is no resume override, this is a safe drop-in — behavior only changes
 * for a resume whose stored cwd still exists.
 *
 * Extracted as a pure helper (rather than inlined in bootstrap) so the
 * precedence contract is unit-testable in isolation from the heavy session
 * construction path.
 */
export function resolveResumeCwd(
  extrasCwd: string | undefined,
  storedCwd: string | undefined,
): string | undefined {
  if (extrasCwd !== undefined) return extrasCwd;
  if (storedCwd !== undefined && isExistingDir(storedCwd)) return storedCwd;
  return undefined;
}

/**
 * Print a full conversation replay immediately after the resume banner, so a
 * human reorienting in a wiped terminal sees the entire prior exchange.
 *
 * Source order: the message journal first (`replayJournal`,
 * turn-record-renderer.replay.journal.ts), which re-renders the full
 * conversation (markdown, tool calls, tool results, pre-compaction history,
 * `/fork` parents) through the live StreamRenderer; the sidecar `turns[]`
 * replay (`replayTurns`) only when there is no journal to render from. The
 * sidecar user texts are passed as hints so the journal replay shows exactly
 * what the human typed rather than harness-preamble-wrapped messages.
 *
 * Writer transport: caller passes `CompletionWriter` (mutable). At bootstrap
 * the writer is `console.log` (compositor not yet armed); at mid-session
 * /resume swap the writer is `compositor.commitAbove` (the persistent
 * compositor is armed). `.fn` is read lazily on each line, so a transport
 * swap while the (now async) replay is running still routes correctly.
 *
 * Best-effort: returns silently when neither source has anything to show
 * (legacy sidecars from before turn-record persistence with no journal).
 */
export async function printResumeBanner(stats: SessionStats, writer: CompletionWriter): Promise<void> {
  // Invariant: lazy import. shared.ts is imported by light commands (e.g.
  // `afk whatif` takes REPL_SPINNER_OPTIONS from here); a static import would
  // drag the whole StreamRenderer graph into their startup and module mocks.
  const { loadReplayTurns, renderReplayTurns } = await import('./turn-record-renderer.replay.journal.js');
  const journalTurns = loadReplayTurns(stats.sessionId, stats.turns.map((t) => t.user));
  const count = journalTurns?.length ?? stats.turns.length;
  if (count === 0) return;

  // Print a framed header, the full replay, then a closing footer. All
  // output routes through writer.fn so the compositor transport (commitAbove
  // at mid-session, console.log at bootstrap) is chosen by the caller — not
  // hard-coded here. See the docblock above for the transport rationale.
  writer.fn(palette.dim(`  ─── Resuming session (${count} turn${count === 1 ? '' : 's'}) ───`));
  if (journalTurns) await renderReplayTurns(journalTurns, writer);
  else replayTurns(stats.turns, writer.fn);
  writer.fn(palette.dim('  ─── End of history ───'));
}

/**
 * Canonical definition lives in `slash/types.ts` (neutral layer) to avoid the
 * upward import that would result from defining it here. Re-exported for
 * backward compat — existing imports from this module continue to work.
 */
export type { ThinkingUiMode } from '../../slash/types.js';

export interface CliOptions {
  /**
   * Model argument from `-m, --model`. Short aliases (opus/sonnet/haiku/…)
   * expand at session-build time; unknown strings (e.g. `auto`, full
   * `claude-*` IDs) pass through so the value the SDK/proxy sees is exactly
   * what the user typed.
   */
  model: AgentModelInput;
  maxTurns: string;
  thinking?: string;
  /**
   * `--thinking-ui` display mode. Optional at the CLI layer: the Commander
   * option carries no static default, so this is `undefined` until the action
   * handler resolves the flag > `AFK_THINKING_UI` env > `interactive.thinkingUi`
   * config > `'live'` precedence (see `resolveThinkingUi`) and assigns it back.
   */
  thinkingUi?: ThinkingUiMode;
  /**
   * `--theme` color palette: `'dark' | 'light' | 'umber' | 'auto'`. Optional — the
   * Commander option carries no static default, so this is `undefined` until
   * the action handler resolves the flag > `AFK_THEME` env > `theme` config
   * precedence (see `resolveThemeMode`) and applies it. Kept as a plain union
   * (rather than importing `ThemeMode`) to avoid coupling the options shape to
   * the theme module.
   */
  theme?: 'dark' | 'light' | 'umber' | 'auto';
  effort?: string;
  maxOutputTokens?: string;
  resume?: string;
  continue?: boolean;
  debug?: boolean;
  /**
   * `--permission-mode <mode>` — explicit permission mode from the CLI flag.
   * Takes precedence over `afk.config.json` `permissionMode`.
   */
  permissionMode?: PermissionMode;
  /**
   * `--worktree [branch]` flag. `true` when the flag was passed without a value
   * (auto-named branch). String when the user supplied a branch name.
   * `undefined` when the flag was not passed.
   */
  worktree?: string | true;
  /**
   * Commander emits `worktreeAutoname: false` when `--no-worktree-autoname`
   * is passed and leaves it `true` (or undefined, which is treated as true)
   * otherwise. Only consulted when `worktree === true` — explicit branch
   * names already opt out of auto-naming by definition.
   */
  worktreeAutoname?: boolean;
  /**
   * `--worktree-base <ref>` — override the base git ref for the new worktree
   * (e.g. `origin/main`, a tag, or a SHA). Remote-tracking refs are fetched
   * before creation. Falls back to `AFK_WORKTREE_BASE`, then
   * `interactive.worktreeBase`. When none is set, AFK defaults to the remote's
   * default branch (origin/main); pass `HEAD` to base on the local checkout.
   */
  worktreeBase?: string;
  /** `--worktree-on-exit`: clean-worktree quit policy. */
  worktreeOnExit?: 'ask' | 'keep' | 'remove';
  /**
   * Commander emits `shellPassthrough: false` when `--no-shell-passthrough`
   * is passed. When false, `!text` is NOT dispatched to the shell and falls
   * through to the model as literal input. Default: true (shell passthrough
   * enabled). Also: AFK_SHELL_PASSTHROUGH=0.
   */
  shellPassthrough?: boolean;
  provider?: string;
  /** `--dump-prompt [path]` — activates AFK_DUMP_PROMPT for this session. */
  dumpPrompt?: string | boolean;
  /**
   * `--mcp-config <path>` — explicit path to an MCP config file that is
   * merged at highest priority over plugin / user-global / project-local
   * layers. The file format is identical to `~/.afk/config/mcp.json`.
   */
  mcpConfig?: string;
  /**
   * `--plain` — activates AFK_PLAIN_OUTPUT for this session: a full render
   * opt-out that makes the REPL behave like a non-TTY surface even when
   * stdout/stdin ARE a TTY. Forces the append-only stdout renderer (no
   * persistent or per-turn compositor) AND downgrades the input surface to
   * the simple `readWithAutocomplete` reader. Fed by `isPlainOutputRequested()`
   * (`config/env.ts`) into three sites: `repl-renderer.ts` (between-turn
   * writes), `input-surface.ts` (`armCompositor`), and `stream-renderer.ts`
   * (`isTTY`).
   */
  plain?: boolean;
  /**
   * Commander emits `recall: false` when `--no-recall` is passed, suppressing
   * automatic episode recall for this session even when AFK_EPISODE_RECALL=1 is
   * set globally. `true` or `undefined` means recall is not suppressed by this
   * flag (the env var still controls whether recall fires).
   */
  recall?: boolean;
}

/**
 * Shared-state bundle produced by `bootstrapSession`. Members marked mutable
 * are owned by the REPL lifecycle: `stats` is updated every turn by
 * `recordTurn`; `statusLine` repaints on demand. Callers must re-read these
 * through the bundle rather than caching derived values.
 */
export interface InteractiveCtx {
  session: SessionRef;
  memoryStore: MemoryStore;
  stateStore?: StateStore;
  stats: SessionStats;          // mutable across turns
  statusLine: StatusLine;        // mutable — owns terminal side-effects
  contextSampler: ContextSampler; // mutable — cached SDK calls
  gitStatusSampler: GitStatusSampler; // mutable — cached git branch + PR for the status line
  completionWriter: CompletionWriter;
  replRenderer: ReplRenderer;
  slashCtx: SlashContext;
  rl: readline.Interface;
  options: CliOptions;
  resumeTarget?: ResolvedResumeTarget;
  teardownTrustedSkillEvents?: () => void;
  /**
   * Warnings produced DURING bootstrap that must survive the interactive
   * startup screen clear (`\x1b[3J\x1b[2J\x1b[H`, interactive.ts). `\x1b[3J`
   * is Erase Saved Lines — it wipes scrollback too, so anything bootstrap
   * writes straight to stderr is unrecoverable even by scrolling up (#745).
   *
   * Producers push here instead of printing; `interactive.ts` drains this
   * AFTER the clear, next to the update-notice re-emit that solves the same
   * problem for pre-`program.parse()` output. The REPL owns the array and
   * passes it INTO `bootstrapSession` (`extras.bootWarnings`) so it survives a
   * bootstrap that throws — this field is that same instance. Empty on every
   * other surface —
   * `chat`/`daemon`/`telegram` never clear the screen, so their producers keep
   * printing directly and are unaffected.
   */
  bootWarnings: string[];
  /**
   * MCP manager — owns connections to every server in `~/.afk/config/mcp.json`.
   * Lifetime is tied to the REPL session: connected at bootstrap, disconnected
   * by the teardown path in `interactive.ts`. Subagents share this reference
   * (never reconstructed per fork), matching the `hookRegistry` pattern.
   *
   * Absent when no MCP config file exists or every server is `disabled`.
   */
  /**
   * Mutable ref to the current turn's bash-output-tail setter. Populated by
   * the per-turn StreamRenderer (which owns the ToolLane) and cleared when
   * the turn ends. The factory closure in bootstrap delegates here so the
   * session-scoped AgentConfig reaches the per-turn ToolLane. Issue #1506.
   */
  bashTailSetter: { current: ((toolUseId: string, tail: string | undefined) => void) | undefined };
  /**
   * Mutable ref for the most recent bash capture path (issue #1505). Written
   * by the turn handler's finally path so Ctrl+G can open the viewer after
   * any turn that produced a large bash output.
   */
  capturePathRef: { current: string | undefined };
  mcpManager?: import('../../../agent/mcp/index.js').McpManager;
  /**
   * Registry of background subagent jobs spawned by the `agent` tool with
   * `mode: "background"`. The teardown path calls `cancelAll()` so detached
   * jobs do not outlive the parent process — see `interactive.ts`.
   */
  backgroundRegistry: BackgroundAgentRegistry;
  /**
   * Root subagent manager for the session.
   *
   * Exposed on the ctx so footer subsystems (health rail) can query live
   * foreground-subagent counts without depending on `SubagentExecutor`
   * internals. Read-only consumer: only call `.list()` for status queries;
   * lifecycle operations (fork, abort) belong in the executor layer.
   */
  subagentManager: SubagentManager;
  /**
   * Narrow control seam over the root `SubagentExecutor` for user-triggered
   * promotion of a running foreground subagent to a detached background job
   * (Ctrl+B). The turn handler reads this off the handles bag to make Ctrl+B
   * context-sensitive: promote the in-flight subagent if one is running, else
   * fall back to backgrounding the whole turn. Injected by bootstrap (the
   * composition root); the keyboard layer depends only on the `SubagentControl`
   * interface, never on `SubagentExecutor` internals or `SubagentHandle`.
   */
  subagentControl?: SubagentControl;
  /**
   * Session-scoped detach registry for the Ctrl+B bash-backgrounding contract
   * (#2542, #2735). Shared between the REPL Ctrl+B handler (turn handles) and
   * the per-query dispatcher so Ctrl+B can free the model's turn while a bash
   * process keeps running. The teardown path calls cancelAll() (Invariant:D3).
   */
  detachRegistry?: DetachableToolRegistry;
  /**
   * Model-started background processes (`bash run_in_background`). Read by
   * the completion notifier, `/sh`, and the teardown path (`killAll()`).
   */
  processJobs?: ProcessJobRegistry;
  /**
   * Optional background summarizer. Constructed only when `bgSummaries: true`
   * in afk.config.json. The teardown path calls `stop()` before
   * `backgroundRegistry.cancelAll()` so in-flight Haiku calls are aborted
   * cleanly.
   */
  bgSummarizer?: BackgroundSummarizer;
  /**
   * Invoked by the REPL loop with the user's first non-slash message BEFORE
   * the first `runTurn`. Optional — when set, the hook owns whatever pre-
   * turn side effects the caller wants (worktree autorename, telemetry,
   * etc.). Failures are the hook's responsibility — the loop awaits but
   * never reacts to the resolved value.
   *
   * Single-fire by contract: the loop only invokes it on the first turn
   * (`stats.totalTurns === 0`).
   */
  firstTurnHook?: (firstMessage: string) => Promise<void>;
  /**
   * Optional first message seeded from the launch argument — set when the user
   * runs `afk "prompt"` or `afk /slash args` (the interactive command's
   * variadic `[input...]` positional). When present, the REPL loop promotes it
   * into its `seedBuffer` fast-path and auto-submits it as the opening turn,
   * echoed and dispatched exactly as if typed: a plain prompt runs a turn, a
   * `/command` routes through the slash dispatcher. Absent for a bare `afk`.
   */
  initialInput?: string;
  /** Resolved once while the input surface is still live, then consumed by cleanup. */
  worktreeDisposition?: import('./worktree-disposition.js').WorktreeDisposition;
  /** Quit-time resolver installed by the interactive composition root. */
  resolveWorktreeDisposition?: (canPrompt: boolean) => Promise<void>;
  /**
   * Returns true while a turn is in flight. Set by `interactive.ts` after
   * building `turnState` so the swap closure can refuse mid-turn swaps.
   * Defaults to false when absent.
   */
  getInFlight?: () => boolean;
  /**
   * Mutable ref written by any code path that calls `ctx.rl.close()` so the
   * session sidecar records WHY the session ended (`exitReason` alongside
   * `endedAt`). Set by `interactive.ts` before `installSignalHandlers` and
   * written by signal handlers + the /exit slash command path.
   */
  exitReasonRef?: { current: StoredSession['exitReason'] };
  /**
   * Atomically swap the active session for a stored one. Refuses while a
   * turn is in flight. Tears down the outgoing session, builds a new one,
   * mutates `session.current`, re-runs plugin passthrough registration,
   * hydrates stats from the stored payload, and prints the "Resuming…"
   * banner.
   *
   * Returns the new session id on success, or a string reason on refusal
   * (so the caller can render a user-facing message).
   */
  requestResume?: (target: ResolvedResumeTarget) => Promise<ResumeSwapResult>;
  /**
   * Reset the verdict ledger (terminal-state trajectory rail) on the
   * outgoing session. Owned by the REPL loop's closure; wired through here
   * so the resume swap can clear it via `onSwapped` without the swap
   * sequence needing to know about the ledger's internals. Optional — set
   * by `runReplLoop` after the ledger is created.
   */
  clearVerdictLedger?: () => void;
  /**
   * Drops any buffered background-subagent results (BgResultNotifier) so a
   * mid-session /resume swap can't leak the outgoing session's settled-job
   * injections into the resumed session's first turn. Same wiring pattern
   * as `clearVerdictLedger`: owned by the REPL loop's closure, set by
   * `setupFooterSubsystems`, invoked from the swap's `onSwapped` callback.
   */
  clearBgResultBuffer?: () => void;
  /**
  /**
   * Resets the peer-inbox notifier's in-session state (injection buffer,
   * wake budget, and generation counter) so the resumed session starts clean.
   * Mirrors `clearBgResultBuffer`: owned by `setupFooterSubsystems`'s
   * closure, invoked from the swap's `onSwapped` callback in bootstrap.ts.
   */
  resetPeerNotifier?: () => void;
  /**
   * Witness trace writer for REPL-owned emitters that run outside a session
   * turn (the peer inbox notifier's `peer_message` events). Optional: absent
   * when tracing is disabled (`AFK_TRACE_DISABLED=1`).
   */
  traceWriter?: TraceSink;
  /**
   * Clears the `pendingStopInjection` binding in `runInputLoop` so a
   * mid-session /resume swap cannot leak a Stop-hook `injectContext` from
   * the outgoing session into the resumed session's first turn. Mirrors
   * the `clearVerdictLedger` / `clearBgResultBuffer` pattern: owned by
   * `runInputLoop`'s closure, wired onto `ctx` at loop entry, invoked
   * from the swap's `onSwapped` callback in bootstrap.ts.
   */
  clearPendingStopInjection?: () => void;
  /**
   * Clears and re-installs the peer boundary callback on the new session
   * after a /resume swap, so mid-turn peer delivery works on the resumed
   * session and old-session admission-queue entries are not leaked.
   * Owned by `runInputLoop`'s closure; invoked from the swap's `onSwapped`
   * callback in bootstrap.ts. Optional — no-op before `runInputLoop` sets it.
   */
  reinstallPeerBoundary?: () => void;
  /**
   * Cursor row (1-based) at the moment `armCompositor` will be invoked,
   * computed by counting `
` writes made to stdout/stderr by the
   * pre-arm bootstrap block (welcome banner, update-notice, boot-prune
   * notice, etc.). Threaded through to the compositor's `anchorRow`
   * option so the live frame's CUP-positioned upward growth cannot
   * overwrite those rows — instead the frame evicts the deficit into
   * scrollback when it would otherwise climb above this row.
   *
   * Absent when no bootstrap printed anything before arm (daemon, tests).
   */
  preArmAnchorRow?: number;
  /**
   * Live reference to the armed InputSurface. Null until `runReplLoop`
   * arms the surface (after bootstrap). The elicitation handler closes
   * over this ref so it can call `suspendForElicitation()` /
   * `resumeAfterElicitation()` at invocation time even though the
   * surface does not exist yet at install time.
   *
   * Set by `runReplLoop` immediately after `armCompositor` succeeds.
   * Callers must check for null (non-TTY, daemon, tests).
   */
  inputSurfaceRef?: { current: import('../../input/input-surface.js').InputSurface | null };
  /**
   * Resolved base URL for the session's provider, sourced from
   * `loadConfig().baseUrl`. Passed to the suggest engine so Tier-2 LLM
   * suggestions are routed to the same endpoint the session uses (local
   * MLX/OpenAI-compatible shims, custom proxies, etc.). `undefined` for
   * standard Anthropic API sessions — the engine's default endpoint applies.
   *
   * Absent in test stubs that do not exercise the suggestion path.
   */
  suggestBaseUrl?: string;
  /**
   * Resolved `interactive.suggestGhost` from `afk.config.json`.
   * `undefined` = not set (default-on). Read by `runReplLoop` via
   * `resolveSuggestGhost()`. Absent in test stubs that do not exercise
   * the ghost toggle.
   */
  suggestGhostConfig?: boolean;
  /** Resolved `interactive.liveNarration` from `afk.config.json` (undefined = default off). */
  liveNarrationConfig?: boolean;
  /** Per-REPL live narrator (src/cli/narration/); set by setupSurface on the TTY REPL. */
  narrator?: LiveNarrator;
  /**
   * When set, the REPL is in task-view mode and this field holds the ID of
   * the subagent being viewed. `/tasks:view <id>` sets this field; pressing
   * Esc (via `setSoftStopHandler`) clears it and restores the main view.
   * Absent (undefined) when in normal REPL mode.
   */
  viewingTaskId?: string;
  /**
   * Hook registry for dispatching harness lifecycle events from the REPL loop.
   * Absent in test stubs that do not exercise hooks. Set by bootstrap.ts from
   * `hookRegistryBundle.registry`. Fires UserPromptSubmit before each runTurn
   * call (enabling per-prompt policy hooks) and Stop after each completed turn.
   */
  hookRegistry?: HookRegistry;
  /**
   * Mutable ref threaded from `createReplHookRegistry` into the per-turn
   * StreamRenderer so the edit-preview hook can deliver diff previews to the
   * tool lane without importing CLI-layer modules. Absent on non-REPL callers.
   */
  addPreviewDiffRef?: PreviewDiffRef;
  /**
   * Predicate wired by surface-setup once the TerminalCompositor is armed.
   * Returns true when the user has a typed-ahead message queued for delivery.
   * Used by the `exit_plan_mode` tool handler (via
   * `AgentSession.setPlanExitQueueCheck`) to skip the elicitation picker when
   * a queued message should be delivered first. Absent until surface-setup
   * runs (non-TTY surfaces never set it).
   */
  hasPendingUserMessage?: () => boolean;
  /**
   * Setter that wires the live transcript-path getter into the hook registry.
   *
   * Called by `interactive.ts` immediately after `initTranscript()` resolves,
   * passing `() => transcript.path()`. Because `transcript.path()` is itself a
   * live getter inside the `TranscriptHandle` closure, hook handlers always
   * receive the current path even after a `/clear` rotation.
   *
   * Absent on test stubs and non-REPL surfaces — the hook registry falls back
   * to `null` when the getter is never set.
   */
  setTranscriptPathGetter?: (fn: (() => string | null) | null) => void;
}

/**
 * Mutable writer for subagent completion lines and between-turn slash
 * output (e.g. `/model` warnings via `ctx.out.warn` → `completionWriter`).
 *
 * Two slots:
 *   - `fn`     — the active sink. Swapped per-turn by the turn handler:
 *                defaults to `console.log`, becomes `compositor.commitAbove`
 *                while a turn is in flight (turn-handler.ts:135–144).
 *   - `idleFn` — the between-turn sink. Set once at REPL bootstrap by
 *                `runReplLoop` after `armCompositor` resolves (repl-loop.ts).
 *                For the borrowed/persistent compositor path (Stage 3e),
 *                this is `compositor.commitAbove`; for the legacy non-TTY
 *                or own-compositor path, it stays `console.log`.
 *
 * Invariant: `turn-handler.ts`'s finally block resets `fn := idleFn` after
 * every turn (NOT `console.log`). This is what keeps between-turn slash
 * output (e.g. `/model claude-opus-4-8` → "Unknown model" warning) routed
 * through the live compositor instead of writing raw at the input row's
 * current cursor position, which would otherwise overlay the warning onto
 * the just-echoed user input.
 */
export interface CompletionWriter {
  fn: (line: string) => void;
  idleFn: (line: string) => void;
  /**
   * Turn-scoped guard: when true, the REPL's SubagentStop-hook completion
   * line (`✓ <agentType> · <duration>` via {@link emitSubagentCompletion})
   * is dropped because a foreground turn's live overlay owns subagent
   * rendering — the ToolLane already commits the `→ Agent(…) Done` tree to
   * scrollback (Channel A). Emitting the compact line here (Channel B) would
   * double-render the node AND its uncoordinated `commitAbove` races the
   * OverlayComposer's `setOverlay`, corrupting the compositor's frame
   * row-accounting (ghost `◉` markers + swallowed committed lines).
   *
   * Set true by `turn-handler.ts`'s `armAndWire` (only when a compositor is
   * armed — TTY) and reset false in its finally block, bracketing exactly the
   * window where the overlay is live. Left false between turns and on non-TTY
   * / one-shot `chat` (which uses its own console writer), so background-job
   * completions and the `chat` surface still surface the line.
   */
  suppressSubagentCompletion?: boolean;
  /**
   * Subagent IDs whose Done row the tool lane has already committed to
   * scrollback (Channel A). {@link emitSubagentCompletion} skips any id in
   * this set so the SubagentStop hook (Channel B) never double-renders a
   * subagent that the tool lane already covered — even when the hook fires
   * after `teardownTurn` resets `suppressSubagentCompletion`.
   *
   * Populated by `finalizeSubagent` in `stream-renderer-subagent.ts` at the
   * exact moment `addResult` is called for the Done row. Cleared at the start
   * of each new turn by `armAndWire` so the set never grows beyond the
   * subagents in one turn's lifetime.
   */
  renderedSubagentIds?: Set<string>;
}

export interface TurnHandles {
  setInFlight(v: boolean): void;
  /** Live narrator: fed stream events by processStreamEvent, ended in runTurn's finally. */
  narrator?: Pick<LiveNarrator, 'observe' | 'endTurn'>;
  /**
   * Fired once at turn start, immediately after the user's submission is
   * normalized (describeForHistory) and before the model stream begins.
   * Used by the REPL to persist the user's message to the autosaved
   * transcript right away — a crash, ESC soft-stop, or backgrounded turn
   * must not lose it (onTurnComplete only fires on completed turns).
   * Receives the exact string onTurnComplete later receives as
   * `userInput`. Best-effort — errors are swallowed by the caller.
   */
  /**
   * Fired when a `model-fallback` notice arrives mid-turn so the surface can
   * update its model display (status line, `/info`, `/where`) immediately.
   * `to` is the new model the session switched to.
   * Best-effort — errors are swallowed by the caller.
   */
  onModelFallback?(to: string): void;
  onUserMessage?(userInput: string): Promise<void> | void;
  /**
   * Fired when a typed-ahead message is flushed into the ALREADY-RUNNING turn
   * by Ctrl+B, rather than draining as its own turn. Distinct from
   * `onUserMessage` because that one opens a turn on disk: reusing it here
   * force-closes the in-flight turn with a false "no response recorded"
   * marker and duplicates that turn's prompt. Best-effort — errors are
   * swallowed by the caller.
   */
  onQueuedUserMessage?(userInput: string): Promise<void> | void;
  /**
   * Fired once per completed turn after the assistant's final text is
   * in hand. Used by the REPL to append a human-readable row to the
   * autosaved markdown transcript. Best-effort — errors are swallowed
   * by the caller.
   */
  onTurnComplete?(userInput: string, assistantText: string): Promise<void>;
  /**
   * Fired after a turn completes and the status line has been refreshed.
   * Used to trigger periodic context sampling and other post-turn updates.
   */
  onAfterTurn?(): void | Promise<void>;
  /**
   * Fired at every compositor lifecycle boundary (after arm, after disarm).
   * Re-asserts the StatusLine's DECSTBM scroll-region reservation so any
   * cursor/scroll-state mutation by intervening renderers can't leave the
   * bottom-row reservation stale. Best-effort — implementations should be
   * idempotent and TTY-safe.
   */
  rearmStatus?(): void;
  /**
   * Fired exactly once per turn when the assistant's final text matched
   * AFK's terminal-state contract (Done / Blocked / Asking / Interrupted).
   * The REPL uses this to push the parsed state onto the verdict ledger
   * so the trajectory rail above the next prompt updates immediately.
   *
   * The verdict card itself has already been printed to scrollback by the
   * turn handler before this hook fires; the hook is purely for ledger
   * bookkeeping. Best-effort — errors are swallowed by the caller.
   *
   * `meta.doneHasCorroboratingEvidence` reports whether the turn produced a
   * successful file write/edit or executed command (see
   * `doneHasCorroboratingEvidence` in `afk-push.ts`). The REPL loop forwards it
   * onto the post-turn `Stop` hook's {@link StopContext} so the terminal-state
   * gate can flag a self-certified `Done` with nothing behind it.
   */
  onTerminalState?(
    state: import('./terminal-state.js').TerminalState,
    meta?: {
      doneHasCorroboratingEvidence?: boolean;
      doneEvidenceClassification?: 'no-code-changes' | 'verified' | 'unverified';
    },
  ): void;
  /**
   * Publishes the in-flight turn's active TerminalCompositor (or null when
   * none exists, e.g. on non-TTY surfaces or after dispose). The REPL's
   * SIGINT handler reads this so it can route the interrupt notice
   * through `commitAbove` — which commits to scrollback above the live
   * overlay — rather than `console.log`, which races the compositor's
   * log-update clear/repaint cycle and can be silently erased.
   * Best-effort; absent on non-interactive callers.
   */
  setActiveCompositor?(
    c: import('../../terminal-compositor.js').TerminalCompositor | null,
  ): void;
  /**
   * Publish (or clear, with null) a notifier the REPL SIGINT handler calls to
   * toggle the live "interrupting…" overlay affordance on the active renderer.
   * The renderer owns the OverlayComposer (the single overlay owner), so the
   * SIGINT handler — which only holds the TerminalCompositor — routes through
   * this notifier rather than writing the overlay directly. Best-effort;
   * absent on non-interactive callers.
   */
  setInterruptNotifier?(notifier: ((active: boolean) => void) | null): void;
  /**
   * Optional DECSTBM scroll-region guard, typically the active StatusLine.
   * Forwarded to the per-turn StreamRenderer → TerminalCompositor so
   * `commitAbove` writes happen with full-screen scroll semantics rather
   * than inside the sub-region scroll (which would silently drop displaced
   * lines on xterm/iTerm2/Apple Terminal). Best-effort; absent on
   * non-interactive callers.
   */
  scrollRegion?: { withFullScrollRegion<T>(fn: () => T): T; getExtraRows(): number };
  /**
   * Accessor for the REPL's persistent TerminalCompositor (Stage 3e+),
   * if one has been armed by the InputSurface. The turn handler passes
   * the returned compositor to the per-turn StreamRenderer's
   * `compositor` option, which then BORROWS it for the turn's
   * lifetime — arms streaming mode, attaches the spinner/overlay,
   * and on dispose flips back to idle (NOT disarming, since the
   * surface owns the lifetime). Returns null when:
   *   - No persistent compositor armed (non-TTY surfaces, daemon).
   *   - The surface hasn't called armCompositor() yet.
   *   - The surface disposed (shouldn't happen during a turn).
   * Best-effort; absent on non-REPL callers.
   */
  getCompositor?(): import('../../terminal-compositor.js').TerminalCompositor | null;
  /**
   * Install/clear a per-turn Ctrl+B handler on the surface's persistent
   * compositor. Used by the turn handler to flip `backgroundRequested`
   * when the user backgrounds an in-flight turn (Ctrl+B), and to clear
   * the closure at turn end so the compositor's onBackground is null
   * between turns (Ctrl+B has no meaningful idle-mode semantics).
   *
   * Wired by the REPL to `surface.setBackgroundHandler(...)`. The
   * surface's armCompositor closure dereferences this ref on every
   * Ctrl+B press, so swapping it here takes effect immediately
   * without reconstructing the compositor.
   *
   * Absent on non-REPL callers and non-TTY surfaces — the turn
   * handler treats this as a no-op when undefined.
   */
  setBackgroundHandler?(handler: (() => void) | null): void;
  /**
   * Narrow control seam for promoting a running foreground subagent to a
   * detached background job (Ctrl+B). When present and
   * `hasPromotableForeground()` is true at keypress time, the turn handler
   * promotes the in-flight subagent(s) and the main turn keeps streaming.
   * When no subagent is promotable, Ctrl+B is a no-op — there is no whole-turn
   * detach. Forwarded from `InteractiveCtx.subagentControl` at the `runTurn`
   * call site. Absent on non-REPL callers, where Ctrl+B does nothing.
   */
  subagentControl?: SubagentControl;
  /**
   * Detach registry for the Ctrl+B bash-detach contract (#2542).
   *
   * When present, `makeHandleBackgroundKey` checks this registry AFTER
   * attempting subagent promotion and BEFORE falling through to whole-turn
   * backgrounding. If detachable tool calls are in flight, `detachAll()` is
   * called to free the model's turn while the processes keep running.
   *
   * Forwarded from the session dispatcher at `runTurn` call site. Absent on
   * non-REPL callers, where Ctrl+B does nothing for tool calls.
   */
  detachRegistry?: DetachableToolRegistry;
  /** Track original tool records for asynchronous detached-result updates. */
  onToolEvent?(event: import('../../slash/types.js').ToolEvent): void;
  /**
   * Install/clear a per-turn ESC soft-stop handler on the surface's
   * persistent compositor. Used by the turn handler to flip
   * `softStopRequested` when the user presses ESC mid-stream, and to
   * clear it at turn end so ESC between turns is a no-op.
   *
   * Wired by the REPL to `surface.setSoftStopHandler(...)`. The
   * surface's armCompositor closure dereferences this ref on every
   * ESC press, so swapping it here takes effect immediately
   * without reconstructing the compositor.
   *
   * Absent on non-REPL callers and non-TTY surfaces — the turn
   * handler treats this as a no-op when undefined.
   */
  setSoftStopHandler?(handler: (() => void) | null): void;
  /**
   * Install/clear the per-turn Tab task-view handler on the surface's
   * persistent compositor. When wired, Tab during streaming opens a
   * mid-turn task view instead of ghost-accept. Cleared at turn end.
   */
  setTaskViewHandler?(handler: (() => boolean) | null): void;
  /**
   * Toggle the compositor's `paused` flag for the duration of a usage-limit
   * pause (set true on the `paused` provider event, false on `resumed` / turn
   * end). While true, a submitted line fires the pause-interrupt handler below
   * instead of merely queuing — ending the auto-resume wait so the queued
   * command runs as the next turn.
   *
   * Wired by the REPL to `surface.setPausedState(...)`. Absent on non-REPL
   * callers and a no-op on non-TTY surfaces — the turn handler treats this as
   * a no-op when undefined.
   */
  setPausedState?(paused: boolean): void;
  /**
   * Install/clear the per-turn pause-interrupt handler on the surface's
   * persistent compositor. The turn handler sets a `session.interrupt()`
   * closure at turn start and clears it (`null`) at turn end.
   *
   * Wired by the REPL to `surface.setPauseInterruptHandler(...)`. Absent on
   * non-REPL callers and non-TTY surfaces — treated as a no-op when undefined.
   */
  setPauseInterruptHandler?(handler: (() => void) | null): void;
  /**
   * Fired mid-turn on tool_result events so the REPL can refresh the
   * context sampler and repaint the status line with live context usage.
   * The turn handler throttles calls internally (min interval) — callers
   * need not debounce. Best-effort; absent on non-interactive callers.
   */
  onContextProgress?(): void | Promise<void>;
  /**
   * Fired whenever the loop stage transitions (Observe → Model → Choose →
   * Act → Update). Carries the new stage name. Used by the REPL to repaint
   * the `LoopStageBar` reserved footer row with the current stage.
   *
   * Forwarded into the per-turn `StreamRenderer` as `onStageChange`, which
   * threads it through `OrchestratorCtx` so `handleOrchestratorEvent` can
   * fire it when `advanceStage` returns true.
   *
   * Best-effort; absent on non-interactive callers and non-TTY surfaces.
   */
  onStageChange?(
    stage: import('./loop-stage.js').LoopStage,
    signals?: import('./loop-stage.js').StageSignals,
  ): void;
  /**
   * Mutable ref threaded from `createReplHookRegistry` into the per-turn
   * StreamRenderer so the edit-preview hook can deliver diff previews to the
   * tool lane without importing CLI-layer modules. Absent on non-REPL callers.
   */
  addPreviewDiffRef?: PreviewDiffRef;
  /**
   * Mutable ref for the per-turn bash output tail bridge (issue #1506).
   * Set by the REPL bootstrap; the turn handler wires and clears it around
   * each StreamRenderer's lifetime so the session-scoped factory reaches the
   * per-turn ToolLane.
   */
  bashTailSetter?: { current: ((toolUseId: string, tail: string | undefined) => void) | undefined };
  /**
   * Mutable ref for the most recent bash capture path across all turns
   * (issue #1505). The turn handler writes the last capturePath from the
   * finishing StreamRenderer into this ref immediately before dispose, so
   * Ctrl+G can open the viewer at any time between or after turns.
   * Best-effort — absent on non-interactive callers and non-TTY surfaces.
   */
  capturePathRef?: { current: string | undefined };
  /**
   * Fired on each streaming text-content chunk with the character length of
   * the chunk. Wired by the REPL to the MomentumTicker so it can compute a
   * smoothed tok/s rate and repaint the status line during streaming.
   * Best-effort — absent on non-interactive callers and non-TTY surfaces.
   */
  onTextDelta?(charCount: number): void;
}

// `discardStdin: false` is load-bearing — ora's default wraps process.stdin
// via stdin-discarder; if a future REPL spinner restarts mid-turn, that wrap
// can break readline's 'line' event and silently hang the next turn.
// `hideCursor: false` prevents cursor ANSI codes from leaking on abrupt exit.
export const REPL_SPINNER_OPTIONS = {
  stream: process.stdout,
  hideCursor: false,
  discardStdin: false,
} as const;

export function contextRatio(stats: SessionStats, sampler?: ContextSampler): number {
  // If sampler has a cached ratio, prefer that (it's from the SDK)
  if (sampler?.getRatio() !== undefined) {
    return sampler.getRatio()!;
  }
  // Fall back to computing from local stats. Prefer the provider-computed
  // context-window footprint; input+output+cache mixes cumulative input with
  // last-round cache and overcounts on tool-heavy turns.
  const last = stats.turnTokens[stats.turnTokens.length - 1];
  if (!last) return 0;
  const used = last.footprint ?? last.input + last.output + last.cache;
  return used / contextLimitFor(stats.model);
}

export function formatStatusFields(
  stats: SessionStats,
  sampler?: ContextSampler,
  gitSampler?: GitStatusSampler,
  maxTurns?: number,
  backgroundRegistry?: BackgroundAgentRegistry,
  maxBudgetUsd?: number,
) {
  const pct = contextRatio(stats, sampler);
  const contextLimit = contextLimitFor(stats.model);

  // Get used tokens from sampler detail if available, else compute from stats
  let contextUsedTokens: number | undefined;
  const detail = sampler?.getDetail();
  if (detail !== undefined) {
    contextUsedTokens = detail.used;
  } else {
    const last = stats.turnTokens[stats.turnTokens.length - 1];
    if (last) {
      contextUsedTokens = last.footprint ?? last.input + last.output + last.cache;
    }
  }

  // Compute sparkline from recent turns (last 5)
  let contextSparkline: string | undefined;
  if (stats.turnTokens.length >= 2) {
    const ratios = stats.turnTokens.map((t) => {
      const used = t.footprint ?? t.input + t.output + t.cache;
      return used / contextLimit;
    });
    const sparklineStr = formatTurnSparkline(ratios, 5);
    if (sparklineStr.length > 0) {
      contextSparkline = sparklineStr;
    }
  }

  const branch = gitSampler?.getBranch();
  const pr = gitSampler?.getPr();
  const quotaWindows =
    quotaWindowsFromRecord(readUsageRecord(ANTHROPIC_OAUTH.provider, ANTHROPIC_OAUTH.account))
    ?? quotaWindowsFromSnapshot(getQuotaSnapshot());

  // Turn indicator: always include turnCount (1-based completed turns) so the
  // status line can show `turn N`. Include maxTurns only when the caller
  // supplies a positive cap so the indicator renders as `turn N/M` instead of
  // `turn N/0` on unconstrained sessions. totalTurns is 0 before the first
  // turn completes — rendering `turn 0` would be misleading, so suppress it
  // until at least one turn has finished.
  const turnCount = stats.totalTurns > 0 ? stats.totalTurns : undefined;

  // Token budget consumption: always include budgetUsd when there is any cost
  // to show (even $0.00 after the first turn completes). Include maxBudgetUsd
  // when a finite cap is configured (>= 0) so the segment renders as
  // `$N.NN/$M.NN`. Zero is a hard-stop sentinel (every dollar is over budget,
  // enforced via `>= maxBudgetUsd` in stream-consumer.turn-handlers.ts:96) and
  // must be shown. Suppress when no cost has been recorded yet (undefined
  // totalCostUsd) to keep the status line clean before the first API call.
  const budgetUsd = stats.totalCostUsd;

  // Active parallel fan-out count: number of background jobs currently running.
  // Only included when > 0 so idle sessions have no noise on the line.
  const activeAgentCount =
    backgroundRegistry !== undefined
      ? backgroundRegistry.list().filter((j) => j.status === 'running').length
      : undefined;

  return {
    model: stats.model,
    cost: stats.totalCostUsd,
    tokens: stats.totalTokens,
    contextPct: pct,
    contextLimit,
    contextUsedTokens,
    contextSparkline,
    permissionMode: stats.permissionMode,
    ...(stats.cwd !== undefined ? { cwd: stats.cwd } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(pr !== undefined ? { pr } : {}),
    ...(quotaWindows !== undefined ? { quotaWindows } : {}),
    ...(turnCount !== undefined ? { turnCount } : {}),
    ...(turnCount !== undefined && maxTurns && maxTurns > 0 ? { maxTurns } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(budgetUsd !== undefined && maxBudgetUsd !== undefined && maxBudgetUsd >= 0
      ? { maxBudgetUsd }
      : {}),
    ...(activeAgentCount !== undefined && activeAgentCount > 0 ? { activeAgentCount } : {}),
    ...(stats.usageAwareness === false ? { usageAwarenessOff: true } : {}),
    ...(stats.persistentOn === true ? { persistentOn: true } : {}),
  };
}
