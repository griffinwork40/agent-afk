/**
 * Provider-event → OutputEvent transforms.
 *
 * Pure mapping from the normalized `ProviderEvent` dialect (declared in
 * `src/agent/provider.ts`) to the `OutputEvent` shape that
 * {@link IAgentSession.sendMessageStream} yields.
 *
 * No queue, no background task, no async iteration — just a synchronous
 * switch that `sendMessageStream` calls once per event.
 *
 * @module agent/session/stream-consumer
 */

import type { ProviderEvent, ProviderProgress, ProviderUsage } from '../provider.js';
import { recordToolOutput, recordToolUseStart, type ToolEventAccumulator } from './stream-consumer.tool-events.js';
import type {
  Message,
  OutputEvent,
  PermissionMode,
  ResponseMetadata,
  SessionMetadata,
} from '../types.js';
import { BudgetExceededError } from '../../utils/errors.js';
import type { TraceSink } from '../trace/index.js';
import type { BudgetNotices } from './accounting-accumulator.js';
import { renderToolResult } from '../tools/render-registry.js';
import { truncateContent } from './stream-consumer.preview.js';
import { handleSessionInit, handleTurnCompleted } from './stream-consumer.turn-handlers.js';
import { isOutputCapKill } from '../tools/handlers/_output-cap.js';
import { billingToUsageFields } from '../usage.billing.js';

/** Callbacks the transform needs to produce side effects. */
export type TransformDeps = ToolEventAccumulator & {
  conversationHistory: Message[];
  getSessionMetadata: () => SessionMetadata;
  setSessionMetadata: (updater: (prev: SessionMetadata) => SessionMetadata) => void;
  updateSessionIdentity: (sessionId?: string) => void;
  resolveInitialization: () => void;
  setLastResponseMetadata: (metadata: ResponseMetadata) => void;
  /**
   * Hard cost ceiling in USD. Accumulated across `turn.completed` events;
   * when crossed, `abortBudget()` is called and the stream loop exits.
   */
  maxBudgetUsd?: number;
  /**
   * Called when `maxBudgetUsd` is exceeded. Implementors should abort the
   * session's internal AbortController.
   */
  abortBudget?: (reason: BudgetExceededError) => void;
  /**
   * Live lifetime spend counted against `maxBudgetUsd`. Read after
   * `setLastResponseMetadata` has recorded the completing turn, so it must
   * already include that turn. Always wired by `buildTransformDeps`.
   */
  getLifetimeCostUsd?: () => number;
  /**
   * Spend seen at the last `turn.completed`. Without `getLifetimeCostUsd` (a
   * consumer that has no session accounting) it is the accumulator itself, so
   * such callers must pass the same `deps` object across calls.
   */
  _runningCostUsd?: number;
  /**
   * Called once when the running cost first crosses the 80% warning threshold
   * of `maxBudgetUsd`. Fired before the turn's `done` event is returned.
   * Not called if the 100% ceiling is crossed on the same turn (the abort
   * takes precedence). Implementors should push a Telegram/operator notice.
   *
   * @param runningCostUsd  Cumulative cost at the moment of the crossing.
   * @param maxBudgetUsd    The configured ceiling in USD.
   */
  warnBudget?: (runningCostUsd: number, maxBudgetUsd: number) => void;
  /**
   * Budget notices already produced. `buildTransformDeps` passes the session's
   * own object, which the subagent gate shares, so a notice from either gate is
   * seen by the other immediately, including mid-turn.
   */
  budgetNotices?: BudgetNotices;
  /**
   * Called once when running cost first crosses the 100% ceiling, immediately
   * before `abortBudget()` fires. Implementors should push a final
   * Telegram/operator notice. Must never throw — a notification failure must
   * not delay or bypass budget enforcement. Fire-and-forget only.
   *
   * @param runningCostUsd  Cumulative cost at the moment of the crossing.
   * @param maxBudgetUsd    The configured ceiling in USD.
   */
  notifyBudgetAbort?: (runningCostUsd: number, maxBudgetUsd: number) => void;
  /**
   * Witness-layer trace writer. When provided, a `budget` event fires on
   * the same turn that crosses `maxBudgetUsd`, before `abortBudget` runs.
   * The event is the threshold-breach record; the subsequent abort + the
   * later `closure: budget_exceeded` are the termination records. Today
   * the only `kind` emitted is `'monetary'`.
   */
  traceWriter?: TraceSink;
};

