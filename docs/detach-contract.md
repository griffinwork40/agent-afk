# Detach Contract: Ctrl+B Backgrounding for In-Flight Tool Calls

**Status:** Compose is the only Ctrl+B detach target. Bash stays registered
for the bulk `detachAll()` contract but is never selected by the shortcut
(explicit `run_in_background` is the way to background a shell command).

## Problem

Ctrl+B already backgrounds in-flight foreground **subagents** by promoting them
to the `BackgroundAgentRegistry`. But long-running **bash** (and future **compose**)
calls have no equivalent — Ctrl+B during a `sleep 300 && pnpm test` simply did
nothing, leaving the model's turn parked on the tool call until it finishes or
times out (up to 10 minutes). This blocks the user from sending a new message
and from redirecting the agent's attention.

## Design

### Core Concept

A tool handler that opts in to the detach contract:

1. Registers with a per-session `DetachableToolRegistry` at the start of execution,
   receiving a `DetachToken`.
2. Listens for `token.detachSignal` (an `AbortSignal`).
3. When the signal fires (Ctrl+B), the handler:
   - Resolves its handler Promise with a placeholder `detachResult` (freeing the model's turn).
   - Keeps the underlying process running (does **not** kill it).
4. When the process eventually finishes, the handler calls `token.deliver()` with
   the real result, which the REPL injects into the next user turn.

### Ctrl+B foreground target

One press moves **one** logical unit. The resolver
(`src/cli/commands/interactive/foreground-target.ts`) re-reads the two existing
owners on every press and every banner repaint. It adds no registry of its own.

1. **Focused id**: when the terminal supplies one and it is eligible, it wins.
2. **Agent**: otherwise the oldest promotable, unclaimed foreground subagent
   (`SubagentControl.listPromotableForeground()`), promoted alone with
   `promoteForeground(id, queuedNote)`. The queued-message claim, confirm and
   drain path (`queued-flush.ts`) is unchanged.
3. **Compose**: otherwise the oldest running Compose call
   (`listRunningOfKind('compose')`), detached alone with
   `detach(id, 'compose')`. A Compose call is one DAG and one token. Its nodes
   are never targeted individually.
4. **Nothing eligible** (including Bash-only): Ctrl+B does nothing and the
   progress banner shows no Ctrl+B hint.

Both owners recheck identity, kind and liveness when the press is handled. A
target that completed, was already claimed or was already detached is skipped
and the press does not move on to a sibling. Success is announced only after the
owner confirms the transition. The bulk `promoteActiveForeground()` and
`detachAll()` primitives remain for their own contracts. The shortcut does not
use them.

The live banner hint (`ctrl+b to background agent` / `ctrl+b to background
compose`) comes from the same resolver. It is passed to the renderer as
`StreamRendererOptions.backgroundHint` and re-polled on the 80 ms tick. Compose-only
sessions without subagent control still get the shortcut and the hint.

### Invariants

**Invariant:D1 (Parallel-batch semantics, bulk API only):** When `detachAll()`
is called while `N > 1` detachable tool calls are running concurrently within
one batch, ALL of them are detached in the same pass. Ctrl+B no longer calls
`detachAll()`. It detaches one Compose token per press (see above). Each detached token carries its
own independent delivery channel; results arrive individually. No partial-batch
detach: a token that settled before `detachAll()` reaches it has already
deregistered itself and is simply skipped.

**Invariant:D2 (Provider parity):** The registry and token are wired through
`ToolHandlerContext`, which is shared by both the Anthropic-direct and
OpenAI-compatible dispatcher paths. The detach seam works identically for both
providers — no provider-specific code path is needed.

**Invariant:D3 (AbortGraph ownership):** `DetachableToolRegistry.cancelAll()`
MUST be called by session teardown (AbortGraph cascade). Detaching a bash call
frees the MODEL's turn, not the session's resource claim. The in-flight process
is still a child of the session; the session owns its lifetime. A cancelled
(session-aborted) process is still killed by the bash handler's existing
`abortHandler` (SIGKILL on the process group), which fires because the session's
`AbortSignal` was already wired into the handler at spawn time. The detach
signal and the session abort signal are separate; `cancelAll()` fires the detach
abort to unblock any poll-style handler, but the actual process kill remains the
session signal's responsibility.

### Detach vs. Yield

The existing **yield contract** (`user-yield.ts`) is for tools that are safe to
stop and redo later (polls, idempotent waits). The tool stops early when the
user has a queued message, freeing the turn.

The **detach contract** (this doc) is for tools that must NOT be interrupted
but CAN be decoupled from the model's attention — the process keeps running,
the model gets its turn back, and the result arrives later. These are orthogonal;
`bash` is detachable but never yieldable.

### Result Delivery

Detached bash results are delivered through the `DetachableToolRegistry`'s
`settled` event. The REPL's `BgResultNotifier` subscribes to a similar event
on the `BackgroundAgentRegistry`; the analogous notifier for detached tool calls
is wired in the same bootstrap path.

The result is injected as a model-context block into the **next user turn**,
exactly like background subagent results — the model sees it between turns, not
mid-turn (the provider consumes one input-stream message per turn).

## Files Changed

| File | Role |
|------|------|
| `src/agent/tools/detach-registry.ts` | `DetachableToolRegistry` class + `DetachToken` interface |
| `src/agent/tools/detach-bash.ts` | Bash-specific detach helpers (`bashDetachLabel`, `wireBashDetach`, `buildBashDelivery`, `DETACHABLE_TOOLS`) |
| `src/agent/tools/types.ts` | Added `detachRegistry?: DetachableToolRegistry` to `ToolHandlerContext` |
| `src/agent/tools/handlers/bash.ts` | Wires `wireBashDetach` when `context.detachRegistry` is present |
| `src/agent/tools/dispatcher.ts` | Reads `detachRegistry` from options; injects it via `callHandlerContext` for `DETACHABLE_TOOLS` |
| `src/cli/commands/interactive/shared.ts` | Added `detachRegistry?: DetachableToolRegistry` to `TurnHandles` |
| `src/agent/tools/detach-compose.ts` | Registers each Compose DAG as one `'compose'` token |
| `src/cli/commands/interactive/foreground-target.ts` | Single-target resolver + banner hint (agent, then Compose; Bash ineligible) |
| `src/cli/commands/interactive/turn-handler.bg-promotion.ts` | Ctrl+B handler: targeted `promoteForeground` / `detach(id, 'compose')` |

## Deferred Scope

- **BgResultNotifier wiring**: The `settled` event on `DetachableToolRegistry`
  needs a notifier (analogous to `BgResultNotifier`) wired at bootstrap to inject
  detached bash results into the next turn's model context. The registry emits
  the event; the bootstrap and `loop-iteration.ts` consumer are the follow-up.
- **TUI notification**: The ToolLane overlay should show "detached — result
  pending" for a detached bash call. Currently the lane just disappears from the
  turn's tool list when the placeholder result arrives.
- **Session bootstrap wiring**: The `DetachableToolRegistry` instance needs to be
  constructed at bootstrap alongside `BackgroundAgentRegistry` and passed into
  the `SessionToolDispatcherOptions`. The `TurnHandles.detachRegistry` field is
  the hook point.

## Testing

```bash
pnpm test src/agent/tools/detach-registry.test.ts
pnpm test src/cli/commands/interactive/foreground-target.test.ts
pnpm test src/agent/tools/handlers/bash.detach.test.ts
pnpm test src/agent/tools/user-yield.test.ts
pnpm test src/cli/commands/interactive/queued-flush.test.ts
```
