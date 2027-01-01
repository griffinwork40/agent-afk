/**
 * Public send-message surface, extracted from {@link AgentSession}.
 *
 * Owns the four public entry points into a provider turn:
 *   - `sendMessage()` — collect a single assistant `Message` with timeout
 *   - `sendMessageStructured()` — retry loop with schema validation
 *   - `sendMessageStream()` — yield raw `OutputEvent`s
 *   - `interrupt()` / `setBeforeNextRound()` — in-turn control
 *
 * All functions receive their dependencies explicitly; no back-reference
 * to {@link AgentSession} is retained here.
 *
 * @module agent/session/session-send
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { z, type ZodType } from 'zod';
import { DEFAULT_SESSION_TIMEOUT_MS, withTimeout } from '../timeout.js';
import { extractStructuredOutput } from '../output-extractor.js';
import type {
  Message,
  OutputEvent,
  SendMessageOptions,
  SessionState,
  StructuredMessageOptions,
} from '../types.js';
import type { ProviderQuery } from '../provider.js';
import type { AgentConfig } from '../types.js';
import type { TurnStreamRunner } from './turn-stream-runner.js';
import type { QueryInputStream } from './input-iterable.js';
import type { PlanExitBridge } from './plan-exit-bridge.js';
import { warnReducedSurfaceOnTurn } from './sdk-surface-warning.js';
import { observeSkillReferences, scanSkillReferences } from './skill-reference.js';
import { resolveInstalledSkillNames } from './skill-reference-names.js';
import { deriveOrigin } from './session-identity.js';
import { createSandboxNoticeState, withSandboxNotices, type SandboxNoticeState } from '../_lib/sandbox-notice.js';

/** Context bag for the send-message functions. */
export interface SendDeps {
  getConfig: () => AgentConfig;
  getAbortController: () => AbortController;
  getState: () => SessionState;
  setState: (s: SessionState) => void;
  getSessionId: () => string | undefined;
  runner: TurnStreamRunner;
  getInputStream: () => QueryInputStream;
  getProviderQuery: () => ProviderQuery;
  planExit: PlanExitBridge;
  /** Ledger + broadcast, without starting a turn. */
  pushSidebandEvent: (event: OutputEvent) => void;
}

/**
 * Collect a single assistant `Message` from a provider turn, applying the
 * session timeout and yielding to the abort controller.
 */
export async function sendMessage(
  content: string,
  options: SendMessageOptions = {},
  deps: SendDeps,
): Promise<Message> {
  deps.runner.assertCanSend();
  const sendId = deps.runner.nextSendId();
  const config = deps.getConfig();
  const timeoutMs = config.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;

  const collectResponse = async (): Promise<Message> => {
    let result: Message | null = null;
    let streamedContent = '';

    deps.setState(options.stream ? 'streaming' : 'processing');

    for await (const event of sendMessageStreamInternal(content, deps, false)) {
      if (event.type === 'chunk' && event.chunk.type === 'content') {
        streamedContent += event.chunk.content;
      }
      if (event.type === 'message' && event.message.role === 'assistant') {
        result = event.message;
      }
      if (event.type === 'error') {
        throw event.error;
      }
      if (event.type === 'done') {
        if (result) {
          return { ...result, metadata: event.metadata };
        }
        if (streamedContent) {
          return {
            role: 'assistant',
            content: streamedContent,
            metadata: event.metadata,
            timestamp: new Date(),
          };
        }
      }
    }

    if (result) return result;
    if (streamedContent) {
      return { role: 'assistant', content: streamedContent, timestamp: new Date() };
    }
    throw new Error('No assistant response received');
  };

  try {
    return await withTimeout(collectResponse(), timeoutMs, {
      controller: deps.getAbortController(),
      label: deps.getSessionId() ?? 'session',
    });
  } finally {
    // Only the most recent send releases the busy state (see `hasNewerSend`).
    if (deps.getState() === 'processing' && !deps.runner.hasNewerSend(sendId)) deps.setState('idle');
  }
}

/**
 * Send a message and parse the response against a Zod schema, retrying
 * up to `maxRetries` times on validation failure.
 */
export async function sendMessageStructured<T>(
  content: string,
  schema: ZodType<T>,
  options: StructuredMessageOptions = {},
  deps: SendDeps,
): Promise<T> {
  // Composes sendMessage() turns — no streaming-internals changes.
  const { maxRetries = 2, injectSchemaPrompt = true, ...sendOpts } = options;
  const schemaBlock = injectSchemaPrompt
    ? '\n\nRespond with ONLY a JSON object (optionally in a ```json fence) that conforms to this JSON Schema:\n```json\n' +
      JSON.stringify(z.toJSONSchema(schema, { target: 'openapi-3.0' })) +
      '\n```'
    : '';
  let lastError = '';
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const prompt =
      attempt === 0
        ? content + schemaBlock
        : `Your previous response did not match the required JSON schema.\n` +
          `Validation error: ${lastError}\n` +
          'Respond again with ONLY a JSON object (optionally in a ```json fence) that satisfies the schema.' +
          schemaBlock;
    const message = await sendMessage(prompt, sendOpts, deps);
    const candidate = extractStructuredOutput(message.content);
    const parsed = schema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    lastError = parsed.error.message;
  }
  throw new Error(
    `structured output did not match schema after ${maxRetries + 1} attempt(s): ${lastError}`,
  );
}

