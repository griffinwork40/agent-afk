/**
 * Generic detach contract for in-flight tool calls.
 *
 * Mirrors the foreground-subagent promotion contract (Ctrl+B backgrounding)
 * but for non-subagent tools — bash and compose are both wired (#2542/#2746).
 *
 * A tool handler that opts in to detachability:
 *  1. Calls {@link DetachableToolRegistry.register} early in its execution,
 *     receiving back a `DetachToken`. The token lets the handler poll
 *     {@link DetachToken.shouldDetach} and resolve its own promise early.
 *  2. When the token fires (`detachSignal` aborts), the handler:
 *       a. Stops waiting on the underlying operation (keeping the op running).
 *       b. Calls {@link DetachToken.notifyDetached} to record the detach.
 *       c. Returns the result of {@link DetachToken.detachResult} to the model.
 *       d. Later — once the real result is ready — calls
 *          {@link DetachToken.deliver} to push it through the notifier.
 *  3. On session end, {@link DetachableToolRegistry.cancelAll} fires every
 *     token's abortController, which must prompt the handler to stop the
 *     underlying operation (e.g. SIGKILL the spawned process).
 *
 * Parallel-batch invariant (Invariant:D1):
 *   When a Ctrl+B keypress lands while N > 1 detachable tool calls are running
 *   concurrently within one batch, ALL of them are detached in the same pass.
 *   Each detached token carries its own delivery channel; results arrive
 *   independently. No partial-batch detach: either the whole batch is detached
 *   or none of it is (a token that has already resolved before detachAll()
 *   reaches it is simply skipped because it deregistered itself).
 *
 * Provider parity (Invariant:D2):
 *   The registry and the token are wired through {@link ToolHandlerContext},
 *   which is shared by both the Anthropic-direct and OpenAI-compatible
 *   dispatcher paths. The detach seam therefore works identically for both
 *   providers — no provider-specific code path needed.
 *
 * AbortGraph ownership (Invariant:D3):
 *   The registry's {@link DetachableToolRegistry.cancelAll} must be called by
 *   session teardown (AbortGraph cascade). An in-flight detached process is
 *   still a child of the session: the session owns its lifetime. Detaching a
 *   bash process frees the MODEL'S turn, not the session's resource claim. The
 *   caller (session teardown) is responsible for wiring this call; the registry
 *   never self-wires onto any global signal.
 *
 * @module agent/tools/detach-registry
 */

import { EventEmitter } from 'node:events';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Result delivered to the notifier after a detached tool call completes.
 * Mirrors the shape of the existing `<background-subagent-result>` injection
 * enough for the notifier to format a model-context envelope.
 */
export interface DetachedToolResult {
  /** Stable identifier for this detached call (matches `ToolCall.id`). */
  readonly toolUseId: string;
  /** Human-readable label shown in the notification line (e.g. command summary). */
  readonly label: string;
  /** 'completed' when the operation succeeded; 'failed' on non-zero exit / error. */
  readonly status: 'completed' | 'failed';
  /** Captured output text (stdout + stderr), possibly head+tail-capped. */
  readonly output: string;
  /** Exit code when available (bash only). */
  readonly exitCode?: number;
  /** Wall-clock duration of the underlying operation in milliseconds. */
  readonly durationMs: number;
  /**
   * `true` when the operation finished but delivered a partial result
   * (compose: at least one node wound down at its soft deadline, #2970).
   * Mirrors `ToolResult.incomplete`; absent for clean completions.
   */
  readonly incomplete?: boolean;
  /** Reason code paired with `incomplete` (compose: `'compose_partial_nodes'`). */
  readonly incompleteReason?: string;
  /** Compose only: number of partial DAG nodes (#2978). Present only alongside `incomplete`. */
  readonly partialNodeCount?: number;
}

/**
 * Per-call handle returned by {@link DetachableToolRegistry.register}.
 * The handler holds this for the lifetime of the tool call.
 */
export interface DetachToken {
  /**
   * Unique identifier for this detached call. Matches the tool-call id passed
   * to {@link DetachableToolRegistry.register}.
   */
  readonly toolUseId: string;