/**
 * Parse persisted output envelope from SDK tool results.
 * Extracts size label, size in bytes, and file path.
 * @returns Parsed envelope data or null if not a persisted output format
 */
export function parsePersistedOutput(
  content: string,
): { sizeLabel: string; sizeBytes: number; absolutePath: string } | null {
  const regex = /Output too large \((\d+(?:\.\d+)?)\s*(B|KB|MB|GB)\)\.\s*Full output saved to:\s*(\/[^\n]+)/;
  const match = content.match(regex);

  if (!match || !match[1] || !match[2] || !match[3]) {
    return null;
  }

  const sizeStr = match[1];
  const unit = match[2];
  const path = match[3];
  const sizeNum = parseFloat(sizeStr);

  let sizeBytes = sizeNum;
  if (unit === 'KB') {
    sizeBytes = sizeNum * 1024;
  } else if (unit === 'MB') {
    sizeBytes = sizeNum * 1024 * 1024;
  } else if (unit === 'GB') {
    sizeBytes = sizeNum * 1024 * 1024 * 1024;
  }

  let sizeLabel = sizeStr;
  if (sizeNum % 1 === 0) {
    sizeLabel = String(Math.floor(sizeNum));
  }
  sizeLabel += unit;

  return {
    sizeLabel,
    sizeBytes: Math.round(sizeBytes),
    absolutePath: path.trim(),
  };
}

export function usageToMetadata(usage: ProviderUsage, sessionId: string | undefined, userMessageId?: string): ResponseMetadata {
  const usageObj: Record<string, unknown> = { ...(usage.raw ?? {}) };
  if (usage.inputTokens !== undefined) usageObj['input_tokens'] = usage.inputTokens;
  if (usage.outputTokens !== undefined) usageObj['output_tokens'] = usage.outputTokens;
  if (usage.cachedInputTokens !== undefined) usageObj['cache_read_input_tokens'] = usage.cachedInputTokens;
  if (usage.cacheCreationTokens !== undefined) usageObj['cache_creation_input_tokens'] = usage.cacheCreationTokens;
  if (usage.totalTokens !== undefined) usageObj['total_tokens'] = usage.totalTokens;
  // Context-window footprint (last-round occupancy, provider-computed). Carried
  // so the REPL footer's context-% (computed from local stats, not the SDK
  // sampler) matches the live status line. See cli/slash/session-stats.ts.
  if (usage.contextWindowTokens !== undefined) usageObj['context_window_tokens'] = usage.contextWindowTokens;
  // Billing-normalized counts (#3878) for the session/subagent rollups.
  Object.assign(usageObj, billingToUsageFields(usage.billing));

  return {
    ...(userMessageId !== undefined ? { userMessageId } : {}),
    sessionId,
    stopReason: usage.stopReason ?? undefined,
    resultSubtype: usage.resultSubtype,
    durationMs: usage.durationMs,
    durationApiMs: usage.durationApiMs,
    totalCostUsd: usage.totalCostUsd,
    ...(usage.overageCostUsd !== undefined ? { overageCostUsd: usage.overageCostUsd } : {}),
    ...(usage.overageRequests !== undefined ? { overageRequests: usage.overageRequests } : {}),
    isError: usage.isError,
    usage: Object.keys(usageObj).length > 0 ? usageObj : undefined,
    modelUsage: usage.modelUsage,
    permissionDenials: usage.permissionDenials,
    errors: usage.errors,
  };
}

