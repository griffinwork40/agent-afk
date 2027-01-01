/**
 * Provider-facing compact helpers shared by both anthropic-direct and
 * openai-compatible compact handlers. Split from `compaction.ts` to stay
 * within the 350-code-line ceiling.
 */
import { env } from '../../../config/env.js';

import { compactionOutcomeOf } from '../../compaction-notice.js';
import type { ProviderCompactResult } from '../../provider.js';

import type { CompactionSuccess, MicrocompactOptions, MicrocompactResult } from './compaction.js';
import { resolveMicrocompactOptions } from './compaction.js';

/**
 * Read microcompaction options from env via `config/env.ts`. Convenience
 * wrapper around {@link resolveMicrocompactOptions} following the same pattern
 * as `readKeepLastN` and `readShrinkFraction`. Each provider handler
 * calls this instead of reading the env vars and calling
 * `resolveMicrocompactOptions` directly.
 */
export function readMicrocompactOptionsFromEnv(): Required<MicrocompactOptions> {
  return resolveMicrocompactOptions(
    env.AFK_MICROCOMPACT_TOOL_RESULT_BYTES,
    env.AFK_MICROCOMPACT_KEEP_LAST,
    env.AFK_MICROCOMPACT_DELEGATION_BYTES,
  );
}

/**
 * Minimal shape of the `emitCompaction` call site that
 * {@link buildOnCompactionSuccess} needs to invoke. Using a structural type here
 * keeps `shared/compaction.ts` free of a direct `trace/emit` import while still
 * being fully type-safe at every call site.
 */
export interface EmitCompactionFn {
  (
    traceWriter: unknown,
    payload: {
      trigger: string;
      preCompactionMessages: unknown[];
      summary: string;
      keptTailCount: number;
      keepLastNConfig: number;
      messagesBefore: number;
      messagesAfter: number;
      tokensSavedEstimate: number;
      summarizerInputCharsDropped: number;
    },
  ): void | Promise<void>;
}

/**
 * Build the `onSuccess` callback for `runCompactionCore` that emits a
 * witness-layer `compaction` event. Fire-and-forget: `emitCompaction` swallows
 * writer errors internally, so callers wrap the return in `void`.
 *
 * Both provider compact handlers share the identical mapping from
 * {@link CompactionSuccess} fields to `emitCompaction` parameters; this factory
 * centralises it so a field rename or addition only needs one edit.
 *
 * @param emitFn    - `emitCompaction` from `trace/emit.ts`, injected to avoid a
 *                    circular dependency from `shared/compaction` to `trace/emit`.
 * @param traceWriter - The session's trace sink (may be `undefined`, passed through).
 * @param trigger   - What initiated the compaction (`'manual'` or `'token_threshold'`).
 */
export function buildOnCompactionSuccess<M>(
  emitFn: EmitCompactionFn,
  traceWriter: unknown,
  trigger: string,
): (info: CompactionSuccess<M>) => void {
  return (info) => {
    void emitFn(traceWriter, {
      trigger,
      preCompactionMessages: info.olderSlice,
      summary: info.summary,
      keptTailCount: info.keptTailCount,
      keepLastNConfig: info.keepLastN,
      messagesBefore: info.messagesBefore,
      messagesAfter: info.messagesAfter,
      tokensSavedEstimate: info.tokensSavedEstimate,
      summarizerInputCharsDropped: info.summarizerInputCharsDropped,
    });
  };
}

/**
 * Apply deterministic tool-result microcompaction after a compaction attempt and
 * build the final {@link ProviderCompactResult}. Shared by both provider compact
 * handlers; the logic is identical: resolve opts, call
 * `microcompactToolResultsFn`, attach counts to a success result or build a
 * `microcompacted` fallback result. The fallback replaces `reason`, so a real
 * summary failure is carried over as `summaryFailure`.
 *
 * @param messages  - The provider's mutable running history (mutated in place).
 * @param result    - The result returned by `runCompactionCore`.
 * @param messagesBefore - Snapshot taken before the compaction call started.
 * @param microcompactFn - Provider-bound microcompact function (already has ops
 *   baked in: just `(messages, opts) => MicrocompactResult`).
 * @param opts      - Pre-resolved microcompaction options.
 */
export function applyMicrocompactionFallback<M>(
  messages: ReadonlyArray<M>,
  result: ProviderCompactResult,
  messagesBefore: number,
  microcompactFn: (msgs: ReadonlyArray<M>, opts: MicrocompactOptions) => MicrocompactResult,
  opts: Required<MicrocompactOptions>,
): ProviderCompactResult {
  const { blocksCleared, bytesReclaimed, firstClearedIndex } = microcompactFn(messages, opts);
  if (blocksCleared === 0) return result;
  const microcompaction = {
    blocksCleared,
    bytesReclaimed,
    ...(firstClearedIndex !== undefined ? { firstClearedIndex } : {}),
  };
  if (result.compacted) return { ...result, microcompaction };
  return {
    compacted: false,
    reason: 'microcompacted',
    messagesBefore,
    messagesAfter: messages.length,
    ...(compactionOutcomeOf(result) === 'failed' ? { summaryFailure: result.reason ?? 'unknown' } : {}),
    microcompaction,
  };
}