  /**
   * AbortSignal that fires when Ctrl+B triggers detachment (or session ends).
   * The handler SHOULD poll this or add an 'abort' listener, then call
   * {@link DetachToken.notifyDetached} and return {@link detachResult}.
   */
  readonly detachSignal: AbortSignal;

  /**
   * Whether the handler should detach RIGHT NOW. Equivalent to checking
   * `detachSignal.aborted` but phrased as a predicate for poll-style handlers.
   */
  shouldDetach(): boolean;

  /**
   * The tool_result the handler MUST return when it detaches. Contains the
   * model-facing message explaining that the process is still running and the
   * result will be delivered later.
   */
  detachResult(label: string): { content: string };

  /**
   * Called by the handler AFTER it decides to detach but BEFORE it returns.
   * Transitions the token from 'running' to 'detached' state so the registry
   * knows the handler is no longer awaiting the operation.
   */
  notifyDetached(): void;

  /**
   * Called by the handler once the underlying operation actually finishes
   * (long after the tool handler has returned). Pushes the result through the
   * registry's settled notifier so the REPL can inject it into the next turn.
   */
  deliver(result: DetachedToolResult): void;
}

// ---------------------------------------------------------------------------
// Internal token implementation
// ---------------------------------------------------------------------------

/**
 * What kind of tool registered a token. The Ctrl+B foreground resolver only
 * targets `'compose'` (one token per DAG); `'bash'` stays registered for the
 * bulk {@link DetachableToolRegistry.detachAll} contract but is never a
 * shortcut target.
 */
export type DetachableKind = 'bash' | 'compose' | 'tool';

interface InternalToken extends DetachToken {
  _status: 'running' | 'detached' | 'settled';
  _abort: AbortController;
  _kind: DetachableKind;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * In-memory registry of in-flight detachable tool calls.
 *
 * One registry instance is created per session (alongside the
 * `BackgroundAgentRegistry`) and injected into the dispatcher. The dispatcher
 * thread the registry through `ToolHandlerContext.detachRegistry` so tool
 * handlers can opt in.
 */
export class DetachableToolRegistry extends EventEmitter {
  private readonly tokens = new Map<string, InternalToken>();

  /**
   * Register a new detachable tool call. Returns a {@link DetachToken} the
   * handler holds for the lifetime of the call.
   *
   * @param toolUseId  Stable id from the provider's tool-use block.
   * @param kind       Registering tool kind (defaults to `'tool'`).
   */
  register(toolUseId: string, kind: DetachableKind = 'tool'): DetachToken {
    const abort = new AbortController();
    const token: InternalToken = {
      toolUseId,
      _status: 'running',
      _abort: abort,
      _kind: kind,
      detachSignal: abort.signal,
      shouldDetach: () => abort.signal.aborted,
      detachResult: (label: string) => ({
        content: JSON.stringify({
          status: 'detached',
          toolUseId,
          label,
          message:
            `Command detached by user (Ctrl+B). It keeps running in the background; ` +
            `its output will be delivered into this context automatically with the next ` +
            `user message once it finishes.`,
        }),
      }),
      notifyDetached: () => {
        if (token._status === 'running') token._status = 'detached';
      },
      deliver: (result: DetachedToolResult) => {
        if (token._status !== 'settled') {
          token._status = 'settled';
          this.tokens.delete(toolUseId);
          this.emit('settled', result);
        }
      },
    };
    this.tokens.set(toolUseId, token);
    return token;
  }

  /**
   * True iff at least one detachable tool call is currently registered and
   * has not yet delivered its result. (Ctrl+B uses {@link listRunningOfKind}
   * instead, so Bash tokens never make the shortcut eligible.)
   */
  hasDetachable(): boolean {
    return this.tokens.size > 0;
  }

  /**
   * Deregister a token that completed via the NORMAL (non-detach) path.
   *
   * Fix #2: deliver() is only called on the detached path — when a bash command
   * completes normally, the handler must call deregister() so the registry slot
   * is freed and hasDetachable() returns false. No-op if the token is already
   * settled (deliver() already cleaned it up) or if the toolUseId is unknown.
   *
   * @param toolUseId  The id passed to register() when the call was created.
   */
  deregister(toolUseId: string): void {
    const token = this.tokens.get(toolUseId);
    // Only remove if still in the map and not yet settled by deliver().
    // deliver() already calls this.tokens.delete(), so token being absent is
    // the 'already settled' case — silently succeed either way.
    if (token !== undefined && token._status !== 'settled') {
      this.tokens.delete(toolUseId);
    }
  }

