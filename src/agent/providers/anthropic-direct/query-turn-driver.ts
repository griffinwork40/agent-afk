/**
 * The multi-turn outer loop for {@link AnthropicDirectQuery}.
 *
 * Extracted verbatim from `query-runtime.ts` (#824 split); the class keeps a
 * one-line `yield*` delegate from its `[Symbol.asyncIterator]`. Behavior is
 * unchanged — the same events in the same order, and every abort/terminal
 * invariant documented inline below is preserved as written.
 *
 * A TypeScript class cannot be physically continued across modules, so the
 * loop takes a {@link TurnDriverContext} of live accessors instead of reading
 * `this`. Every member is a getter or a method: the loop observes mutations
 * (`setCwd` swapping the dispatcher, `setModel` changing the wire id) that
 * land between turns, so snapshotting would silently freeze the session.
 *
 * @module agent/providers/anthropic-direct/query-turn-driver
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { randomUUID } from 'node:crypto';
import type {
  ProviderCompactResult,
  ProviderEvent,
  ProviderSessionInfo,
  ProviderUserTurn,
} from '../../provider.js';
import { filterTurnTools } from '../../persistent/wiring.js';
import type { PersistentModeState } from '../../persistent/state.js';
import type { AnthropicClientLike, AnthropicToolDef } from './types.js';
import { repairOrphanToolUses } from './query/repair-orphan-tool-uses.js';
import type { SessionState } from './query/session-state.js';
import type { AbortCoordinator } from '../shared/abort-coordinator.js';
import type { RetryLayer } from './query/retry-layer.js';
import type { HookRegistry } from '../../hooks.js';
import { annotateFastError, prepareTurnRequest } from './query/turn-request.js';
import { maybeAutoCompact } from './query-turn-driver.auto-compact.js';
import type { FileCheckpointRegistry } from '../../file-checkpoint/file-checkpoint.js';
import { beginCheckpointTurn, endCheckpointTurn, linkCheckpointTurn } from '../../file-checkpoint/turn-lifecycle.js';
import { ensureError } from '../../../utils/errors.js';
import { admissionStopEvent, contextOverflowEvent, hasRoundFootprint } from './query-turn-driver.admission.js';

/** Live accessors the turn driver needs from the owning query. */
export interface TurnDriverContext {
  readonly initSessionId: string;
  readonly promptStream: AsyncIterable<ProviderUserTurn>;
  readonly state: SessionState;
  readonly abort: AbortCoordinator;
  readonly retry: RetryLayer;
  readonly maxTokens: number;
  readonly tools: AnthropicToolDef[] | null;
  readonly thinking: import('@anthropic-ai/sdk/resources').ThinkingConfigParam | undefined;
  readonly effort: import('../../types/sdk-types.js').EffortLevel | undefined;
  readonly temperature: number | undefined;
  readonly thinkingBlockBinding: import('./types.js').RunTurnInput['thinkingBlockBinding'] | undefined;
  readonly baseUrl: string | undefined;
  /** Per-endpoint concurrency cap (from slot binding `maxConcurrency`). Part of #3886. */
  readonly endpointConcurrency: number | undefined;
  readonly maxToolUseIterations: number | undefined;
  readonly softDeadlineMs: number | undefined;
  readonly traceWriter: import('../../trace/index.js').TraceSink | undefined;
  readonly subagentId: string | undefined;
  readonly parentTurnId?: string | undefined;
  readonly mcpManager: import('../../mcp/index.js').McpManager | undefined;
  readonly hookRegistry: HookRegistry | undefined;
  readonly throttleQueue: import('./throttle-queue.js').ThrottleQueue | undefined;
  readonly overageTracker: import('./overage-tracker.js').OverageTracker | undefined;
  /**
   * Per-turn writer for `~/.afk/state/usage-headers.json` (#5012). `flush()`
   * is called once at `turn.completed` to atomically persist the last-seen
   * unified header snapshot. Undefined for non-OAuth sessions.
   */
  readonly usageHeadersWriter: import('./usage-headers-writer.js').UsageHeadersTurnWriter | undefined;
  readonly fastModeController: import('../../fast-mode.js').FastModeController | undefined;
  /** Inter-round steering callback; undefined when not wired (top-level or non-background sessions). */
  readonly beforeNextRound: (() => string | undefined) | undefined;
  /**
   * Provider-side stop-hook seam (issue #2714). Undefined when not wired.
   * Called before `turn.completed` on natural turn ends; see RunTurnInput.beforeTurnEnd.
   *
   * Finding 3: optional second arg threads the just-finished assistant text so
   * buildStopContext doesn't need to scan stale history.
   */
  readonly beforeTurnEnd: (import('../../provider.js').BeforeTurnEndFn) | undefined;
  /**
   * The session's configured working directory — `config.cwd || process.cwd()`.
   * Used instead of bare `process.cwd()` so daemon tasks whose `cwd` differs
   * from the daemon process's working directory report the correct path in
   * `session.init`, the ledger meta, and the debug banner.
   */
  readonly cwd: string;
  /** Build the per-turn `system` payload (re-read each turn for date rollover). */
  composeSystem(): ContentBlockParam[] | null;
  /** Session `/persistent` state (top-level only); gates the per-turn tool list. */
  readonly persistentMode?: PersistentModeState | undefined;
  /** Synthetic terminal for an interrupted turn that yielded none of its own. */
  makeInterruptedTurnEvent(): ProviderEvent;
  /** Summarize older turns; invoked at the auto-compaction turn boundary. */
  compact(trigger?: import('../../trace/types.compaction.js').CompactionTrigger): Promise<ProviderCompactResult>;
}

