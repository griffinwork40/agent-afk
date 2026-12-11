/**
 * Child-only mid-turn context relief for the anthropic-direct loop.
 *
 * Mirrors the openai-compatible `relieveChildContextPressure` path, sharing
 * the `contextReliefDue` decision function so the relief threshold logic is
 * defined once and both providers stay in lockstep.
 *
 * @module agent/providers/anthropic-direct/loop/context-relief
 */

import { env } from '../../../../config/env.js';
import { contextLimitFor } from '../../../model-limits.js';
import {
  contextReliefDue,
  traceContextPressureRelief,
} from '../../shared/context-pressure.js';
import { resolveMicrocompactOptions } from '../../shared/compaction.js';
import { microcompactToolResults } from '../compact.js';
import type { RunTurnInput } from '../request-types.js';
import type { TurnAccumulator } from './turn-accumulator.js';

/**
 * Resolve microcompaction options from env the same way compact-handler.ts
 * does (see `readMicrocompactOptions` near the bottom of that file).
 */
function readMicrocompactOptions(): ReturnType<typeof resolveMicrocompactOptions> {
  return resolveMicrocompactOptions(
    env.AFK_MICROCOMPACT_TOOL_RESULT_BYTES,
    env.AFK_MICROCOMPACT_KEEP_LAST,
    env.AFK_MICROCOMPACT_DELEGATION_BYTES,
  );
}

/**
 * Child-only mid-turn context relief for the anthropic-direct provider.
 *
 * Child detection: `input.subagentId !== undefined`. Every forked child
 * receives this field at the single fork choke point
 * (src/agent/subagent/fork-child-config.ts, next to
 * `subagentToolOutputCapBytes`). Top-level sessions never set it, so this
 * guard is both necessary and sufficient to identify fork children on this
 * provider path.
 *
 * Returns true when at least one tool-result block was cleared in place;
 * false in all other cases (non-child, disabled, below mark, nothing
 * qualified). Never throws: journal and trace failures are silenced so a
 * transient error in observability infrastructure cannot break the turn.
 */
export function relieveChildContextPressure(
  input: RunTurnInput,
  turn: TurnAccumulator,
): boolean {
  // Non-child sessions are never relieved.
  if (input.subagentId === undefined) return false;

  // `lastRoundTokens`: the context-window footprint after the last completed
  // round. `addRoundUsage` stamps this as input + output + cache_read +
  // cache_creation of the latest request; it is 0 at turn start and updated
  // after each round, giving the same stale-by-one-round picture the
  // openai-compatible path uses via `lastUsage`.
  const lastRoundTokens = turn.usage.contextWindowTokens ?? 0;

  // `appendedBytes`: UTF-8 byte length of the user message carrying this
  // round's tool_result blocks — the message(s) appended by runToolRound
  // that the usage figure does not yet cover (the assistant message's tokens
  // are already counted as output tokens in the usage figure). After
  // runToolRound returns 'continue', the tail of input.messages is the
  // tool_result user turn just committed; we measure exactly that message.
  const tail = input.messages.at(-1);
  const appendedBytes =
    tail !== undefined ? Buffer.byteLength(JSON.stringify(tail), 'utf8') : 0;

  // Anthropic never uses the subscription (ChatGPT-OAuth) path.
  const limit = contextLimitFor(input.model, false);

  const due = contextReliefDue(lastRoundTokens, appendedBytes, limit);
  if (due === null) return false;

  const opts = readMicrocompactOptions();
  const { blocksCleared, bytesReclaimed, firstClearedIndex } =
    microcompactToolResults(input.messages, opts);

  if (blocksCleared <= 0) return false;

  // Journal the in-place edits: invalidate from the first cleared message
  // index then re-sync, exactly as query-maintenance.ts does for a
  // microcompaction-only result.
  try {
    input.journalSync?.invalidateFrom(firstClearedIndex ?? 0);
    input.journalSync?.sync(input.messages, { reason: 'compact' });
  } catch {
    // Journal failures must not break the turn.
  }

  try {
    traceContextPressureRelief(
      input.traceWriter,
      due.projected,
      limit,
      due.fraction,
      blocksCleared,
      bytesReclaimed,
    );
  } catch {
    // Trace failures must not break the turn.
  }

  return true;
}
