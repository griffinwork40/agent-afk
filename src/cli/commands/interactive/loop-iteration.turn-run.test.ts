/**
 * Integration test for runOneTurn — asserts that PauseController.instance().check()
 * is called with the session's abortSignal at the top of every turn.
 *
 * Issue #4723: PR #4713 wired ctx.session.current.abortSignal into
 * PauseController.instance().check() but no integration test asserted the
 * forwarding. This file closes that gap.
 *
 * Strategy: mock PauseController so instance() returns a stub whose check()
 * is a vi.fn(). After calling runOneTurn, assert check() was called with the
 * exact AbortSignal that lives on ctx.session.current.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Module mocks — declared before any imports so vi.mock hoisting applies
// ---------------------------------------------------------------------------

// Hoisted spy references shared with the mock factories.
const pauseCheckSpy = vi.hoisted(() => vi.fn<(signal: AbortSignal | undefined) => Promise<void>>().mockResolvedValue(undefined));
const pauseConsumeLastPauseDurationSpy = vi.hoisted(() => vi.fn<() => number | undefined>().mockReturnValue(undefined));

vi.mock('../../../agent/session/pause-controller.js', () => ({
  PauseController: {
    instance: () => ({
      check: pauseCheckSpy,
      consumeLastPauseDuration: pauseConsumeLastPauseDurationSpy,
    }),
  },
  formatPauseNote: (ms: number) => `[pause note ${ms}]`,
}));

vi.mock('./turn-handler.js', () => ({
  runTurn: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./momentum-ticker.js', () => ({
  MomentumTicker: class {
    start() {}
    stop() {}
    update() {}
  },
}));

vi.mock('../../code-block-register.js', () => ({
  enableCodeBlockRegister: vi.fn(),
  resetCodeBlockRegister: vi.fn(),
}));

const setPresenceTurnState = vi.hoisted(() => vi.fn(async () => {}));
const setPresenceActivityPromptHead = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../agent/awareness/presence.peer.js', () => ({ setPresenceTurnState }));
vi.mock('../../../agent/awareness/presence.activity.js', () => ({
  setPresenceActivityPromptHead,
  setPresenceActivityTurnEnd: vi.fn(async () => {}),
}));

vi.mock('../../session-store.js', () => ({
  saveSession: vi.fn(),
}));

vi.mock('../../palette.js', () => ({
  palette: { warning: (s: string) => s },
}));

vi.mock('./shared.js', () => ({
  formatStatusFields: vi.fn(() => ({})),
}));

vi.mock('./repl-loop-shared.js', () => ({
  buildPrompt: vi.fn(() => 'afk › '),
}));

// ---------------------------------------------------------------------------
// Import SUT after mocks are declared
// ---------------------------------------------------------------------------

import { runOneTurn } from './loop-iteration.turn-run.js';
import { runTurn } from './turn-handler.js';
import type { InteractiveCtx } from './shared.js';
import type { TurnState } from './repl-loop-shared.js';
import type { FooterSubsystems } from './footer-subsystems.js';
import type { TranscriptHandle } from './transcript.js';
import type { InputSurface } from '../../input/input-surface.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeAbortSignal(): AbortSignal {
  return new AbortController().signal;
}

function makeCtx(abortSignal: AbortSignal): InteractiveCtx {
  return {
    session: {
      current: {
        sessionId: 'mock-session',
        abortSignal,
        waitForInitialization: vi.fn(async () => ({})),
      },
    },
    stats: {
      totalTurns: 0,
      model: 'sonnet',
      permissionMode: 'bypassPermissions',
      sessionId: 'mock-session',
    },
    statusLine: {
      rearm: vi.fn(),
      repaint: vi.fn(),
    },
    contextSampler: {
      onTurn: vi.fn(async () => {}),
      getRatio: () => undefined,
      refresh: vi.fn(async () => {}),
    },
    gitStatusSampler: {
      refresh: vi.fn(async () => {}),
      setOnUpdate: vi.fn(),
      getBranch: () => undefined,
      getPr: () => undefined,
    },
    completionWriter: { fn: vi.fn(), idleFn: vi.fn() },
    replRenderer: { writeLine: vi.fn(), setCompositor: vi.fn() },
    options: { thinkingUi: undefined },
  } as unknown as InteractiveCtx;
}

function makeTurnState(): TurnState {
  return {
    turnInFlight: false,
    lastSigintAt: 0,
    activeCompositor: null,
    notifyInterrupting: null,
    interruptPickerAbort: null,
  } as unknown as TurnState;
}

/**
 * Minimal structural stub for FooterSubsystems — typed against the members
 * that runOneTurn actually reads so future interface additions surface as
 * compile errors here rather than being hidden by `as never`.
 *
 * runOneTurn reads: verdictLedger.push, loopStageBar?.repaint,
 * mascotBar.onStage/releaseBand, healthRail?.update, bgResultNotifier.observeToolEvent.
 */