/** Keep discovery and the next wire request on the same policy-filtered catalog. */
export function activeTools(ctx: TurnDriverContext): AnthropicToolDef[] | null {
  return ctx.tools ? filterTurnTools(ctx.tools, t => t.name, ctx.state.currentPermissionMode, ctx.persistentMode) : null;
}

/** The `session.init` payload for this session. */
function buildSessionInfo(ctx: TurnDriverContext): ProviderSessionInfo {
  return {
    sessionId: ctx.initSessionId,
    model: ctx.state.currentModel,
    permissionMode: ctx.state.currentPermissionMode,
    cwd: ctx.cwd,
    tools: activeTools(ctx)?.map(t => t.name) ?? [],
    slashCommands: [],
    skills: [],
    plugins: [],
    // Live MCP server status — `/mcp` reads `meta.mcpServers` (set by the
    // session harness from this field) to render the connection summary.
    // When no manager is wired, an empty list is the right answer (no
    // MCP support in this session).
    mcpServers: ctx.mcpManager?.getServerStates().map((s) => ({
      name: s.serverName,
      status: s.status,
    })) ?? [],
    apiKeySource: ctx.retry.authMode,
    version: 'anthropic-direct-v1',
  };
}

/**
 * Build the immutable {@link RunTurnInput} for one user turn.
 *
 * Extracted from `driveTurns` to keep that generator under the function-size
 * ceiling. Owns the `prepareTurnRequest` call and all the optional-field
 * spread expansions — the shape is fixed for the lifetime of a single turn
 * (headers, model, signal) so it is safe to snapshot once here.
 */
