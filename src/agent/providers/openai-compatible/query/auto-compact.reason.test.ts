/**
 * #5799 item 2: when compaction is skipped with a reason (e.g.
 * 'summarization-failed: …'), `autoCompactIfNeeded` must emit a debugLog so
 * the failure is traceable rather than silently swallowed.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

// vi.mock must be at the top level (hoisted by vitest before imports).
vi.mock('./compact-handler.js', () => ({
  runCompactHistory: vi.fn(),
}));

import * as debugModule from '../../../../utils/debug.js';
import * as compactHandler from './compact-handler.js';
import { AbortCoordinator } from '../../../providers/shared/abort-coordinator.js';
import type { CompactHandlerContext } from './compact-handler.js';
import type { TurnDriverContext } from './turn-driver.js';
import { autoCompactIfNeeded } from './auto-compact.js';

afterEach(() => { vi.restoreAllMocks(); });

/** Build a minimal context that will pass the guard checks and reach runCompactHistory. */
function makeCtx(): CompactHandlerContext & TurnDriverContext {
  const abort = new AbortCoordinator();
  return {
    closed: false,
    lastUsage: {
      inputTokens: 180_000,
      outputTokens: 1_000,
      contextWindowTokens: 181_000,
      stopReason: null,
      resultSubtype: 'success',
      isError: false,
    },
    abort,
    opts: {
      config: { autoCompact: true },
      auth: { source: 'config' },
    },
    currentModel: 'claude-haiku-5-5',
    initSessionId: 'test-session',
  } as unknown as CompactHandlerContext & TurnDriverContext;
}

/** `autoCompactIfNeeded` is a generator: drive it to its return value. */
async function runPass(ctx: ReturnType<typeof makeCtx>) {
  const pass = autoCompactIfNeeded(ctx);
  for (;;) {
    const next = await pass.next();
    if (next.done) return next.value;
  }
}

describe('autoCompactIfNeeded — reason logging (#5799 item 2)', () => {
  it('emits debugLog with the reason when compaction is skipped with a reason', async () => {
    vi.mocked(compactHandler.runCompactHistory).mockResolvedValueOnce({
      compacted: false,
      reason: 'summarization-failed: context too short',
      messagesBefore: 4,
      messagesAfter: 4,
    });
    const spy = vi.spyOn(debugModule, 'debugLog');
    const ctx = makeCtx();
    const outcome = await runPass(ctx);
    expect(outcome).toBe('skipped');
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('summarization-failed: context too short'),
    );
  });

  it('does not call debugLog with auto-compact prefix when reason is absent', async () => {
    vi.mocked(compactHandler.runCompactHistory).mockResolvedValueOnce({
      compacted: false,
      messagesBefore: 4,
      messagesAfter: 4,
    });
    const spy = vi.spyOn(debugModule, 'debugLog');
    const ctx = makeCtx();
    await runPass(ctx);
    const autoCompactCalls = spy.mock.calls.filter(([msg]) =>
      typeof msg === 'string' && msg.includes('[auto-compact] skipped:'));
    expect(autoCompactCalls).toHaveLength(0);
  });
});