function buildToolOutputEvent(
  event: Extract<ProviderEvent, { type: 'tool.output' }>,
): OutputEvent {
  // Per-tool display formatter (e.g. memory tools' JSON → "3 results
  // (2 facts, 1 procedure)") runs here, BEFORE `truncateContent` mangles
  // single-line content over 80 chars. The formatter sees the raw
  // handler output and produces a short string; the renderer surfaces it
  // via `chunk.display`. Skipped for error results so the user sees the
  // actual error text instead of a stale success summary. Registry lookup
  // is keyed on `toolName`; if the provider didn't supply one (OpenAI
  // Codex synthesizes some events without it), `renderToolResult`
  // returns null and we fall through to the existing pipeline.
  const display =
    event.isError === true
      ? null
      : renderToolResult(event.toolName, event.content);
  const displayPassthrough = display !== null ? { display } : {};

  // Plumb concurrency-batch membership through to the ToolResultChunk so the
  // tool-lane render can badge a parallel wave (batchSize>1) distinctly from
  // sequential dispatch. Both are present or both absent (stamped together by
  // executeBatch); the `typeof` guard keeps the type honest for providers that
  // don't batch.
  const batchPassthrough =
    typeof event.batchIndex === 'number' && typeof event.batchSize === 'number'
      ? { batchIndex: event.batchIndex, batchSize: event.batchSize }
      : {};

  // Plumb the failure class through so the tool-lane can tell a deliberate
  // refusal (permission gate, hook block, domain policy) from a tool that
  // actually broke, and render the former neutrally. Must be spread into BOTH
  // return branches below — the persisted-output branch builds its chunk
  // separately, and a rejection large enough to be persisted is still a
  // rejection.
  const failureClassPassthrough = event.failureClass
    ? { failureClass: event.failureClass }
    : {};

  // Plumb compose soft-deadline partial flag through to both return branches.
  // A persisted-output compose result can still carry incomplete: true when one
  // or more of its nodes hit the soft deadline; omitting it from the persisted
  // branch would silently drop the partial signal and leave compose_partial_nodes
  // un-counted in the facet for any compose whose output was large enough to
  // spill to disk.
  const incompletePassthrough =
    event.incomplete === true
      ? {
          incomplete: true as const,
          ...(event.incompleteReason !== undefined && { incompleteReason: event.incompleteReason }),
          ...(event.partialNodeCount !== undefined && { partialNodeCount: event.partialNodeCount }),
        }
      : {};

  const parsed = parsePersistedOutput(event.content);
  if (parsed) {
    return {
      type: 'chunk',
      chunk: {
        type: 'tool_result',
        toolUseId: event.toolUseId,
        content: `Output persisted (${parsed.sizeLabel}) → ${parsed.absolutePath}`,
        isError: event.isError === true,
        persistedPath: parsed.absolutePath,
        sizeBytes: parsed.sizeBytes,
        sizeLabel: parsed.sizeLabel,
        ...displayPassthrough,
        ...batchPassthrough,
        ...failureClassPassthrough,
        ...incompletePassthrough,
      },
    };
  }

  // Invariant: `chunk.truncated` reflects the HANDLER's overflow signal
  // (`event.truncated`, plumbed from `ToolResult.truncated`) — NOT the
  // local 80-char display clip computed below. The display clip is a
  // cosmetic preview for the live tool-lane; its size is implicit in
  // `lineCount` and `content` length, and the renderer reads those.
  // Routing the overflow signal through `chunk.truncated` is what lets
  // subagent traces (handle.ts records `chunk.truncated`) distinguish
  // "got 100KB of legitimate output" from "got 100KB then killed"
  // without substring-scanning content for the `[output truncated …]`
  // sentinel. Prior versions conflated this field with display clipping;
  // see PR introducing `ToolResult.truncated` for the rationale.
  const { content: previewContent, lineCount, sizeBytes, sizeLabel, tailPreview, hiddenLineCount } = truncateContent(event.content);
  return {
    type: 'chunk',
    chunk: {
      type: 'tool_result',
      toolUseId: event.toolUseId,
      content: previewContent,
      isError: event.isError === true,
      sizeBytes,
      sizeLabel,
      ...(event.truncated === true && { truncated: true }),
      // Read the kill sentinel from the RAW content: truncateContent's preview
      // above drops the trailing note, so the renderer cannot recover it.
      ...(event.truncated === true && isOutputCapKill(event.content) && { outputCapKilled: true }),
      ...(event.capturePath !== undefined && { capturePath: event.capturePath }),
      ...(lineCount !== undefined && { lineCount }),
      ...(tailPreview !== undefined && tailPreview.length > 0 && { tailPreview }),
      ...(hiddenLineCount !== undefined && { hiddenLineCount }),
      ...(event.exitCode !== undefined && { exitCode: event.exitCode }),
      ...(event.durationMs !== undefined && { durationMs: event.durationMs }),
      ...incompletePassthrough,
      ...displayPassthrough,
      ...batchPassthrough,
      ...failureClassPassthrough,
    },
  };
}

