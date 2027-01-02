/**
 * The announced-compaction runner yields each notice inside an abort scope.
 * A reader that closes the stream while it holds a notice must not leave that
 * scope open, or the next manual compaction is refused as "turn in flight".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as debugModule from '../../../utils/debug.js';
import type { ProviderCompactResult, ProviderEvent } from '../../provider.js';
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

describe('why an automatic compaction did not summarize', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  async function run(compact: () => Promise<ProviderCompactResult>) {
    const log = vi.spyOn(debugModule, 'debugLog').mockImplementation(() => {});
    const events: ProviderEvent[] = [];
    const gen = runAnnouncedCompaction({
      abort: new AbortCoordinator(), sessionId: 's', trigger: 'token_threshold', compact, onResult: () => {},
    });
    let thrown: unknown;
    try {
      for await (const event of gen) events.push(event);
    } catch (err) {
      thrown = err;
    }
    const last = events.at(-1);
    const ended = last?.type === 'notice' && last.compaction?.phase === 'ended' ? last.compaction : undefined;
    return { ended, thrown, logged: log.mock.calls.map(([line]) => String(line)) };
  }
  const skipped = (reason?: string): ProviderCompactResult => ({
    compacted: false, messagesBefore: 4, messagesAfter: 4, ...(reason !== undefined ? { reason } : {}),
  });

  it('logs the reason once', async () => {
    const { ended, logged } = await run(async () => skipped('summarization-failed: 503'));
    expect(ended).toMatchObject({ outcome: 'failed', reason: 'summarization-failed: 503' });
    expect(logged).toEqual(['[auto-compact] skipped: summarization-failed: 503']);
  });

  it.each([
    ['a summary', summarized], ['a user interrupt', skipped('aborted')], ['no reason', skipped()],
  ])('logs nothing for %s', async (_name, result) => {
    expect((await run(async () => result)).logged).toEqual([]);
  });

  it('caps a long reason in the notice and the log', async () => {
    const { ended, logged } = await run(async () => skipped(`summarization-failed: ${'x'.repeat(50_000)}`));
    expect(ended?.reason).toHaveLength(200);
    expect(ended?.reason).toMatch(/^summarization-failed: x+…$/);
    expect(logged).toEqual([`[auto-compact] skipped: ${ended?.reason}`]);
  });

  it('logs and caps a thrown error, and rethrows the original', async () => {
    const boom = new Error('y'.repeat(50_000));
    const { ended, thrown, logged } = await run(async () => { throw boom; });
    expect(thrown).toBe(boom);
    expect(ended).toMatchObject({ outcome: 'failed' });
    expect(ended?.reason).toHaveLength(200);
    expect(logged).toEqual([`[auto-compact] skipped: ${ended?.reason}`]);
  });
});