type FooterStub = {
  verdictLedger: Pick<FooterSubsystems['verdictLedger'], 'push'>;
  loopStageBar: null;
  mascotBar: Pick<FooterSubsystems['mascotBar'], 'onStage' | 'releaseBand'>;
  healthRail: null;
  bgResultNotifier: Pick<FooterSubsystems['bgResultNotifier'], 'observeToolEvent'>;
};

function makeFooter(): FooterStub {
  return {
    verdictLedger: { push: vi.fn() },
    loopStageBar: null,
    mascotBar: { onStage: vi.fn(), releaseBand: vi.fn() },
    healthRail: null,
    bgResultNotifier: { observeToolEvent: vi.fn() },
  };
}

/** Cast helper — avoids repeating `as unknown as FooterSubsystems` at every call site. */
function asFooter(stub: FooterStub): FooterSubsystems {
  return stub as unknown as FooterSubsystems;
}

/**
 * Minimal structural stub for TranscriptHandle — typed against the members
 * that runOneTurn actually calls: appendUser, appendQueuedUser, appendTurn, path.
 */
type TranscriptStub = Pick<TranscriptHandle, 'path' | 'appendUser' | 'appendQueuedUser' | 'appendTurn'>;

function makeTranscript(): TranscriptStub {
  return {
    path: () => '/tmp/mock',
    appendUser: vi.fn(async () => {}),
    appendQueuedUser: vi.fn(async () => {}),
    appendTurn: vi.fn(async () => {}),
  };
}

/**
 * Minimal structural stub for InputSurface — typed against the methods that
 * runOneTurn actually calls: getCompositor, setBackgroundHandler,
 * setTaskViewHandler, setPausedState, setPauseInterruptHandler, toRunTurnRefs.
 */
type SurfaceStub = Pick<
  InputSurface,
  | 'getCompositor'
  | 'setBackgroundHandler'
  | 'setTaskViewHandler'
  | 'setPausedState'
  | 'setPauseInterruptHandler'
  | 'toRunTurnRefs'
>;

