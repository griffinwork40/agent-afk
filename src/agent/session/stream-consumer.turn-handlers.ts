/**
 * Named helpers for the two largest `transformProviderEvent` switch arms:
 * `session.init` and `turn.completed`. Extracted to keep `stream-consumer.ts`
 * within the 350-code-line file ceiling while preserving all inline
 * `Invariant:` / `Contract:` comments next to the logic they govern.
 *
 * @module agent/session/stream-consumer.turn-handlers
 */

import type { ProviderEvent } from '../provider.js';
import type { OutputEvent, PermissionMode, SessionMetadata } from '../types.js';
import { checkBudget } from './budget-gate.js';
import { usageToMetadata, type TransformDeps } from './stream-consumer.js';

/**
 * Apply a `session.init` event: merge provider-supplied info into session
 * metadata, update the session identity, and resolve the initialization
 * promise. Returns null — the event produces no output chunk.
 *
 * @param info   Destructured from `event.info` by the caller.
 * @param deps   The same `TransformDeps` passed to `transformProviderEvent`.
 */
export function handleSessionInit(
  info: Extract<ProviderEvent, { type: 'session.init' }>['info'],
  deps: TransformDeps,
): null {
  deps.setSessionMetadata((prev) => ({
    ...prev,
    sessionId: info.sessionId,
    model: info.model ?? prev.model,
    ...(info.permissionMode !== undefined
      ? { permissionMode: info.permissionMode as PermissionMode }
      : {}),
    ...(info.cwd !== undefined ? { cwd: info.cwd } : {}),
    tools: info.tools ? [...info.tools] : prev.tools,
    slashCommands: info.slashCommands ? [...info.slashCommands] : prev.slashCommands,
    skills: info.skills ? [...info.skills] : prev.skills,
    plugins: info.plugins ? info.plugins.map((p) => ({ ...p })) : prev.plugins,
    mcpServers: info.mcpServers ? info.mcpServers.map((s) => ({ ...s })) : prev.mcpServers,
    ...(info.apiKeySource !== undefined
      ? { apiKeySource: info.apiKeySource as SessionMetadata['apiKeySource'] }
      : {}),
    ...(info.version !== undefined ? { claudeCodeVersion: info.version } : {}),
    ...(info.outputStyle !== undefined ? { outputStyle: info.outputStyle } : {}),
  }));
  deps.updateSessionIdentity(info.sessionId);
  deps.resolveInitialization();
  return null;
}

/**
 * Apply a `turn.completed` event: drain the successful-tool accumulator onto
 * metadata, stamp the last assistant message, enforce the monetary budget
 * ceiling (C6), and return either a budget-error event or a `done` event.
 *
 * Budget enforcement (C6): compare the session's live lifetime spend (own turns
 * plus subagents) with the ceiling, warning at 80% and aborting at 100%. See
 * `checkBudget`.
 *
 * `metadata.totalCostUsd` is populated by `toProviderUsage()` from the model
 * pricing table when the model id is known. When cost is unavailable (unknown
 * model / openai-compatible adapter) it will be `undefined` and we skip the
 * gate.
 *
 * @param event  The `turn.completed` provider event.
 * @param deps   The same `TransformDeps` passed to `transformProviderEvent`.
 */
export function handleTurnCompleted(
  event: Extract<ProviderEvent, { type: 'turn.completed' }>,
  deps: TransformDeps,
): OutputEvent {
  const metadata = usageToMetadata(event.usage, event.sessionId ?? deps.getSessionMetadata().sessionId, event.userMessageId);
  // Drain the per-turn successful-tool accumulator onto the metadata so the
  // returned Message carries the raw observation (empty list ⇒ omit the
  // field, keeping the shape identical to today for tool-less turns).
  if (deps._successfulToolNames !== undefined && deps._successfulToolNames.length > 0) {
    metadata.successfulToolNames = [...deps._successfulToolNames];
  }
  deps.setLastResponseMetadata(metadata);

  for (let i = deps.conversationHistory.length - 1; i >= 0; i--) {
    const msg = deps.conversationHistory[i];
    if (msg?.role === 'assistant') {
      msg.metadata = metadata;
      break;
    }
  }

  if (
    deps.maxBudgetUsd !== undefined &&
    deps.abortBudget !== undefined &&
    typeof metadata.totalCostUsd === 'number'
  ) {
    // `setLastResponseMetadata` above has already recorded this turn in the
    // session's accounting, so the live total includes it: do not add it again.
    deps._runningCostUsd =
      deps.getLifetimeCostUsd?.() ?? (deps._runningCostUsd ?? 0) + metadata.totalCostUsd;
    deps.budgetNotices ??= { warned: false, stopped: false };
    const breach = checkBudget(
      {
        maxBudgetUsd: deps.maxBudgetUsd,
        notices: deps.budgetNotices,
        warnBudget: deps.warnBudget,
        notifyBudgetAbort: deps.notifyBudgetAbort,
        abort: deps.abortBudget,
        traceWriter: deps.traceWriter,
      },
      deps._runningCostUsd,
      metadata.totalCostUsd,
    );
    if (breach !== undefined) return { type: 'error', error: breach };
  }

  return { type: 'done', metadata };
}
