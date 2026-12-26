import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AUTO_RESUME_PREFIX } from './loop-iteration.injections.js';

const mockSetPresenceActivityPromptHead = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockSetPresenceActivityTurnEnd    = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockSetPresenceTurnState          = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('../../../agent/awareness/presence.activity.js', () => ({
  setPresenceActivityPromptHead: mockSetPresenceActivityPromptHead,
  setPresenceActivityTurnEnd:    mockSetPresenceActivityTurnEnd,
}));
vi.mock('../../../agent/awareness/presence.peer.js', () => ({
  setPresenceTurnState: mockSetPresenceTurnState,
}));

import { startPresenceTurn } from './turn-presence.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type InitMetadata = { sessionId: string };

function makeEagerSession(id: string) {
  return { sessionId: id, waitForInitialization: vi.fn().mockResolvedValue({ sessionId: id } as InitMetadata) };
}

function makeDeferredSession() {
  let resolve!: (m: InitMetadata) => void;
  let reject!:  (e: unknown) => void;
  const promise = new Promise<InitMetadata>((res, rej) => { resolve = res; reject = rej; });
  const s = { sessionId: '' as string, waitForInitialization: vi.fn().mockReturnValue(promise) };
  return Object.assign(s, {
    _resolve: (id: string) => { s.sessionId = id; resolve({ sessionId: id }); },
    _reject:  (e: unknown) => reject(e),
  });
}

function flush() { return Promise.resolve().then(() => Promise.resolve()); }

beforeEach(() => {
  mockSetPresenceActivityPromptHead.mockClear();
  mockSetPresenceActivityTurnEnd.mockClear();
  mockSetPresenceTurnState.mockClear();
});

// ---------------------------------------------------------------------------
// Eager path
// ---------------------------------------------------------------------------

describe('eager path (sessionId known at construction)', () => {
  it('writes promptHead + busy after init; end() writes turnEnd + idle', async () => {
    const s = makeEagerSession('eager');
    const stats = { totalTurns: 0 };
    const end = startPresenceTurn(s, 'do work', stats);
    await flush();

    expect(mockSetPresenceActivityPromptHead).toHaveBeenCalledWith('eager', 'do work');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('eager', 'busy');

    stats.totalTurns = 3;
    end();

    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('eager', 3, 'do work');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('eager', 'idle');
  });
});

// ---------------------------------------------------------------------------
// Deferred path
// ---------------------------------------------------------------------------

describe('deferred path (sessionId unknown at construction)', () => {
  it('no writes before init; writes busy + promptHead + idle after resolve + end()', async () => {
    const s = makeDeferredSession();
    const stats = { totalTurns: 0 };
    const end = startPresenceTurn(s, 'plan', stats);

    expect(mockSetPresenceActivityPromptHead).not.toHaveBeenCalled();
    expect(mockSetPresenceTurnState).not.toHaveBeenCalled();

    s._resolve('def-id');
    await flush();

    expect(mockSetPresenceActivityPromptHead).toHaveBeenCalledWith('def-id', 'plan');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('def-id', 'busy');

    stats.totalTurns = 7;
    end();

    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('def-id', 7, 'plan');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('def-id', 'idle');
  });
});

// ---------------------------------------------------------------------------
// Late id: end() before init resolves — routes writeStart straight to writeEnd
// ---------------------------------------------------------------------------

describe('end() before init resolves', () => {
  it('skips busy; promptHead + turnEnd + idle fire once init resolves', async () => {
    const s = makeDeferredSession();
    const stats = { totalTurns: 0 };
    const end = startPresenceTurn(s, 'early', stats);

    stats.totalTurns = 1;
    end(); // before init

    s._resolve('late-id');
    await flush();

    expect(mockSetPresenceTurnState).not.toHaveBeenCalledWith('late-id', 'busy');
    expect(mockSetPresenceActivityPromptHead).toHaveBeenCalledWith('late-id', 'early');
    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('late-id', 1, 'early');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('late-id', 'idle');
  });
});

// ---------------------------------------------------------------------------
// Rejection — no writes, no throw
// ---------------------------------------------------------------------------