function makeSurface(): SurfaceStub {
  return {
    getCompositor: vi.fn(() => null),
    setBackgroundHandler: vi.fn(),
    setTaskViewHandler: vi.fn(),
    setPausedState: vi.fn(),
    setPauseInterruptHandler: vi.fn(),
    toRunTurnRefs: vi.fn(() => ({})),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('runOneTurn — PauseController.check() abort-signal forwarding (#4723)', () => {
  beforeEach(() => {
    pauseCheckSpy.mockClear();
    pauseConsumeLastPauseDurationSpy.mockClear();
    pauseCheckSpy.mockResolvedValue(undefined);
    pauseConsumeLastPauseDurationSpy.mockReturnValue(undefined);
  });

  it('calls PauseController.instance().check() with ctx.session.current.abortSignal', async () => {
    const abortSignal = makeAbortSignal();
    const ctx = makeCtx(abortSignal);

    await runOneTurn(
      'hello',
      [],
      ctx,
      makeTurnState(),
      asFooter(makeFooter()),
      makeTranscript() as unknown as TranscriptHandle,
      makeSurface() as unknown as InputSurface,
      vi.fn(),       // installSoftStop
      undefined,     // maxTurnsNum
      [false],       // autosaveState
      'hello',       // rawUserText
      'hello',       // presenceText
    );

    // check() must have been called at least once — at the top of the turn.
    expect(pauseCheckSpy).toHaveBeenCalled();

    // The first call must carry the session's abortSignal — this is the
    // wiring introduced by PR #4713.
    const [firstCallSignal] = pauseCheckSpy.mock.calls[0]!;
    expect(firstCallSignal).toBe(abortSignal);
  });

  it('passes a distinct signal per session — no cross-turn signal leakage', async () => {
    // Guard against accidental singleton leakage: two independent ctx objects
    // each carry their own AbortSignal; check() must receive the right one.
    const signalA = makeAbortSignal();
    const signalB = makeAbortSignal();

    // Turn A
    await runOneTurn(
      'turn A',
      [],
      makeCtx(signalA),
      makeTurnState(),
      asFooter(makeFooter()),
      makeTranscript() as unknown as TranscriptHandle,
      makeSurface() as unknown as InputSurface,
      vi.fn(),
      undefined,
      [false],
      'turn A',
      'turn A',
    );
    const signalPassedForA = pauseCheckSpy.mock.calls[0]?.[0];

    pauseCheckSpy.mockClear();

    // Turn B
    await runOneTurn(
      'turn B',
      [],
      makeCtx(signalB),
      makeTurnState(),
      asFooter(makeFooter()),
      makeTranscript() as unknown as TranscriptHandle,
      makeSurface() as unknown as InputSurface,
      vi.fn(),
      undefined,
      [false],
      'turn B',
      'turn B',
    );
    const signalPassedForB = pauseCheckSpy.mock.calls[0]?.[0];

    expect(signalPassedForA).toBe(signalA);
    expect(signalPassedForB).toBe(signalB);
    expect(signalPassedForA).not.toBe(signalPassedForB);
  });
});

// ---------------------------------------------------------------------------
// Call-order: check() must precede runTurn (#4770)
// ---------------------------------------------------------------------------

describe('runOneTurn — PauseController.check() fires before runTurn', () => {
  const runTurnMock = vi.mocked(runTurn);

  beforeEach(() => {
    pauseCheckSpy.mockClear();
    pauseConsumeLastPauseDurationSpy.mockClear();
    runTurnMock.mockClear();
    pauseCheckSpy.mockResolvedValue(undefined);
    pauseConsumeLastPauseDurationSpy.mockReturnValue(undefined);
    runTurnMock.mockResolvedValue(undefined);
  });

  it('calls check() before runTurn — strict call-order assertion', async () => {
    const callOrder: string[] = [];
    pauseCheckSpy.mockImplementation(async () => { callOrder.push('check'); });
    runTurnMock.mockImplementation(async () => { callOrder.push('runTurn'); });

    const abortSignal = makeAbortSignal();
    await runOneTurn(
      'hello',
      [],
      makeCtx(abortSignal),
      makeTurnState(),
      asFooter(makeFooter()),
      makeTranscript() as unknown as TranscriptHandle,
      makeSurface() as unknown as InputSurface,
      vi.fn(),
      undefined,
      [false],
      'hello',
      'hello',
    );

    expect(callOrder.indexOf('check')).toBeLessThan(callOrder.indexOf('runTurn'));
  });
});

// ---------------------------------------------------------------------------
// Narrator input: the pre-injection turn text, not runText or the label (#6090)
// ---------------------------------------------------------------------------

describe('runOneTurn — narrator input', () => {
  it('gives the narrator the text before injections, not runText or the presence label', async () => {
    pauseCheckSpy.mockReset();
    pauseCheckSpy.mockResolvedValue(undefined);
    vi.mocked(runTurn).mockReset();
    vi.mocked(runTurn).mockResolvedValue(undefined);
    const beginTurn = vi.fn();
    const ctx = Object.assign(makeCtx(makeAbortSignal()), {
      narrator: { beginTurn, observe: vi.fn(), endTurn: vi.fn(), current: vi.fn(), dispose: vi.fn() },
    });

    await runOneTurn(
      '<peer-session-message>secret</peer-session-message>\nturn text',
      [],
      ctx,
      makeTurnState(),
      asFooter(makeFooter()),
      makeTranscript() as unknown as TranscriptHandle,
      makeSurface() as unknown as InputSurface,
      vi.fn(),
      undefined,
      [false],
      'turn text',
      '/retry',
    );

    expect(beginTurn).toHaveBeenCalledWith('turn text');
  });
});

// ---------------------------------------------------------------------------
// Abort-rejection: when check() rejects (paused + aborted), runTurn must
// not be called (#4770)
// ---------------------------------------------------------------------------

describe('runOneTurn — abort rejection propagation', () => {
  const runTurnMock = vi.mocked(runTurn);

  beforeEach(() => {
    pauseCheckSpy.mockClear();
    pauseConsumeLastPauseDurationSpy.mockClear();
    runTurnMock.mockClear();
    runTurnMock.mockResolvedValue(undefined);
  });

  it('propagates the rejection from check() and does not call runTurn', async () => {
    const abortError = Object.assign(new Error('AbortError'), { name: 'AbortError' });
    pauseCheckSpy.mockRejectedValue(abortError);

    const abortSignal = makeAbortSignal();
    await expect(
      runOneTurn(
        'hello',
        [],
        makeCtx(abortSignal),
        makeTurnState(),
        asFooter(makeFooter()),
        makeTranscript() as unknown as TranscriptHandle,
        makeSurface() as unknown as InputSurface,
        vi.fn(),
        undefined,
        [false],
        'hello',
        'hello',
      ),
    ).rejects.toThrow('AbortError');

    // runTurn must not have been called — the abort happened before the turn started.
    expect(runTurnMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Pause note delivery: queued as framework context, never part of the prompt
// ---------------------------------------------------------------------------

describe('runOneTurn — pause note rides the framework-context queue', () => {
  const runTurnMock = vi.mocked(runTurn);

  beforeEach(() => {
    pauseCheckSpy.mockClear();
    pauseCheckSpy.mockResolvedValue(undefined);
    pauseConsumeLastPauseDurationSpy.mockClear();
    runTurnMock.mockClear();
    runTurnMock.mockResolvedValue(undefined);
  });

  it('queues the note on the sending session and leaves the prompt text as typed', async () => {
    pauseConsumeLastPauseDurationSpy.mockReturnValue(120_000);
    const ctx = makeCtx(makeAbortSignal());
    const queueFrameworkContext = vi.fn();
    Object.assign(ctx.session.current, { queueFrameworkContext });

    await runOneTurn(
      'hello', [], ctx, makeTurnState(), makeFooter() as never, makeTranscript() as never,
      makeSurface() as never, vi.fn(), undefined, [false], 'hello', 'hello',
    );

    expect(queueFrameworkContext).toHaveBeenCalledExactlyOnceWith('[pause note 120000]');
    expect(runTurnMock.mock.calls[0]![0]).toMatchObject({ text: 'hello' });
    pauseConsumeLastPauseDurationSpy.mockReturnValue(undefined);
  });
});

describe('runOneTurn — resumed-session first-turn context refresh (#5800)', () => {
  // Invariant: when totalTurns > 1 and turnTokens has exactly one entry the
  // sampler's refresh() path is taken (not onTurn) so the status line shows the
  // resumed session's real context usage on the very first post-resume turn.
  const runTurnMock = vi.mocked(runTurn);

  beforeEach(() => {
    pauseCheckSpy.mockClear();
    pauseCheckSpy.mockResolvedValue(undefined);
    runTurnMock.mockClear();
    runTurnMock.mockResolvedValue(undefined);
  });

  it('calls refresh (not onTurn) when totalTurns=5 and turnTokens has one entry', async () => {
    const signal = makeAbortSignal();
    const ctx = makeCtx(signal);
    // Simulate a resumed session: 5 prior turns, one turnTokens entry recorded.
    ctx.stats.totalTurns = 5;
    ctx.stats.turnTokens = [{ input: 10_000, output: 2_000, cache: 0 }];

    const refreshSpy = vi.fn(async () => {});
    const onTurnSpy = vi.fn(async () => {});
    (ctx.contextSampler as unknown as Record<string, unknown>).refresh = refreshSpy;
    (ctx.contextSampler as unknown as Record<string, unknown>).onTurn = onTurnSpy;

    // Make runTurn call onAfterTurn so the refresh branch is exercised.
    runTurnMock.mockImplementationOnce(async (_prompt, _session, _stats, handles) => {
      await (handles as { onAfterTurn: () => Promise<void> }).onAfterTurn();
    });

    await runOneTurn(
      'hello', [], ctx, makeTurnState(), asFooter(makeFooter()),
      makeTranscript() as unknown as TranscriptHandle,
      makeSurface() as unknown as InputSurface,
      vi.fn(), undefined, [false], 'hello', 'hello',
    );

    expect(refreshSpy).toHaveBeenCalled();
    expect(onTurnSpy).not.toHaveBeenCalled();
  });
});

it.each(['interrupt', 'throw'] as const)('clears normal turn presence after %s without onAfterTurn', async (exit) => {
  pauseCheckSpy.mockResolvedValue(undefined);
  setPresenceTurnState.mockClear();
  setPresenceActivityPromptHead.mockClear();
  const ctx = makeCtx(makeAbortSignal());
  delete ctx.stats.sessionId;
  let resolveInit!: (metadata: { sessionId: string }) => void;
  const initialized = new Promise<{ sessionId: string }>((resolve) => { resolveInit = resolve; });
  Object.assign(ctx.session.current, { sessionId: undefined, waitForInitialization: () => initialized });
  vi.mocked(runTurn).mockImplementationOnce(async () => {
    resolveInit({ sessionId: 'first' });
    await initialized;
    expect(setPresenceActivityPromptHead).toHaveBeenCalledWith('first', 'typed text');
    expect(setPresenceTurnState.mock.calls).toEqual([['first', 'busy']]);
    if (exit === 'throw') throw new Error('stream failed');
  });
  const turn = runOneTurn(
    'injected context plus typed text', [], ctx, makeTurnState(), asFooter(makeFooter()),
    makeTranscript() as unknown as TranscriptHandle, makeSurface() as unknown as InputSurface,
    vi.fn(), undefined, [false], 'raw turn text', 'typed text',
  );
  if (exit === 'throw') await expect(turn).rejects.toThrow('stream failed');
  else await turn;
  expect(setPresenceTurnState.mock.calls).toEqual([['first', 'busy'], ['first', 'idle']]);
});
