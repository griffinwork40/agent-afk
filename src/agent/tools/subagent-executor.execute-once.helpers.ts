/**
 * Named helpers extracted from `executeOnce` to satisfy the 200-line function
 * ceiling (#3481).  Every helper takes explicit parameters — no closures over
 * enclosing locals — so each is independently testable.
 *
 * @module agent/tools/subagent-executor.execute-once.helpers
 */

import { SubagentManager } from '../subagent.js';
import type { AgentInput } from './subagent/input-parse.js';
import { createIsolatedWorktree } from './handlers/worktree-managed.js';
import { describeWorktreeSetupFailure } from '../worktree/worktree-setup.js';
import { buildIsolatedSlug } from '../worktree/isolated-slug.js';
import {
  lockWorktreeForBackground,
  teardownBackgroundWorktree,
} from './handlers/worktree-managed.background.js';
import type { StreamCutProbe } from '../subagent/stream-cut-retry.js';
import type { ForkSubagentOptions } from '../subagent/fork-types.js';
import { debugLog } from '../../utils/debug.js';
import { appendImageBlocks } from '../content/image-blocks.js';
import { resolveSubagentAttachments } from './subagent/attachment-resolve.js';
import { inboundAttachmentRegistry, type InboundAttachmentReader } from '../content/attachment-registry.js';
import { emitTelemetry, truncate } from './subagent/failure-payload.js';
import { stripEscapeSequences } from '../../utils/terminal-sanitize.js';
import { errorMessage } from '../../utils/errors.js';
import type { SpawnReceipt } from './delegation-budget.js';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { RegisteredAgent } from '../agents/index.js';
import type { SubagentExecutorContext } from './subagent-executor/types.js';
import type { TraceOrigin, TraceActor } from '../session/session-identity.js';
import type { AgentConfig } from '../types/config-types.js';
import type { ToolResult } from './types.js';
import { runBackgroundBranch } from './subagent/background-branch.js';
import { backgroundTarget } from './subagent/background-delivery.js';
import { projectKeyForCwd } from '../goals/goal-utils.js';
import { withCatalogNotice } from './subagent-executor.notices.js';
import { updateWaveUnit } from '../manifest/write.js';
import type { TraceSink } from '../trace/index.js';

// ---------------------------------------------------------------------------
// Isolation-worktree setup
// ---------------------------------------------------------------------------

export interface IsolationWorktreeResult {
  /** Paths needed to tear down the worktree on completion. */
  teardown: { repoRoot: string; worktreePath: string };
  /**
   * Set when the repo-declared worktree setup (#3601) did not succeed. For
   * agent-tool callers it is prepended to `parsed.prompt` for the child; DAG
   * callers wrap `promptBuilder` themselves (dag-subagent.dispatch.ts). The
   * caller also surfaces it to the parent in the tool result.
   */
  setupNotice?: string;
}

export interface SetupIsolationWorktreeArgs {
  parsed: Pick<AgentInput, 'prompt' | 'mode' | 'agent_type' | 'id_prefix' | 'task_slug'>;
  currentCwd: string | undefined;
  isolationCounterRef: { value: number };
  childConfig: Pick<AgentConfig, 'cwd'>;
  /** DAG keeps its node-specific failure text; agent dispatch returns a ToolResult. */
  dagNodeId?: string;
  childWriteCapable: boolean;
  probe: StreamCutProbe | undefined;
  budgetReceipt: SpawnReceipt | undefined;
  /** Session abort signal; cancels a running repo-declared setup (#3601). */
  signal?: AbortSignal;
}

/**
 * Creates an isolated worktree for `isolation:"worktree"` dispatches and
 * mutates `childConfig.cwd` to point at it.  Returns the teardown descriptor
 * on success, `{ skipped: true }` when the agent is read-only, or
 * `{ error }` that the caller should return immediately. DAG callers always
 * create a foreground tree and throw their historical node-specific error.
 */