/** Map a provider `progress` event to the output-layer shape with explicit field allow-list. */
function mapProgressEvent(progress: ProviderProgress): OutputEvent {
  return {
    type: 'progress',
    progress: {
      taskId: progress.taskId,
      description: progress.description,
      ...(progress.summary !== undefined ? { summary: progress.summary } : {}),
      ...(progress.roundsUsed !== undefined ? { roundsUsed: progress.roundsUsed } : {}),
      ...(progress.budget !== undefined ? { budget: progress.budget } : {}),
      ...(progress.lastToolName !== undefined ? { lastToolName: progress.lastToolName } : {}),
      totalTokens: progress.totalTokens,
      toolUses: progress.toolUses,
      durationMs: progress.durationMs,
    },
  };
}

/** Map a provider `paused` event to the output-layer `paused` shape. */
function mapPausedEvent(event: Extract<ProviderEvent, { type: 'paused' }>): Extract<OutputEvent, { type: 'paused' }> {
  if (event.reason === 'network') {
    return {
      type: 'paused',
      reason: 'network',
      autoResume: true,
      waitDeadline: event.waitDeadline,
      attempt: event.attempt,
    };
  }
  return {
    type: 'paused', reason: event.reason,
    ...(event.resetsAt !== undefined && { resetsAt: event.resetsAt }),
    ...(event.accountId !== undefined && { accountId: event.accountId }),
    ...(event.autoResume !== undefined && { autoResume: event.autoResume }),
    ...(event.waitDeadline !== undefined && { waitDeadline: event.waitDeadline }),
    ...(event.provider !== undefined && { provider: event.provider }),
    ...(event.plan !== undefined && { plan: event.plan }),
  };
}

/**
 * Transform a single `ProviderEvent` into an `OutputEvent` (or null for
 * events that don't produce user-visible output like `session.status`).
 *
 * Side effects (conversation history, metadata, initialization) are
 * dispatched through the `deps` callbacks synchronously.
 */