function buildTurnRunInput(
  ctx: TurnDriverContext,
  controller: ReturnType<typeof ctx.abort.begin>,
  system: ReturnType<typeof ctx.composeSystem>,
): ReturnType<typeof prepareTurnRequest> {
  return prepareTurnRequest({
    client: ctx.retry.client as unknown as AnthropicClientLike,
    messages: ctx.state.messages,
    system,
    // Per-turn advertised tools: exit_plan_mode only in plan mode; persistent
    // tools only while /persistent is on (both registered resident).
    tools: activeTools(ctx),
    toolDispatcher: ctx.state.toolDispatcher,
    model: ctx.state.currentModel,
    maxTokens: ctx.maxTokens,
    signal: controller.signal,
    authMode: ctx.retry.authMode,
    sessionId: ctx.initSessionId,
    requestId: randomUUID(),
    ...(ctx.fastModeController ? { fastModeController: ctx.fastModeController } : {}),
    ...(ctx.thinking !== undefined ? { thinking: ctx.thinking } : {}),
    ...(ctx.effort !== undefined ? { effort: ctx.effort } : {}),
    ...(ctx.temperature !== undefined ? { temperature: ctx.temperature } : {}),
    ...(ctx.thinkingBlockBinding !== undefined ? { thinkingBlockBinding: ctx.thinkingBlockBinding } : {}),
    ...(ctx.baseUrl !== undefined ? { baseUrl: ctx.baseUrl } : {}),
    ...(ctx.endpointConcurrency !== undefined ? { endpointConcurrency: ctx.endpointConcurrency } : {}),
    ...(ctx.maxToolUseIterations !== undefined ? { maxToolUseIterations: ctx.maxToolUseIterations } : {}),
    ...(ctx.softDeadlineMs !== undefined ? { softDeadlineMs: ctx.softDeadlineMs } : {}),
    ...(ctx.traceWriter ? { traceWriter: ctx.traceWriter } : {}),
    ...(ctx.subagentId !== undefined ? { subagentId: ctx.subagentId } : {}),
    ...(ctx.throttleQueue ? { throttleQueue: ctx.throttleQueue } : {}),
    ...(ctx.overageTracker ? { overageTracker: ctx.overageTracker } : {}),
    ...(ctx.beforeNextRound ? { beforeNextRound: ctx.beforeNextRound } : {}),
    ...(ctx.beforeTurnEnd ? { beforeTurnEnd: ctx.beforeTurnEnd } : {}),
    journalSync: ctx.state.journalSync,
    onUsageProgress: (usage) => { ctx.state.lastUsage = usage; },
  });
}

/**
 * Wire a fresh file-checkpoint registry onto the dispatcher for the current
 * user turn (when checkpointing is enabled). Returns the registry so the
 * finally block can clear it, or `undefined` when checkpointing is disabled.
 */
function beginTurnCheckpoint(ctx: TurnDriverContext, userMessageId?: string): FileCheckpointRegistry | undefined {
  if (!ctx.state.enableFileCheckpointing) return undefined;
  const turnId = userMessageId ?? randomUUID();
  const registry = beginCheckpointTurn(ctx.initSessionId, turnId);
  // The user message was pushed just before this call: link it so /rewind can
  // map the picked prompt to this checkpoint (turn-lifecycle.ts).
  const messageIndex = ctx.state.messages.length - 1;
  const userMessage = ctx.state.messages[messageIndex];
  if (userMessage !== undefined) linkCheckpointTurn(userMessage, turnId);
  ctx.state.messageJournal?.mark('checkpoint', { checkpointTurnId: turnId, messageIndex });
  ctx.state.currentTurnId = turnId;
  if ('fileCheckpointWiring' in ctx.state.toolDispatcher) {
    (ctx.state.toolDispatcher as { fileCheckpointWiring: { set: (r: FileCheckpointRegistry | undefined) => void } })
      .fileCheckpointWiring.set(registry);
  }
  return registry;
}

/**
 * Reset the per-turn usage-headers writer at the start of each user turn
 * (#5012). Called once before any responses arrive so the turn can flush
 * exactly once and stale data from the previous turn is cleared.
 * Undefined-safe: no-op when the writer is not wired (non-OAuth sessions).
 */
function beginTurnWriter(
  writer: import('./usage-headers-writer.js').UsageHeadersTurnWriter | undefined,
): void {
  writer?.beginTurn();
}

/**
 * Tear down the per-turn checkpoint registry (called before any terminal event
 * — `turn.completed` or `error` — and again in the turn's `finally` as a
 * backstop). Records post-turn hashes once (endCheckpointTurn is idempotent
 * per registry).
 */
