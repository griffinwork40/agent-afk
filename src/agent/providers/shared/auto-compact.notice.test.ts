/**
 * The announced-compaction runner yields each notice inside an abort scope.
 * A reader that closes the stream while it holds a notice must not leave that
 * scope open, or the next manual compaction is refused as "turn in flight".
 */
import { describe, expect, it, vi } from 'vitest';
import type { ProviderCompactResult } from '../../provider.js';
import { AbortCoordinator } from './abort-coordinator.js';
import { runAnnouncedCompaction } from './auto-compact.notice.js';

const summarized: ProviderCompactResult = {
  compacted: true, messagesBefore: 8, messagesAfter: 3, tokensSavedEstimate: 1_000,
};

function pass() {
  const abort = new AbortCoordinator();
  const compact = vi.fn(async () => summarized);
  const onResult = vi.fn();
  const gen = runAnnouncedCompaction({ abort, sessionId: 's', trigger: 'token_threshold', compact, onResult });
  return { abort, compact, onResult, gen };
}

describe('a reader that closes the stream while holding a compaction notice', () => {
  it('at started: frees the abort slot and never runs the compaction', async () => {
    const p = pass();
    const first = await p.gen.next();
    expect(first.value).toMatchObject({ type: 'notice', kind: 'compaction', compaction: { phase: 'started' } });
    expect(p.abort.isIdle()).toBe(false);

    await p.gen.return(undefined as never);

    expect(p.abort.isIdle()).toBe(true);
    expect(p.compact).not.toHaveBeenCalled();
    expect(p.onResult).not.toHaveBeenCalled();
  });

  it('at ended: frees the abort slot, with the bookkeeping already done exactly once', async () => {
    const p = pass();
    await p.gen.next();
    const second = await p.gen.next();
    expect(second.value).toMatchObject({ compaction: { phase: 'ended', outcome: 'summarized' } });
    expect(p.onResult).toHaveBeenCalledTimes(1);

    await p.gen.return(undefined as never);

    expect(p.abort.isIdle()).toBe(true);
    expect(p.onResult).toHaveBeenCalledTimes(1);
  });
});