export function transformProviderEvent(
  event: ProviderEvent,
  deps: TransformDeps,
): OutputEvent | null {
  switch (event.type) {
    case 'session.init':
      return handleSessionInit(event.info, deps);

    case 'session.status': {
      deps.setSessionMetadata((prev) => ({
        ...prev,
        sessionId: event.sessionId,
        ...(event.permissionMode !== undefined
          ? { permissionMode: event.permissionMode as PermissionMode }
          : { permissionMode: prev.permissionMode }),
        ...(event.status !== undefined
          ? { status: event.status as SessionMetadata['status'] }
          : {}),
      }));
      return null;
    }

    case 'delta.text':
      return {
        type: 'chunk',
        chunk: {
          type: 'content',
          content: event.text,
          metadata: { eventType: 'delta', deltaType: 'text_delta' },
        },
      };

    case 'delta.reasoning':
      return {
        type: 'chunk',
        chunk: {
          type: 'thinking',
          content: event.text,
          metadata: { eventType: 'delta', deltaType: 'thinking_delta' },
        },
      };

    case 'assistant.message':
      if (event.sessionId) deps.updateSessionIdentity(event.sessionId);
      if (event.text) {
        const assistantMessage: Message = { role: 'assistant', content: event.text, timestamp: new Date() };
        deps.conversationHistory.push(assistantMessage);
        return { type: 'message', message: assistantMessage };
      }
      return null;

    case 'tool.use.start':
      recordToolUseStart(deps, event);
      return {
        type: 'chunk',
        chunk: {
          type: 'tool_use_detail',
          toolUseId: event.toolUseId,
          toolName: event.toolName,
          toolInput: event.toolInput,
          toolInputRaw: event.toolInputRaw,
          ...(event.pending ? { pending: true as const } : {}),
        },
      };

    case 'tool.use':
      return {
        type: 'chunk',
        chunk: {
          type: 'tool_use',
          content: event.summary,
          metadata: {
            eventType: 'tool_use_summary',
            precedingToolUseIds: event.toolUseIds,
          },
        },
      };

    case 'tool.output': {
      // What ran this turn: names for the daemon Done probe, full events (with
      // inputs) for Done-evidence classification. See stream-consumer.tool-events.ts.
      recordToolOutput(deps, event);
      return buildToolOutputEvent(event);
    }

    case 'tool.diff':
      // Sidecar render-only event — passes through verbatim. The CLI
      // `tool-lane` attaches the diff to the already-rendered tool result
      // by `toolUseId`; other surfaces (Telegram, JSON output) can ignore
      // it without breaking the legacy event stream.
      return {
        type: 'chunk',
        chunk: {
          type: 'tool_diff',
          toolUseId: event.toolUseId,
          diff: event.diff,
        },
      };

    case 'progress':
      return mapProgressEvent(event.progress);

    case 'suggestion':
      return { type: 'suggestion', suggestion: event.suggestion };

    case 'turn.completed':
      return handleTurnCompleted(event, deps);

    case 'error':
      return { type: 'error', error: event.error };

    case 'paused':
      return mapPausedEvent(event);

    case 'resumed':
      return {
        type: 'resumed',
        hotSwapped: event.hotSwapped,
        ...(event.accountId !== undefined ? { accountId: event.accountId } : {}),
      };

    case 'stream.retry':
      return { type: 'stream_retry' };

    case 'rate_limit':
      // Live backoff signal — pass the retry-after through so the surface can
      // render `rate-limited · retrying in ~Ns`. Fields beyond retryAfterMs
      // (status/attempt) are trace-only and intentionally dropped here.
      return {
        type: 'rate_limit',
        ...(event.retryAfterMs !== undefined ? { retryAfterMs: event.retryAfterMs } : {}),
      };

    case 'notice':
      // Display-only harness notice (issue #970). Surfaces on REPL and Telegram
      // but MUST NOT enter conversationHistory — it is operator-facing, not model
      // context. The `if (event.sessionId)` identity update is intentionally
      // omitted: notices do not carry meaningful session routing beyond
      // forwarding; keeping them out of the identity path is correct and safe.
      //
      // Exhaustiveness contract: this case MUST stay explicit (never fall to
      // `default: return null`). A missing case is the same silent-drop bug this
      // channel exists to fix — the tsc compiler catches it when the switch is
      // exhaustive, so do not remove the `default` arm either.
      //
      // Contract: forward `fallback` (kind: 'model-fallback') and `compaction`
      // (kind: 'compaction') when present. Omit the key entirely when absent —
      // exactOptionalPropertyTypes style.
      return {
        type: 'notice',
        text: event.text,
        kind: event.kind,
        ...(event.fallback !== undefined ? { fallback: event.fallback } : {}),
        ...(event.compaction !== undefined ? { compaction: event.compaction } : {}),
      };

    case 'tool.activity':
      // Live tool-activity marker (Phase 2, issue #516). Surfaces on TTY REPL
      // as a `[×N]` badge on the rows genuinely in flight. No model context
      // impact — display-only. Maps 1:1 from ProviderEvent to OutputEvent.
      return {
        type: 'tool-activity',
        activeCount: event.activeCount,
        activeToolUseIds: event.activeToolUseIds,
      };

    default:
      return null;
  }
}