function endTurnCheckpoint(ctx: TurnDriverContext, checkpoint: FileCheckpointRegistry | undefined): void {
  if (!ctx.state.enableFileCheckpointing) return;
  endCheckpointTurn(ctx.initSessionId, checkpoint);
  ctx.state.currentTurnId = undefined;
  if ('fileCheckpointWiring' in ctx.state.toolDispatcher) {
    (ctx.state.toolDispatcher as { fileCheckpointWiring: { set: (r: undefined) => void } })
      .fileCheckpointWiring.set(undefined);
  }
}

/**
 * Invariant: release everything that marks this turn in flight (the abort
 * slot that `rewind`/`compact` read through `abort.isIdle()`, and the
 * file-checkpoint wiring that `rewindFiles` reads) BEFORE yielding ANY
 * terminal event — `turn.completed` or `error`. The session consumer stops
 * pulling at the terminal, so this generator stays suspended at that yield
 * and the per-turn `finally` does not run until the NEXT turn resumes it; a
 * release left to the `finally` alone held the slot after every failed turn
 * until a later turn ran. Idempotent: the `finally` repeats it as a backstop.
 */
function releaseTurn(
  ctx: TurnDriverContext,
  controller: AbortController,
  checkpoint: FileCheckpointRegistry | undefined,
): void {
  ctx.abort.clear(controller);
  endTurnCheckpoint(ctx, checkpoint);
}

/**
 * Invariant: an ESC/Stop interrupt (abort reason 'interrupted') usually ends
 * the turn through the loop's own graceful-abort terminal, which carries the
 * ACCUMULATED usage (stopReason null, or a prior round's 'tool_use'). Stamp it
 * exactly like the synthesized interrupt terminal (query-events.ts) so every
 * consumer — the web ledger's `stopped` marker included — sees the same reason
 * whichever path ended the turn. Other aborts (close, timeout, budget) and
 * natural ends pass through untouched.
 */
function stampInterrupted<E extends Extract<ProviderEvent, { type: 'turn.completed' }>>(event: E, signal: AbortSignal): E {
  if (!signal.aborted || signal.reason !== 'interrupted') return event;
  return { ...event, usage: { ...event.usage, stopReason: 'interrupted', resultSubtype: 'interrupted' } };
}

