import type { BackgroundAgentRegistry } from '../../background-registry.js';
import type { ToolCall, ToolResult } from '../types.js';

/**
 * Execute model-side steering of a running background subagent.
 *
 * Invariant: steering is gated on **origin**, not on how the job
 * reached the background. Three provenance values encode this:
 *   - `'model'`             — model-dispatched via `mode: "background"`
 *   - `'user-backgrounded'` — model-dispatched foreground, Ctrl+B'd by user
 *   - `'user'`              — truly user-initiated (refused)
 *
 * Both `'model'` and `'user-backgrounded'` are steerable because the
 * model originated the job. `cancel_background_job` is stricter:
 * it requires `provenance === 'model'` (see `background-cancel.ts`).
 *
 * Foreground subagents can also be steered by the **human** via the
 * interrupt picker (Ctrl+C → Steer). See `interrupt-picker.ts` and
 * `loop-iteration.ts` for that path.
 */
export async function sendMessageToAgent(
  registry: BackgroundAgentRegistry | undefined,
  call: ToolCall,
  callerSessionId?: string,
): Promise<ToolResult> {
  const input = call.input as Record<string, unknown>;
  const jobId = typeof input['jobId'] === 'string' ? input['jobId'].trim() : '';
  const message = typeof input['message'] === 'string' ? input['message'].trim() : '';

  if (!jobId || !message) {
    return {
      content: 'send_message_to_agent requires non-empty jobId and message strings.',
      isError: true,
    };
  }
  if (!registry) {
    return {
      content: 'Background mode is not available in this session — no BackgroundAgentRegistry is wired.',
      isError: true,
    };
  }

  const job = registry.get(jobId);
  if (!job) {
    const known = registry.list()
      .filter((item) => item.provenance !== 'user')
      .filter((item) => !callerSessionId || item.parentSessionId === callerSessionId)
      .map((item) => item.jobId);
    return {
      content: `Background job not found: "${jobId}". Currently-known job ids: ${known.length > 0 ? known.join(', ') : '(none)'}.`,
      isError: true,
    };
  }
  if (job.provenance === 'user') {
    return {
      content: `Refused: background job ${jobId} is user-initiated and cannot be steered by the model.`,
      isError: true,
    };
  }
  // Cross-session ownership check: in a multi-session process (concurrent
  // REPL + Telegram + daemon), prevent one session's model from steering
  // another session's background job by guessing the jobId.
  if (callerSessionId && job.parentSessionId !== callerSessionId) {
    return {
      content: `Refused: background job ${jobId} belongs to a different session.`,
      isError: true,
    };
  }
  if (job.status !== 'running') {
    return {
      content: `Background job ${jobId} is already ${job.status}; steering message was not delivered.`,
    };
  }

  const handle = registry.getHandle(jobId);
  if (!handle) {
    return {
      content: `Handle for job "${jobId}" is not available.`,
      isError: true,
    };
  }

  // Both anthropic-direct and openai-compatible providers implement
  // setBeforeNextRound. The ProviderRouter also forwards it across model
  // swaps. If the session somehow lacks the method, steer() falls back to
  // the background-subagent ring-buffer path, which is always present.
  //
  // steer() returns false when the message is silently dropped (controller
  // aborted or handle already terminal). Registry status may not have caught
  // up yet (the registry transitions to terminal asynchronously), so we
  // surface a truthful result rather than a false 'queued' confirmation.
  const accepted = handle.steer(message);
  if (!accepted) {
    return {
      content: `Background job ${jobId} is no longer accepting steering messages (handle is terminal or aborted).`,
    };
  }
  return { content: `Steering message queued for background job ${jobId}.` };
}