describe('waitForInitialization rejection', () => {
  it('swallows rejection and writes nothing; end() does not throw', async () => {
    const s = makeDeferredSession();
    const end = startPresenceTurn(s, 'fail', { totalTurns: 0 });

    s._reject(new Error('init failed'));
    await flush();

    expect(mockSetPresenceActivityPromptHead).not.toHaveBeenCalled();
    expect(mockSetPresenceTurnState).not.toHaveBeenCalled();
    expect(mockSetPresenceActivityTurnEnd).not.toHaveBeenCalled();
    expect(() => end()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// /clear — eager: snapshot at construction; deferred: snapshot from metadata
// ---------------------------------------------------------------------------

describe('/clear handling', () => {
  it('eager: uses id captured at construction, ignores later mutation', async () => {
    const s = makeEagerSession('orig');
    const stats = { totalTurns: 0 };
    const end = startPresenceTurn(s, 'task', stats);

    (s as { sessionId: string }).sessionId = 'cleared';
    await flush();
    stats.totalTurns = 2;
    end();

    for (const mock of [mockSetPresenceActivityPromptHead, mockSetPresenceTurnState, mockSetPresenceActivityTurnEnd]) {
      for (const call of mock.mock.calls) expect(call[0]).not.toBe('cleared');
    }
    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('orig', 2, 'task');
  });

  it('deferred: uses id from metadata snapshot, not live sessionId after /clear', async () => {
    const s = makeDeferredSession();
    startPresenceTurn(s, 'work', { totalTurns: 0 });

    s._resolve('init-id');
    (s as { sessionId: string }).sessionId = 'post-clear';
    await flush();

    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('init-id', 'busy');
    expect(mockSetPresenceTurnState).not.toHaveBeenCalledWith('post-clear', 'busy');
  });
});

// ---------------------------------------------------------------------------
// Auto-resume prefix
// ---------------------------------------------------------------------------

describe('auto-resume prefix', () => {
  it('strips prompt: busy fires but promptHead is withheld; turnEnd gets undefined', async () => {
    const directive = `${AUTO_RESUME_PREFIX} background task finished`;
    const s = makeEagerSession('ar');
    const stats = { totalTurns: 5 };
    const end = startPresenceTurn(s, directive, stats);
    await flush();

    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('ar', 'busy');
    expect(mockSetPresenceActivityPromptHead).not.toHaveBeenCalled();

    stats.totalTurns = 6;
    end();

    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('ar', 6, undefined);
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('ar', 'idle');
  });
});

// ---------------------------------------------------------------------------
// End idempotence
// ---------------------------------------------------------------------------

describe('end() idempotence', () => {
  it('second call is a no-op', async () => {
    const s = makeEagerSession('idem');
    const stats = { totalTurns: 2 };
    const end = startPresenceTurn(s, 'work', stats);
    stats.totalTurns = 3;
    end();
    end();
    await flush();
    end();
    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Issue #6090 — presence label paths
// ---------------------------------------------------------------------------

describe('issue #6090: plan exit started by the model (presenceLabel undefined)', () => {
  it('suppresses promptHead; busy and idle still fire', async () => {
    // Model-initiated exit_plan_mode: seedBuffer carries presenceLabel: undefined,
    // so rawUserText passed to startPresenceTurn is undefined. The generated
    // save-and-implement message must NOT appear as promptHead.
    const s = makeEagerSession('model-plan-exit');
    const stats = { totalTurns: 0 };
    const end = startPresenceTurn(s, undefined, stats);
    await flush();

    expect(mockSetPresenceActivityPromptHead).not.toHaveBeenCalled();
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('model-plan-exit', 'busy');

    stats.totalTurns = 1;
    end();

    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('model-plan-exit', 1, undefined);
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('model-plan-exit', 'idle');
  });
});

describe('issue #6090: plan exit started by the user (/plan off)', () => {
  it('publishes "/plan off" as promptHead, not the generated implement message', async () => {
    // User-initiated: slash command returns { kind: 'submit', message: <generated> }.
    // seedBuffer.presenceLabel = '/plan off'; rawUserText = '/plan off'.
    const s = makeEagerSession('user-plan-exit');
    const stats = { totalTurns: 0 };
    const end = startPresenceTurn(s, '/plan off', stats);
    await flush();

    expect(mockSetPresenceActivityPromptHead).toHaveBeenCalledWith('user-plan-exit', '/plan off');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('user-plan-exit', 'busy');

    stats.totalTurns = 2;
    end();

    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('user-plan-exit', 2, '/plan off');
  });
});

describe('issue #6090: /retry after a turn containing an injected peer message', () => {
  it('publishes "/retry" as promptHead, not the composited last-user-message body', async () => {
    // /retry resubmits the last history entry which may include injected peer
    // content prepended by applyDeferPeers. seedBuffer.presenceLabel = '/retry',
    // so rawUserText = '/retry' rather than the full composited string.
    const compositedMessage =
      '[peer:other-session] Please switch to dark mode.\n\nImplement the feature.';
    const s = makeEagerSession('retry-session');
    const stats = { totalTurns: 3 };
    // Simulate: startPresenceTurn receives '/retry' (the presenceLabel), not
    // the composited body that would have leaked before the fix.
    const end = startPresenceTurn(s, '/retry', stats);
    await flush();

    expect(mockSetPresenceActivityPromptHead).toHaveBeenCalledWith('retry-session', '/retry');
    expect(mockSetPresenceActivityPromptHead).not.toHaveBeenCalledWith(
      'retry-session', compositedMessage,
    );

    stats.totalTurns = 4;
    end();

    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('retry-session', 4, '/retry');
  });
});

describe('issue #6090: ordinary typed turn (unchanged behaviour)', () => {
  it('publishes the typed text as promptHead', async () => {
    // A regular typed turn has presenceRawText = text; behaviour must be
    // unchanged — this guards against regressions.
    const s = makeEagerSession('ordinary');
    const stats = { totalTurns: 1 };
    const end = startPresenceTurn(s, 'do the thing', stats);
    await flush();

    expect(mockSetPresenceActivityPromptHead).toHaveBeenCalledWith('ordinary', 'do the thing');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('ordinary', 'busy');

    stats.totalTurns = 2;
    end();

    expect(mockSetPresenceActivityTurnEnd).toHaveBeenCalledWith('ordinary', 2, 'do the thing');
    expect(mockSetPresenceTurnState).toHaveBeenCalledWith('ordinary', 'idle');
  });
});