/** Drive the session: emit `session.init`, then loop user turns until closed. */
export async function* driveTurns(ctx: TurnDriverContext): AsyncGenerator<ProviderEvent, void, void> {
  yield { type: 'session.init', info: buildSessionInfo(ctx) };

  const promptIterator = ctx.promptStream[Symbol.asyncIterator]();
  let inboundTurn = 0;
  let interruptedInCompaction = false;
  try {
    while (!ctx.state.closed) {
      const nextOrClose = await Promise.race([
        promptIterator.next(),
        ctx.abort.closedPromise,
      ]);
      if (nextOrClose === '__closed__') break;
      const turnResult = nextOrClose as IteratorResult<ProviderUserTurn>;
      if (turnResult.done) break;
      const turn = turnResult.value;
      inboundTurn++;

      // Invariant: an interrupt during the auto-compaction below belongs to
      // THIS prompt (#6142): the session pushes the message before it pulls, and
      // it sends one interrupt per turn. No request was made, so (like an
      // admission stop) the prompt enters neither history, the journal nor a
      // checkpoint. Yield the terminal and loop: returning, or parking the
      // abort for `begin()` below, would end the shared iterator for good.
      if (interruptedInCompaction) {
        interruptedInCompaction = false;
        yield ctx.makeInterruptedTurnEvent();
        continue;
      }

      const controller = ctx.abort.begin();
      if (controller.signal.aborted) {
        // Early-return path: the per-turn try/finally below has not been
        // entered yet, so clear the slot here. `abort.clear()` is the
        // only write path to null and uses compare-and-clear so a
        // parallel scope replacing the slot is preserved.
        //
        // This fires only when `begin()` drained a pending abort onto the
        // fresh controller — i.e. an `interrupt()`/`close()` that arrived
        // BETWEEN turns (no live controller to fire on). The REPL never
        // interrupts between turns (the ESC soft-stop handler is per-turn
        // and `handleSigint` fires only while `turnInFlight`), so unlike the
        // mid-turn abort handled below, terminating here is correct and
        // expected (covered by anthropic-direct.test.ts's pendingAbort +
        // compact-not-blocked guards).
        ctx.abort.clear(controller);
        return;
      }

      // Self-heal history before appending the new user turn. If the
      // previous turn ended with an assistant message carrying any
      // unmatched `tool_use` blocks (e.g. an interrupt that fired between
      // the tool-use push and the tool_result push, or a corrupted
      // session restored from disk), Anthropic's Messages API will 400
      // this request with `tool_use ids were found without tool_result
      // blocks immediately after`. Synthesize cancelled tool_result
      // placeholders so the API contract holds and the user can continue.
      repairOrphanToolUses(ctx.state.messages);

      // Preflight BEFORE the history push (query-turn-driver.admission.ts): a
      // context-overflow error (#962) or a persistent-limit refusal (#5762)
      // ends this prompt with nothing sent. Clear the controller first, then
      // `continue` so the session survives for /compact or the next message.
      const preflight = contextOverflowEvent(ctx)
        ?? await admissionStopEvent(ctx, controller.signal);
      if (preflight !== undefined) {
        ctx.abort.clear(controller);
        yield preflight;
        continue;
      }

      // Append the new user turn to history. Strings and content-block
      // arrays both ride through as-is — Anthropic's MessageParam accepts
      // either shape natively.
      ctx.state.messages.push({ role: 'user', content: turn.content });

      // File-checkpoint: wire a fresh registry for this turn (no-op when disabled).
      const checkpoint = beginTurnCheckpoint(ctx, turn.userMessageId);
      beginTurnWriter(ctx.usageHeadersWriter);
      const system = ctx.composeSystem();

      // Snapshot preference + eligibility exactly once. The resulting headers
      // and body intent live on one immutable RunTurnInput for every round/retry.
      // Extracted to buildTurnRunInput() to keep driveTurns within the function-
      // size ceiling while preserving the full spread-expansion logic.
      const { decision: fastDecision, runInput } = buildTurnRunInput(ctx, controller, system);
      // Admitted above with no await since: the first runTurn must not re-ask
      // (a limit crossed in between would strand the prompt). Replays recheck.
      if (runInput.turnState) {
        runInput.turnState.preAdmitted = true;
        runInput.turnState.requests.turn = inboundTurn;
        runInput.turnState.requests.parentTurnId = ctx.parentTurnId;
      }

      // Tracks whether THIS turn yielded a terminal event (`turn.completed`
      // → 'done', or `error`). The abort handling below synthesizes a
      // terminal event only when the turn produced none, so the consumer's
      // `providerIterator.next()` loop is never advanced past a turn it
      // already saw end.
      let turnEmittedTerminal = false;
      try {
        for await (let event of ctx.retry.turnWithRetries(runInput, () => ctx.state.closed)) {
          // P2 (Codex review): yield `turn.completed` BEFORE the closed-return
          // so stream-consumer.ts's `setLastResponseMetadata` fires and
          // `AgentSession.lastStopReason` is populated. Without this, a
          // close() that interrupts the overload pause tier delivers the
          // OVERLOAD_EXHAUSTED terminal here; the previous ordering set
          // `ctx.state.lastUsage` (provider-internal) but returned before
          // `yield event`, so `transformProviderEvent` for `turn.completed`
          // (which calls `setLastResponseMetadata`) was never reached.
          // Result: session sealed `succeeded` with `lastStopReason` unset
          // instead of `failed` with `OVERLOAD_EXHAUSTED`. By marking
          // `turnEmittedTerminal = true` before the closed-return we also keep
          // the downstream synthesize-terminal logic correct: no second terminal
          // is emitted after we return.
          if (event.type === 'turn.completed') {
            event = stampInterrupted(event, controller.signal);
            if (hasRoundFootprint(event.usage)) ctx.state.lastUsage = event.usage;
            turnEmittedTerminal = true;
            releaseTurn(ctx, controller, checkpoint); ctx.usageHeadersWriter?.flush(); // persist unified headers once per turn (#5012)
            yield { ...event, ...(checkpoint ? { userMessageId: checkpoint.turnId } : {}) };
            if (ctx.state.closed) return;
            continue;
          }
          if (ctx.state.closed) return;
          if (event.type === 'error') {
            turnEmittedTerminal = true;
            releaseTurn(ctx, controller, checkpoint);
          }
          yield event;
        }
      } catch (err) {
        // Invariant: a `close()` terminates this generator; an `interrupt()`
        // (ESC soft-stop) must NOT — it aborts the current turn but keeps the
        // session alive for the next message. Both abort the per-turn
        // controller, so distinguish on `state.closed` (only `close()` sets
        // it), NOT on `signal.aborted` (true for both). Returning on
        // interrupt is the "can't resume after ESC" bug: it permanently ends
        // the shared provider iterator (AgentSession reuses ONE iterator
        // across turns), so every later `sendMessageStream` gets `{done:true}`
        // and silently runs no turn while slash commands — which bypass the
        // iterator — keep working.
        if (ctx.state.closed) return;
        if (controller.signal.aborted) {
          releaseTurn(ctx, controller, checkpoint);
          // `loop.ts` yields `turn.completed` on a graceful mid-stream abort,
          // so a terminal event is usually already delivered. Synthesize one
          // only if the throw pre-empted it, so the consumer unwinds instead
          // of hanging on a `next()` that never resolves.
          if (!turnEmittedTerminal) {
            const event = ctx.makeInterruptedTurnEvent();
            yield { ...event, ...(checkpoint ? { userMessageId: checkpoint.turnId } : {}) };
          }
          continue;
        }
        const e = annotateFastError(err, fastDecision?.effective === true);
        releaseTurn(ctx, controller, checkpoint);
        yield { type: 'error', error: e };
        return;
      } finally {
        ctx.abort.clear(controller);
        // Journal commit point for every turn exit (abort, error, overload).
        ctx.state.journalSync.sync(ctx.state.messages);
        // Clear the per-turn checkpoint registry (no-op when disabled).
        endTurnCheckpoint(ctx, checkpoint);
      }

      // A turn that exits the loop CLEANLY (no throw) while the signal is
      // aborted is an interrupt: `loop.ts` handles a mid-stream abort by
      // yielding `turn.completed` and returning, and an interrupt during the
      // usage-limit auto-resume wait makes the retry layer return cleanly
      // (retry-layer's `if (result === 'aborted') return`) with NO terminal
      // event. In both cases the session must survive — only `close()`
      // (state.closed) terminates the generator. Emit a terminal event if
      // the turn produced none (the usage-limit-wait case — the hang behind
      // commit c462ebd, which `return` fixed at the cost of bricking resume),
      // then loop back for the next prompt. (`abort.clear` in the finally
      // nulls the slot but does NOT reset `signal.aborted`.)
      if (ctx.state.closed) return;
      if (controller.signal.aborted) {
        if (!turnEmittedTerminal) {
          const event = ctx.makeInterruptedTurnEvent();
          yield { ...event, ...(checkpoint ? { userMessageId: checkpoint.turnId } : {}) };
        }
        continue;
      }

      interruptedInCompaction = yield* maybeAutoCompact(ctx);
    }
  } catch (iterErr) {
    const e = ensureError(iterErr);
    yield { type: 'error', error: e };
  } finally {
    try {
      await promptIterator.return?.();
    } catch {
      // best-effort cleanup
    }
  }
}