  /**
   * Fire every registered token's abort signal (Ctrl+B path). Handlers that
   * are polling `shouldDetach()` or listening on `detachSignal` will unblock,
   * call `notifyDetached()`, and return their `detachResult`.
   *
   * Invariant:D1 — ALL running tokens are detached in one pass; no partial
   * batch. Tokens that completed before this call have already deregistered.
   */
  detachAll(): void {
    for (const token of this.tokens.values()) {
      if (token._status === 'running') {
        token._abort.abort();
      }
    }
  }

  /**
   * Cancel every in-flight token (session-end / AbortGraph cascade).
   *
   * The distinction from {@link detachAll}: this is a hard cancel signal
   * telling the handler to STOP the underlying operation, not just free the
   * turn. Handlers MUST wire the session's abort signal to stop the operation
   * on cancel; the detach signal only asks for an early return.
   *
   * Fix #4 (Invariant:D3): For bash, the handler's existing session AbortSignal
   * listener kills the process group on session abort. After fix #1, that
   * listener is re-registered inside the onDetach callback so it still fires
   * even after the token transitions to 'detached'. Therefore:
   *
   *   - 'running' tokens: fire their detach abort so any poll-style handler
   *     unblocks. The session's own signal does the actual kill.
   *   - 'detached' tokens: their detach signal is ALREADY aborted (from
   *     detachAll()). Re-aborting it is a no-op and confusing — skip it.
   *     The session signal (fix #1) handles the kill for detached processes.
   *
   * Every token is marked 'settled' before the registry is cleared so that any
   * late deliver() call (e.g. from proc.once('close') in detach-bash.ts
   * execOnDetach racing with teardown) finds _status === 'settled' and becomes a
   * true no-op — without this, a 'detached' token passes the _status !== 'settled'
   * guard in deliver() and emits 'settled' AFTER session teardown.  tokens.clear()
   * alone is insufficient because deliver() holds a closure over the token object,
   * not a registry lookup.
   */
  cancelAll(): void {
    for (const token of this.tokens.values()) {
      // Running tokens: fire the detach abort so poll-style handlers unblock.
      // The session's own AbortSignal (already held by the handler) is
      // responsible for the actual process kill.
      // Detached tokens: detach signal already aborted; session signal (fix #1)
      // handles kill — skip to avoid confusing double-abort.
      if (token._status === 'running' && !token._abort.signal.aborted) {
        token._abort.abort();
      }
      // Mark every token settled BEFORE clearing the map so that any late
      // deliver() closure (held by a proc.once('close') callback) hits the
      // _status !== 'settled' guard and becomes a no-op.
      token._status = 'settled';
    }
    this.tokens.clear();
  }

  /**
   * Running (not yet detached or settled) tokens of `kind`, oldest
   * registration first. Map insertion order is registration order.
   */
  listRunningOfKind(kind: DetachableKind): string[] {
    const ids: string[] = [];
    for (const [id, token] of this.tokens) {
      if (token._kind === kind && token._status === 'running' && !token._abort.signal.aborted) ids.push(id);
    }
    return ids;
  }

  /**
   * Targeted detach (Ctrl+B foreground target). Re-checks identity, kind and
   * eligibility at dispatch time: a completed, already-detached or unknown
   * token is skipped (returns `false`) — never falls through to a sibling.
   * Returns `true` only when the handler actually transitioned the token to
   * `'detached'` (its abort listener runs synchronously), so callers never
   * announce a detach that did not happen.
   */
  detach(toolUseId: string, kind?: DetachableKind): boolean {
    const token = this.tokens.get(toolUseId);
    if (token === undefined || token._status !== 'running' || token._abort.signal.aborted) return false;
    if (kind !== undefined && token._kind !== kind) return false;
    token._abort.abort();
    return (token._status as InternalToken['_status']) === 'detached';
  }

  /** Observable surface: list of in-flight detachable tool-use ids. */
  listRunning(): string[] {
    return [...this.tokens.keys()];
  }
}