export function setupIsolationWorktree(
  args: SetupIsolationWorktreeArgs & { dagNodeId: string; childWriteCapable: true },
): Promise<IsolationWorktreeResult>;
export function setupIsolationWorktree(
  args: SetupIsolationWorktreeArgs,
): Promise<IsolationWorktreeResult | { skipped: true } | { error: ToolResult }>;
export async function setupIsolationWorktree(
  args: SetupIsolationWorktreeArgs,
): Promise<IsolationWorktreeResult | { skipped: true } | { error: ToolResult }> {
  const {
    parsed,
    currentCwd,
    isolationCounterRef,
    childConfig,
    childWriteCapable,
    budgetReceipt,
  } = args;

  if (!childWriteCapable) {
    debugLog(
      `[isolation] skipped worktree for read-only ${parsed.agent_type ?? 'generic'}`,
    );
    return { skipped: true };
  }

  const anchorCwd = currentCwd ?? process.cwd();
  try {
    const iso = await createIsolatedWorktree({
      cwd: anchorCwd,
      slugHint: buildIsolatedSlug({ taskSlug: parsed.task_slug, idPrefix: parsed.id_prefix, counter: ++isolationCounterRef.value }),
      ...(args.signal !== undefined ? { signal: args.signal } : {}),
    });
    childConfig.cwd = iso.path;
    const teardown = { repoRoot: iso.repoRoot, worktreePath: iso.path };
    if (parsed.mode === 'background') {
      await lockWorktreeForBackground(iso.repoRoot, iso.path);
    }
    // Best-effort setup (#3601): a failure never fails the dispatch, but the
    // child must know its tree may lack dependencies, so tell it up front.
    const setupNotice = describeWorktreeSetupFailure(iso.setup, iso.path);
    if (setupNotice === undefined) return { teardown };
    parsed.prompt = `${setupNotice}\n\n${parsed.prompt}`;
    return { teardown, setupNotice };
  } catch (err) {
    const message = errorMessage(err);
    budgetReceipt?.rollback();
    if (args.dagNodeId !== undefined) {
      throw new Error(
        `Failed to create isolated worktree for DAG node "${args.dagNodeId}": ${message}. ` +
        `isolation:"worktree" requires the session to run inside a git repository.`,
      );
    }
    return {
      error: {
        content:
          `Failed to create isolated worktree for the subagent: ${message}. ` +
          `isolation:"worktree" requires the dispatching session to run inside a git repository.`,
        isError: true,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Fork + cancel-between-retry check
// ---------------------------------------------------------------------------

export interface ForkAndCheckCancelArgs {
  ctx: SubagentExecutorContext;
  parsed: AgentInput;
  childConfig: AgentConfig;
  namedAgent: RegisteredAgent | undefined;
  /** From buildChildConfig — the allowlist scoped to this child. */
  nestedAgentAllowlist: string[] | undefined;
  isolationTeardown: { repoRoot: string; worktreePath: string } | undefined;
  /** Getter, not a snapshot: must be read after the forkSubagent await. */
  getCancelGeneration: () => number;
  retryCancelGeneration: number | undefined;
  budgetReceipt: SpawnReceipt | undefined;
  childManager: { teardownAll: () => Promise<void> } | undefined;
  identity: { origin?: TraceOrigin; actor?: TraceActor };
  depth: number;
  updateCurrentWaveUnit: (
    callId: string,
    status: 'running' | 'done' | 'failed',
    error?: string,
    cwd?: string,
  ) => void;
  callId: string;
  /** Default-tier model fallback from buildChildConfig (undefined = not eligible). */
  modelFallback?: ForkSubagentOptions['modelFallback'];
  /** D8: continuation fork (resume the seeded journal); undefined on ordinary dispatches. */
  continuation?: ForkSubagentOptions['continuation'];
}

export type ForkResult =
  | { handle: Awaited<ReturnType<SubagentManager['forkSubagent']>>; cancelled: false }
  | { cancelled: true; result: ToolResult }
  | { forkError: true; result: ToolResult };

/**
 * Forks the subagent and immediately checks whether a cancel-between-retry
 * signal arrived while the fork was in flight.  Returns the live handle, a
 * cancellation sentinel, or a fork-error sentinel.
 */
export async function forkAndCheckCancel(
  args: ForkAndCheckCancelArgs,
): Promise<ForkResult> {
  const {
    ctx,
    parsed,
    childConfig,
    namedAgent,
    nestedAgentAllowlist,
    isolationTeardown,
    getCancelGeneration,
    retryCancelGeneration,
    budgetReceipt,
    childManager,
    identity,
    depth,
    updateCurrentWaveUnit,
    callId,
  } = args;

  let handle: Awaited<ReturnType<SubagentManager['forkSubagent']>>;
  try {
    handle = await ctx.subagentManager.forkSubagent({
      parent: ctx.parentSession,
      parentId: callId,
      config: childConfig,
      yieldEnabled: true, // foreground agent-tool dispatch (#4297 F-C2)
      idPrefix: parsed.id_prefix,
      agentType:
        namedAgent !== undefined
          ? namedAgent.name
          : parsed.id_prefix && parsed.id_prefix !== 'agent-tool'
          ? stripEscapeSequences(parsed.id_prefix)
              .replace(/[\r\n]+/g, ' ')
              .trim() || 'agent'
          : stripEscapeSequences(parsed.prompt)
              .replace(/[\r\n]+/g, ' ')
              .slice(0, 40)
              .trim() || 'agent',
      ...(namedAgent !== undefined ? { resolvedAgentType: namedAgent.name } : {}),
      promptHead: stripEscapeSequences(parsed.prompt)
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 80)
        .trim(),
      denyElicitations: true,
      progressEvents: parsed.progress_events,
      ...(nestedAgentAllowlist !== undefined ? { nestedAgentAllowlist } : {}),
      ...(args.modelFallback !== undefined ? { modelFallback: args.modelFallback } : {}),
      ...(args.continuation !== undefined ? { continuation: args.continuation } : {}),
    });
  } catch (err) {
    const message = errorMessage(err);
    budgetReceipt?.rollback();
    updateCurrentWaveUnit(callId, 'failed', message);
    void emitTelemetry({
      ...identity,
      event: 'subagent.failed',
      subagent_id: 'unknown',
      id_prefix: parsed.id_prefix,
      parent_session_id: ctx.parentSession.sessionId,
      status: 'failed',
      error_message: truncate(message),
      depth,
    });
    if (isolationTeardown && parsed.mode === 'background') {
      await teardownBackgroundWorktree(isolationTeardown).catch((e: unknown) =>
        debugLog(
          `[isolation] background worktree teardown failed after fork error: ${String(e)}`,
        ),
      );
    }
    return { forkError: true, result: { content: `Failed to fork subagent: ${message}`, isError: true } };
  }

  // Check for cancel that arrived while fork was in flight.
  if (retryCancelGeneration !== undefined && getCancelGeneration() !== retryCancelGeneration) {
    await childManager?.teardownAll();
    await handle.cancel();
    budgetReceipt?.rollback();
    if (isolationTeardown && parsed.mode === 'background') {
      await teardownBackgroundWorktree(isolationTeardown).catch((e: unknown) =>
        debugLog(
          `[isolation] background worktree teardown failed after cancel: ${String(e)}`,
        ),
      );
    }
    return { cancelled: true, result: { content: 'Agent tool call aborted', isError: true } };
  }

  return { handle, cancelled: false };
}

// ---------------------------------------------------------------------------
// Foreground prompt / attachment resolution
// ---------------------------------------------------------------------------

export interface ResolveChildPromptArgs {
  parsed: AgentInput;
  childScopeInputs: {
    parentReadRoots: string[] | undefined;
    parentCwd: string | undefined;
  };
  currentCwd: string | undefined;
  sessionId: string | undefined;
  attachmentRegistry?: InboundAttachmentReader;
}

export type ResolveChildPromptResult =
  | { prompt: string | ContentBlockParam[]; error?: never }
  | { error: ToolResult; prompt?: never };

/**
 * Resolves the foreground child prompt, expanding any declared attachment
 * paths into inline image blocks.  Returns the resolved prompt or a
 * `ToolResult` error the caller should return immediately.
 */
export async function resolveChildPrompt(
  args: ResolveChildPromptArgs,
): Promise<ResolveChildPromptResult> {
  const { parsed, childScopeInputs, currentCwd, sessionId, attachmentRegistry } = args;

  if (parsed.attachments === undefined) {
    return { prompt: parsed.prompt };
  }

  try {
    const attachments = await resolveSubagentAttachments({
      paths: parsed.attachments,
      resolveBase:
        childScopeInputs.parentCwd ?? currentCwd ?? childScopeInputs.parentReadRoots?.[0],
      readRoots: childScopeInputs.parentReadRoots,
      sessionId,
      registry: attachmentRegistry ?? inboundAttachmentRegistry,
    });
    const blocks: ContentBlockParam[] = [{ type: 'text', text: parsed.prompt }];
    appendImageBlocks(blocks, attachments);
    return { prompt: blocks };
  } catch (err) {
    return {
      error: {
        content: `Agent tool attachment resolution failed: ${errorMessage(err)}`,
        isError: true,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Background dispatch
// ---------------------------------------------------------------------------

export interface RunBackgroundDispatchArgs {
  handle: Awaited<ReturnType<SubagentManager['forkSubagent']>>;
  ctx: SubagentExecutorContext;
  parsed: AgentInput;
  childConfig: AgentConfig;
  waveId: string | undefined;
  callId: string;
  budgetRelease: (() => void) | undefined;
  isolationTeardown: { repoRoot: string; worktreePath: string } | undefined;
  traceWriter: TraceSink | undefined;
  /** Executor's current working directory; used to derive the project-scoped goal key. */
  currentCwd: string | undefined;
}

/**
 * Dispatches the subagent in background mode and returns the immediate
 * ToolResult.  Wires the wave-unit settlement callback and the optional
 * background-worktree teardown.
 */
export function runBackgroundDispatch(args: RunBackgroundDispatchArgs): Promise<ToolResult> {
  const {
    handle, ctx, parsed, childConfig,
    waveId, callId, budgetRelease, isolationTeardown, traceWriter, currentCwd,
  } = args;

  // Derive the project-scoped goal key so the registry snapshots and later
  // compares the goal for the correct project, not the global fallback key.
  const projectKey = projectKeyForCwd(currentCwd ?? ctx.cwd);

  return withCatalogNotice(
    runBackgroundBranch({
      handle,
      ...backgroundTarget(ctx),
      prompt: parsed.prompt,
      model: childConfig.model,
      parentSessionId: ctx.parentSession.sessionId,
      onSettled: waveId !== undefined
        ? (isError) => { updateWaveUnit(waveId, callId, isError ? 'failed' : 'done'); }
        : undefined,
      budgetRelease,
      onCleanup: isolationTeardown
        ? async () => {
            const result = await teardownBackgroundWorktree(isolationTeardown);
            debugLog(`background worktree teardown: ${JSON.stringify(result)}`);
          }
        : undefined,
      isolationTeardown,
      projectKey,
    }),
    childConfig.model,
    traceWriter,
  );
}

// ---------------------------------------------------------------------------
// Nested-dispatch scope gate
// ---------------------------------------------------------------------------

/**
 * Returns a `ToolResult` refusal when `requestedType` is outside the
 * `nestedScope` allowlist, or `undefined` when the dispatch is permitted.
 */
export function checkNestedScope(
  nestedScope: readonly string[],
  requestedType: string | undefined,
): ToolResult | undefined {
  if (requestedType !== undefined && nestedScope.includes(requestedType)) {
    return undefined; // permitted
  }
  return {
    content:
      nestedScope.length === 0
        ? 'This agent is not permitted to dispatch any nested agents ' +
          '(its definition granted the dispatch tool but named zero allowed ' +
          'types, e.g. `Agent()`). Complete the task with your own tools.'
        : `This agent may only dispatch the following agent type(s): ${nestedScope.join(', ')}. ` +
          (requestedType === undefined
            ? 'A bare dispatch with no agent_type is not permitted here — ' +
              'set agent_type to one of the allowed types, or complete the task with your own tools.'
            : `agent_type "${requestedType}" is out of scope.`),
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Remote dispatch gate
// ---------------------------------------------------------------------------

import { executeRemoteAgentDispatch } from './subagent-executor.execute-once.remote.js';

/**
 * When `parsed.host` is set, releases the budget receipt and delegates to
 * `executeRemoteAgentDispatch`.  Returns the `ToolResult` so the caller can
 * `return` it immediately, or `undefined` when the local path should proceed.
 *
 * Extracted here to keep `executeOnce` within the 200-line ceiling.
 *
 * Invariant: the delegation-budget slot (concurrent-spawn count) is acquired
 * BEFORE this helper is called and is held for the entire SSH session — from
 * the `delegationBudget.recordSpawn` call in `executeOnce` through to the
 * `rollback()` / `release()` call inside this function.  This is intentional:
 * a remote dispatch occupies a real concurrency slot just like a local one,
 * preventing unbounded fan-out even though no local AgentSession is forked.
 * The slot is rolled back (not consumed) on any pre-execution failure path
 * (isRemoteRun refusal, isolation guard, host-resolve error) so those slots
 * remain available for subsequent local dispatches.
 *
 * Gates that apply to BOTH local and remote paths (enforced in `executeOnce`
 * before this call): depth check, delegation-budget canSpawn/recordSpawn.
 * Gates that apply ONLY to the local path (after this call returns undefined):
 * `evaluateDispatchUsageForModel` — skipped because the remote session runs
 * its own model; a local usage notice would be misleading (no local tokens
 * are consumed).  `emitTelemetry` (inside forkAndCheckCancel) and
 * `appendRoutingDecision` — skipped for parity with the `remote_agent` tool,
 * which also omits them; the remote host's own session records those events.
 */
export async function checkAndRunRemoteDispatch(
  parsed: Pick<AgentInput, 'host' | 'prompt' | 'model' | 'isolation' | 'cwd' | 'agent_type'>,
  signal: AbortSignal,
  budgetReceipt: SpawnReceipt | undefined,
  callId: string,
  updateCurrentWaveUnit: (
    callId: string,
    status: 'running' | 'done' | 'failed',
    error?: string,
    cwd?: string,
  ) => void,
  // L6-02 (#5546): caller's effective allowlist — present when the caller is
  // a restricted agent. Threaded through to executeRemoteAgentDispatch so it
  // can refuse a restricted+agent_type remote dispatch.
  callerAllowedTools?: string[],
): Promise<ToolResult | undefined> {
  if (parsed.host === undefined) return undefined;
  // Remote runs don't consume local delegation budget — roll it back rather
  // than releasing it, so the slot stays available for future local dispatches.
  // release() is called only after a successful runRemoteAgent completes;
  // on every early-return failure path inside executeRemoteAgentDispatch
  // (isRemoteRun guard, isolation guard, host-resolve error) the caller never
  // ran, so we must not permanently burn the slot.
  updateCurrentWaveUnit(callId, 'running');
  const result = await executeRemoteAgentDispatch(parsed, signal, {}, callerAllowedTools);
  if (result.isError) {
    budgetReceipt?.rollback();
    updateCurrentWaveUnit(callId, 'failed', typeof result.content === 'string' ? result.content.slice(0, 500) : undefined);
  } else {
    budgetReceipt?.release();
    updateCurrentWaveUnit(callId, 'done');
  }
  return result;
}