/**
 * Yield raw `OutputEvent`s from a provider turn. The state machine
 * is set to `streaming` before the loop and restored on exit.
 */
export async function* sendMessageStream(
  content: string | ContentBlockParam[],
  deps: SendDeps,
): AsyncIterableIterator<OutputEvent> {
  deps.runner.assertCanSend();
  const sendId = deps.runner.nextSendId();
  deps.setState('streaming');
  try {
    yield* withSkillReferenceTelemetry(content, sendMessageStreamInternal(content, deps), deps);
  } finally {
    // Only the most recent send releases the busy state (see `hasNewerSend`).
    if (deps.getState() === 'streaming' && !deps.runner.hasNewerSend(sendId)) deps.setState('idle');
  }
}

/**
 * Wrap a top-level turn with logging-only mid-message skill-reference
 * telemetry ({@link observeSkillReferences}). Returns `stream` itself when
 * the session is a forked child (its prompt is the parent's text, not the
 * user's) or the content names no `/skill` candidate, so the common path
 * adds no wrapper at all.
 */
function withSkillReferenceTelemetry(
  content: string | ContentBlockParam[],
  stream: AsyncIterableIterator<OutputEvent>,
  deps: SendDeps,
): AsyncIterableIterator<OutputEvent> {
  const config = deps.getConfig();
  if ((config.depth ?? 0) > 0 || config.parentSessionId !== undefined) return stream;
  const scan = scanSkillReferences(content);
  if (scan.names.length === 0) return stream;
  const sessionId = deps.getSessionId();
  return observeSkillReferences(scan, stream, {
    ...(config.surface !== undefined ? { origin: deriveOrigin(config.surface) } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    resolveKnownNames: (names) => resolveInstalledSkillNames(names, config.cwd),
  });
}

/** One state per conversation: the runner is rebuilt on reset, so `/clear` warns again. */
const noticeStates = new WeakMap<TurnStreamRunner, SandboxNoticeState>();

function noticeStateFor(runner: TurnStreamRunner): SandboxNoticeState {
  let state = noticeStates.get(runner);
  if (state === undefined) {
    state = createSandboxNoticeState();
    noticeStates.set(runner, state);
  }
  return state;
}

/**
 * Core streaming entry point: clears the plan-exit ring gesture, then
 * delegates to `TurnStreamRunner.runStream`.
 *
 * Internal — callers should use `sendMessageStream` or `sendMessage`.
 * `streamIsRead` is false when the caller discards events other than the reply.
 */
export function sendMessageStreamInternal(
  content: string | ContentBlockParam[],
  deps: SendDeps,
  streamIsRead = true,
): AsyncIterableIterator<OutputEvent> {
  // #3442: reduced-surface stderr warning, once per process, at the first real turn.
  warnReducedSurfaceOnTurn(deps.getConfig());
  // A new user turn starts a fresh visible-plan-text window and refusal budget
  // for the `exit_plan_mode` gate (see plan-text-tracker.ts). Reset when the
  // turn actually starts, not now: an earlier ESC'd turn may still be settling,
  // and its tail text must not count toward this turn's plan.
  const stream = deps.runner.runStream(content, deps.getInputStream(), () => {
    deps.planExit.planText.beginTurn();
  });
  // Forks stay in their root session's scope, so their warnings reach the human.
  const config = deps.getConfig();
  if (config.isSubagentFork === true || config.parentSessionId !== undefined || (config.depth ?? 0) > 0) return stream;
  return withSandboxNotices(stream, { state: noticeStateFor(deps.runner), record: deps.pushSidebandEvent, streamIsRead });
}

/**
 * Interrupt the turn the session is working on. No-op when idle or closed.
 *
 * Contract: the provider is told to stop at most once per turn, and only while
 * that turn is in flight. Session state cannot tell: it reads `streaming` both
 * while a send is still waiting for the previous turn to stop and after the
 * provider has already produced the turn's last event. An interrupt forwarded
 * then has no turn to act on; the provider parks it and aborts the NEXT turn
 * before it starts, which ends the provider stream for good. So the runner,
 * which knows, decides: a send that has not started is cancelled without
 * touching the provider, and a turn that already ended is left alone.
 */
export async function interrupt(
  deps: Pick<SendDeps, 'getState' | 'setState' | 'getProviderQuery' | 'runner'>,
): Promise<void> {
  const state = deps.getState();
  if (state !== 'streaming' && state !== 'processing') return;
  const target = deps.runner.claimInterrupt();
  if (target === 'none') return;
  deps.setState('idle');
  if (target === 'provider') await deps.getProviderQuery().interrupt();
}

/**
 * Install a callback that fires before the next provider round begins.
 * Forwarded directly to the provider query; no-op when the provider does
 * not support it.
 */
export function setBeforeNextRound(
  cb: (() => string | undefined) | undefined,
  deps: Pick<SendDeps, 'getProviderQuery'>,
): void {
  deps.getProviderQuery().setBeforeNextRound?.(cb);
}
