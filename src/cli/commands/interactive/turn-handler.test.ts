/**
 * Tests for the interactive turn handler — the REPL's main per-prompt loop.
 *
 * Covers the load-bearing behaviors of `runTurn` after the StreamRenderer
 * refactor: the runWithSink wrap (so subagents forked mid-turn stream into
 * the same renderer), responseText accumulation, hook ordering, and error
 * propagation. Output rendering itself is exercised in the StreamRenderer
 * unit tests; here we only assert the wiring contract.
 *
 * vitest's stdout has no TTY → renderer's compositor stays null →
 * compositor-side concerns (overlay, queued buffer) are silent. Manual
 * smoke against the live REPL covers those.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import { runTurn, formatContextUsage, printTurnFooter } from './turn-handler.js';
import { StreamRenderer } from '../../_lib/stream-renderer.js';
import { makeReplElicitationHandler } from '../../elicitation-repl.js';
import { recordQuotaSnapshot, resetQuotaCacheForTests } from '../../../agent/quota-cache.js';

// Only `resolveAutoResumeOnUsageLimit` is stubbed; every other config export
// stays real. Defaults to `true` (the production default) so the ~70 other
// tests in this file are unaffected — a case opts in by flipping the stub.
const configStub = vi.hoisted(() => ({ autoResume: true }));
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  resolveAutoResumeOnUsageLimit: () => configStub.autoResume,
}));
import { getCurrentSink } from '../../../agent/_lib/skill-sink-channel.js';
import type { AgentSession } from '../../../agent/session.js';
import type { OutputEvent } from '../../../agent/types.js';
import type { SessionStats } from '../../slash/types.js';
import type { TurnHandles } from './shared.js';

function makeStats(): SessionStats {
  return {
    totalTurns: 0,
    totalCostUsd: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    sessionStartTime: Date.now(),
    turnCosts: [],
    turnTokens: [],
    turns: [],
    model: 'sonnet',
    permissionMode: 'bypassPermissions',
  };
}

interface HandleSpies {
  setInFlight: ReturnType<typeof vi.fn>;
  onTurnComplete: ReturnType<typeof vi.fn>;
  onAfterTurn: ReturnType<typeof vi.fn>;
  rearmStatus: ReturnType<typeof vi.fn>;
}

function makeHandles(): { h: TurnHandles } & HandleSpies {
  const setInFlight = vi.fn();
  const onTurnComplete = vi.fn().mockResolvedValue(undefined);
  const onAfterTurn = vi.fn();
  const rearmStatus = vi.fn();
  return {
    h: { setInFlight, onTurnComplete, onAfterTurn, rearmStatus },
    setInFlight,
    onTurnComplete,
    onAfterTurn,
    rearmStatus,
  };
}

function streamFrom(events: OutputEvent[]): AgentSession {
  return {
    sessionId: 'mock',
    sendMessageStream: async function* () {
      for (const event of events) yield event;
    },
    interrupt: vi.fn().mockResolvedValue(undefined),
  } as unknown as AgentSession;
}

describe('runTurn — runWithSink wiring', () => {
  it('installs the ambient sink during for-await iteration', async () => {
    const sinkSnapshots: Array<unknown> = [];
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'hi' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = {
      sessionId: 'mock',
      // eslint-disable-next-line require-yield
      sendMessageStream: async function* () {
        sinkSnapshots.push(getCurrentSink());
        for (const event of events) {
          sinkSnapshots.push(getCurrentSink());
          yield event;
        }
        sinkSnapshots.push(getCurrentSink());
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const { h } = makeHandles();
    const stats = makeStats();

    expect(getCurrentSink()).toBeUndefined();
    await runTurn({ text: 'hi', attachments: [] }, session, stats, h);
    expect(getCurrentSink()).toBeUndefined();

    expect(sinkSnapshots.length).toBeGreaterThan(0);
    for (const snap of sinkSnapshots) {
      expect(snap).toBeDefined();
      expect(typeof snap).toBe('function');
    }
  });
});

describe('runTurn — happy path', () => {
  it('processes first content before flushing away the TTFB indicator', async () => {
    const processSpy = vi.spyOn(StreamRenderer.prototype, 'process');
    const notifySpy = vi.spyOn(StreamRenderer.prototype, 'notifyFirstContent');

    const session = streamFrom([
      { type: 'chunk', chunk: { type: 'content', content: 'hello' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ]);
    const { h } = makeHandles();

    await runTurn({ text: 'q', attachments: [] }, session, makeStats(), h);

    const contentProcessCall = processSpy.mock.invocationCallOrder[0];
    const firstContentNotifyCall = notifySpy.mock.invocationCallOrder[0];
    expect(contentProcessCall).toBeLessThan(firstContentNotifyCall!);
    processSpy.mockRestore();
    notifySpy.mockRestore();
  });

  it('accumulates responseText from content chunks and calls recordTurn', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'hello ' } },
      { type: 'chunk', chunk: { type: 'content', content: 'world' } },
      { type: 'done', metadata: { durationMs: 25 } },
    ];

    const session = streamFrom(events);
    const { h, setInFlight, onTurnComplete, onAfterTurn } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'greet me', attachments: [] }, session, stats, h);

    expect(stats.totalTurns).toBe(1);
    expect(setInFlight).toHaveBeenCalledWith(true);
    expect(setInFlight).toHaveBeenCalledWith(false);
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(onTurnComplete.mock.calls[0]).toEqual(['greet me', 'hello world']);
    expect(onAfterTurn).toHaveBeenCalledTimes(1);
  });

  it('separates round-boundary text so the text before a tool call does not fuse with the text after it', async () => {
    // Regression: responseText accumulated EVERY round's text with '' between
    // them, so the assistant text block before a tool call fused with the block
    // after it and the paragraph break vanished. Persisted transcripts showed
    // "…(build doesn't type/lint check).All lint errors are pre-existing" and
    // "…the affected test suites.Diff is clean" — the reported missing-space
    // artifacts. Verbatim '' joining is still correct WITHIN a round (deltas
    // split mid-word), so only the round seam gets a separator.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: "Now running lint (build doesn't type/lint check)." } },
      { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-1', toolInput: '{"command":"pnpm lint"}' } },
      { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-1', content: '6 problems' } },
      // Two deltas of the NEXT round's text: they must fuse with each other
      // (mid-word split) but not with the pre-tool-call text.
      { type: 'chunk', chunk: { type: 'content', content: 'All lint errors are pre-' } },
      { type: 'chunk', chunk: { type: 'content', content: 'existing.' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'run lint', attachments: [] }, session, stats, h);

    const recorded = onTurnComplete.mock.calls[0]?.[1] as string;
    expect(recorded).not.toContain('check).All');
    expect(recorded).toBe(
      "Now running lint (build doesn't type/lint check).\n\nAll lint errors are pre-existing.",
    );
  });

  it('uses message event content when no content chunks streamed', async () => {
    const events: OutputEvent[] = [
      { type: 'message', message: { role: 'assistant', content: 'no-stream answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);
    const { h, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    expect(onTurnComplete.mock.calls[0]?.[1]).toBe('no-stream answer');
  });

  it('skips post-done hooks when stream ends without a done event', async () => {
    // Models hitting the tool-use cap may end on `error` or stream
    // termination without ever emitting `done`. recordTurn should not
    // run, but lifecycle teardown (setInFlight false, rearmStatus) still must.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
    ];

    const session = streamFrom(events);
    const { h, setInFlight, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    expect(stats.totalTurns).toBe(0);
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(setInFlight).toHaveBeenCalledWith(false);
  });
});

describe('runTurn — error paths', () => {
  it('surfaces an error event without crashing teardown', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'oops...' } },
      { type: 'error', error: new Error('upstream blew up') },
    ];

    const session = streamFrom(events);
    const { h, setInFlight, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    expect(setInFlight).toHaveBeenCalledWith(false);
    expect(onTurnComplete).not.toHaveBeenCalled();
    // Error output is rendered via presentError → process.stderr.write.
    // Vitest captures stderr output via its own interception layer, so we
    // verify the behavioral contract (teardown completes, turn not recorded)
    // rather than asserting on raw stderr bytes.
    // The error rendering path is covered by src/cli/errors/presenter.test.ts.
  });

  it('handles a thrown sendMessageStream without leaving setInFlight true', async () => {
    const session = {
      sessionId: 'mock',
      sendMessageStream: () => {
        throw new Error('stream construction failed');
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const { h, setInFlight } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    const inFlightFalseCalls = setInFlight.mock.calls.filter(([v]) => v === false);
    expect(inFlightFalseCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('publishes the active compositor at entry and clears it at exit', async () => {
    // The REPL's SIGINT handler routes the interrupt notice through the
    // published compositor's commitAbove so it survives in scrollback.
    // runTurn must publish on arm and clear in finally; non-TTY surfaces
    // (vitest's stdout) publish null, which is the contract for the
    // SIGINT handler to fall back to console.log.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'hi' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);
    const setActiveCompositor = vi.fn();
    const { h } = makeHandles();
    const handles: TurnHandles = { ...h, setActiveCompositor };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, handles);

    // At minimum: called once at arm and once at dispose. In the non-TTY
    // unit-test environment both calls are with null; both calls happen.
    expect(setActiveCompositor).toHaveBeenCalled();
    const lastCall = setActiveCompositor.mock.calls.at(-1);
    expect(lastCall?.[0]).toBeNull();
  });
});

describe('runTurn — usage-limit pause/resume', () => {
  // External constraint: when the provider hits a usage limit and
  // `autoResumeOnUsageLimit` is on (default), it emits `paused`, waits, then
  // emits `resumed` followed by a REPLAY of the entire turn within the same
  // stream (retry-layer.ts: `yield* turnWithAuthRetry`). The turn handler
  // must reset its accumulators on `resumed` so the recorded turn reflects
  // only the replay, not the partial pre-pause content.

  it('does not restart TTFB when rebuilding after content was already received', async () => {
    const startedAtByArm: Array<number | undefined> = [];
    const originalArm = StreamRenderer.prototype.arm;
    const armSpy = vi.spyOn(StreamRenderer.prototype, 'arm').mockImplementation(function () {
      startedAtByArm.push((this as unknown as { ttfbStartedAt: number | undefined }).ttfbStartedAt);
      return originalArm.call(this);
    });

    const session = streamFrom([
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
      { type: 'paused', reason: 'usage-limit', autoResume: true },
      { type: 'resumed', hotSwapped: false },
      { type: 'chunk', chunk: { type: 'content', content: 'replay' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ]);
    const { h } = makeHandles();

    await runTurn({ text: 'q', attachments: [] }, session, makeStats(), h);

    expect(startedAtByArm[0]).toEqual(expect.any(Number));
    expect(startedAtByArm[1]).toBeUndefined();
    armSpy.mockRestore();
  });

  it('resets responseText on resumed so replay content does not double-accumulate', async () => {
    const resetsAt = new Date(Date.now() + 5 * 60_000);
    const events: OutputEvent[] = [
      // First (pre-pause) attempt — partial content.
      { type: 'chunk', chunk: { type: 'content', content: 'partial pre-pause ' } },
      // Usage limit hit. Provider emits paused, then waits, then resumed.
      { type: 'paused', reason: 'usage-limit', resetsAt, autoResume: true },
      { type: 'resumed', hotSwapped: true, accountId: 'token:abc' },
      // Replay: full turn content streams again from scratch.
      { type: 'chunk', chunk: { type: 'content', content: 'replayed full answer' } },
      { type: 'done', metadata: { durationMs: 20 } },
    ];

    const session = streamFrom(events);
    const { h, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // The recorded turn must reflect ONLY the replayed content. If the
    // resumed handler failed to reset, the recorded text would be
    // 'partial pre-pause replayed full answer'.
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(onTurnComplete.mock.calls[0]?.[1]).toBe('replayed full answer');
    expect(stats.totalTurns).toBe(1);
  });

  it('clears tool events on resumed so replay tool calls do not double-count', async () => {
    const events: OutputEvent[] = [
      // First attempt: one tool call before the pause.
      {
        type: 'chunk',
        chunk: {
          type: 'tool_use_detail',
          toolName: 'bash',
          toolUseId: 'pre-pause-1',
          toolInput: '{"command":"echo pre"}',
        },
      },
      { type: 'paused', reason: 'usage-limit', autoResume: true },
      { type: 'resumed', hotSwapped: false },
      // Replay: model re-issues the same tool call (different toolUseId).
      {
        type: 'chunk',
        chunk: {
          type: 'tool_use_detail',
          toolName: 'bash',
          toolUseId: 'replay-1',
          toolInput: '{"command":"echo replay"}',
        },
      },
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // recordTurn writes toolEvents into stats.turns[n].toolEvents. Only the
    // replay tool call should be present — the pre-pause one was discarded.
    expect(stats.totalTurns).toBe(1);
    const turn = stats.turns[0];
    expect(turn).toBeDefined();
    const toolUseIds = (turn!.toolEvents ?? []).map((t) => t.toolUseId);
    expect(toolUseIds).toEqual(['replay-1']);
  });

  it('does not call onTurnComplete on the pre-pause portion (only after replay done)', async () => {
    // Regression guard: previously the renderer was disposed on `paused`
    // and the replay's stream events were invisible. If a future refactor
    // accidentally fired the done-side hooks BEFORE the resumed/replay
    // sequence, onTurnComplete could see the partial responseText. Verify
    // it fires exactly once, after the replay's `done`.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'half' } },
      { type: 'paused', reason: 'usage-limit', autoResume: true },
      { type: 'resumed', hotSwapped: false },
      { type: 'chunk', chunk: { type: 'content', content: 'whole' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);
    const { h, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(onTurnComplete.mock.calls[0]?.[1]).toBe('whole');
  });

  it('the ambient sink dereferences the CURRENT renderer (so subagent events post-resume reach the new instance)', async () => {
    // The post-resume replay must route subagent events to the swapped-in
    // renderer, not the disposed original. The ambient sink (installed via
    // runWithSink) is a closure that should re-read the renderer binding
    // each call. We verify by checking that getCurrentSink() returns a
    // valid function both BEFORE and AFTER the pause/resume swap.
    const sinkSnapshots: Array<unknown> = [];

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'pre' } },
      { type: 'paused', reason: 'usage-limit', autoResume: true },
      { type: 'resumed', hotSwapped: true, accountId: 'token:swap' },
      { type: 'chunk', chunk: { type: 'content', content: 'post' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        for (const event of events) {
          sinkSnapshots.push(getCurrentSink());
          yield event;
        }
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const { h } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // Sink must be installed (non-undefined function) for EVERY snapshot,
    // including the ones taken after `resumed`. If a future refactor
    // accidentally tore down the sink mid-stream, post-resume entries
    // would be undefined.
    expect(sinkSnapshots.length).toBe(events.length);
    for (const snap of sinkSnapshots) {
      expect(snap).toBeDefined();
      expect(typeof snap).toBe('function');
    }
  });

  it('completes teardown when stream closes after paused with no resumed (manual-retry path)', async () => {
    // External constraint: when autoResumeOnUsageLimit is off OR the stream
    // aborts mid-pause, the for-await loop simply ends after the paused
    // event — no 'resumed', no 'done'. The handler must finish cleanly:
    // no recordTurn (totalTurns stays 0), no onTurnComplete (the turn
    // didn't actually complete), but setInFlight(false) MUST fire so
    // the REPL re-prompts.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
      { type: 'paused', reason: 'usage-limit', autoResume: false },
      // Stream closes here — no resumed, no done.
    ];

    const session = streamFrom(events);
    const { h, setInFlight, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    expect(setInFlight).toHaveBeenCalledWith(false);
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(stats.totalTurns).toBe(0);
  });

  it('renders error after paused (autoResume=false) without recording turn or firing onTurnComplete', async () => {
    // After paused-with-autoResume=false, the provider yields the original
    // 429 as an error event. The error handler runs presentError (covered
    // in presenter.test.ts) and sets streamErrorRendered=true; the
    // doneFired branch is skipped because there's no done event. Net
    // effect: clean teardown, no spurious turn recorded.
    const events: OutputEvent[] = [
      { type: 'paused', reason: 'usage-limit', autoResume: false },
      { type: 'error', error: new Error('429 rate-limit, no auto-resume') },
    ];

    const session = streamFrom(events);
    const { h, setInFlight, onTurnComplete } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    expect(setInFlight).toHaveBeenCalledWith(false);
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(stats.totalTurns).toBe(0);
  });
});

describe('runTurn — pause-interrupt (submit during usage-limit pause)', () => {
  // When the user submits a line while the turn is parked in a usage-limit
  // pause, the compositor's Enter path queues the buffer AND fires the
  // installed pause-interrupt handler. That handler ends the auto-resume wait
  // (session.interrupt) so the queued buffer flushes as the next turn at the
  // next readLine. The turn ends WITHOUT a done event, so recordTurn /
  // onTurnComplete are suppressed — mirroring the ESC soft-stop path.
  //
  // Non-TTY in vitest means the compositor stays null, so the Enter→queue→fire
  // chain itself is covered by the terminal-compositor unit tests. Here we
  // assert the turn-handler WIRING contract: paused toggles the compositor
  // paused flag, the handler fires interrupt + suppresses the turn, and both
  // the flag and the handler ref are cleared on teardown.

  it('fires interrupt, suppresses recordTurn, and clears paused state when a line is submitted mid-pause', async () => {
    let capturedHandler: (() => void) | null = null;
    const setPauseInterruptHandler = vi.fn((fn: (() => void) | null) => {
      capturedHandler = fn;
    });
    const setPausedState = vi.fn();
    const interrupt = vi.fn().mockResolvedValue(undefined);

    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        yield { type: 'paused', reason: 'usage-limit', autoResume: true };
        // Simulate the user typing a line + Enter during the pause: the
        // compositor queues the buffer and fires the pause-interrupt handler.
        capturedHandler?.();
        // The auto-resume wait is now aborted; in the live flow the stream
        // ends here. Yield one more event to prove the break guard drops it
        // (it must NOT accumulate into the recorded turn).
        yield { type: 'chunk', chunk: { type: 'content', content: 'LATE' } };
        yield { type: 'done', metadata: { durationMs: 5 } };
      },
      interrupt,
    } as unknown as AgentSession;

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { h: base, onTurnComplete } = makeHandles();
    const h: TurnHandles = { ...base, setPausedState, setPauseInterruptHandler };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // paused → setPausedState(true); finally → setPausedState(false).
    expect(setPausedState).toHaveBeenCalledWith(true);
    expect(setPausedState).toHaveBeenLastCalledWith(false);
    // The handler ended the wait via session.interrupt().
    expect(interrupt).toHaveBeenCalled();
    // The "ending wait" notice was written (distinct from the ESC stop notice).
    const wrote = consoleSpy.mock.calls.flat().join('\n');
    expect(wrote).toContain('Ending wait');
    // Turn suppressed: no recordTurn (totalTurns stays 0), no onTurnComplete —
    // the LATE chunk after the interrupt was dropped by the break guard.
    expect(stats.totalTurns).toBe(0);
    expect(onTurnComplete).not.toHaveBeenCalled();
    // The handler ref is cleared on teardown so it can't fire between turns.
    expect(setPauseInterruptHandler).toHaveBeenLastCalledWith(null);

    consoleSpy.mockRestore();
  });

  it('clears the paused flag on resumed so a line typed during the replay queues normally', async () => {
    // Auto-resume succeeds (no user interrupt): the paused flag must flip back
    // to false on `resumed` so type-ahead during the replayed turn queues
    // (normal behavior) instead of firing the pause-interrupt.
    const setPausedState = vi.fn();
    const setPauseInterruptHandler = vi.fn();
    const events: OutputEvent[] = [
      { type: 'paused', reason: 'usage-limit', autoResume: true },
      { type: 'resumed', hotSwapped: false },
      { type: 'chunk', chunk: { type: 'content', content: 'answer' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h: base, onTurnComplete } = makeHandles();
    const h: TurnHandles = { ...base, setPausedState, setPauseInterruptHandler };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // true on paused, false on resumed (and again on finally).
    expect(setPausedState).toHaveBeenNthCalledWith(1, true);
    expect(setPausedState).toHaveBeenNthCalledWith(2, false);
    // No interrupt fired; the turn completed normally via the replay.
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(stats.totalTurns).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Helpers for the picker tests (C — interactive usage-limit picker)
// ---------------------------------------------------------------------------

import type { PickerController } from '../../terminal-compositor.js';

/**
 * Minimal fake compositor that implements the PickerHost interface used by
 * `runPicker` and the subset of `TerminalCompositor` called by `runTurn`
 * (only `commitAbove` is needed besides the picker surface).
 */
function makeFakeCompositor() {
  let controller: PickerController | null = null;
  let enteredCount = 0;
  let exitedCount = 0;

  const comp = {
    // PickerHost surface
    enterPickerMode(c: PickerController): void {
      controller = c;
      enteredCount++;
    },
    exitPickerMode(): void {
      controller = null;
      exitedCount++;
    },
    repaintPicker(): void { /* no-op in unit tests */ },

    // Called by runTurn at line 229 (blank separator before the stream event)
    commitAbove(_line: string): void { /* swallow */ },

    // Test-only accessors
    get capturedController(): PickerController | null { return controller; },
    get enteredCount(): number { return enteredCount; },
    get exitedCount(): number { return exitedCount; },

    /** Simulate the user selecting item at index `idx` by dispatching Return. */
    selectIndex(idx: number): void {
      if (!controller) throw new Error('No active picker controller');
      // Navigate to the desired index by pressing Down from index 0.
      for (let i = 0; i < idx; i++) {
        controller.onKey(undefined, { name: 'down' });
      }
      controller.onKey(undefined, { name: 'return' });
    },

    /** Simulate pressing Esc in the picker. */
    pressEscape(): void {
      if (!controller) throw new Error('No active picker controller');
      controller.onKey(undefined, { name: 'escape' });
    },
  };
  return comp;
}

describe('runTurn — usage-limit picker (C)', () => {
  // The interactive picker is shown when:
  //   - A TTY compositor is armed (getCompositor returns non-null)
  //   - The paused event has autoResume === true
  // On autoResume=false or non-TTY, the passive card path is kept unchanged.
  //
  // The picker uses runPicker (src/cli/render/picker.ts) which drives
  // enterPickerMode / exitPickerMode on the compositor. Selections are
  // simulated by calling the captured PickerController's onKey method.

  it('shows picker when borrowedCompositor is present and autoResume is true', async () => {
    const comp = makeFakeCompositor();

    // Stream: paused (autoResume=true) then the user picks "keep waiting" via
    // the picker, then the auto-resume fires and the turn completes normally.
    let capturedController: PickerController | null = null;
    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        yield { type: 'paused', reason: 'usage-limit', autoResume: true } as const;
        // Let the microtask queue flush so runPicker can install the controller
        // via enterPickerMode before we inspect it.
        await Promise.resolve();
        // Capture the controller so we can simulate a selection.
        capturedController = comp.capturedController;
        // Simulate: user selects "Keep waiting" (index 0).
        if (capturedController) {
          capturedController.onKey(undefined, { name: 'return' });
        }
        yield { type: 'resumed', hotSwapped: false } as const;
        yield { type: 'chunk', chunk: { type: 'content', content: 'done' } } as const;
        yield { type: 'done', metadata: { durationMs: 5 } } as const;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { h: base, onTurnComplete } = makeHandles();
    const h: TurnHandles = {
      ...base,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
    };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // Picker was entered at least once.
    expect(comp.enteredCount).toBeGreaterThanOrEqual(1);
    // "Keep waiting" → no interrupt, turn completes normally.
    expect(session.interrupt).not.toHaveBeenCalled();
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(stats.totalTurns).toBe(1);

    consoleSpy.mockRestore();
  });

  it('suppresses the passive "Usage paused" card when the picker is shown (no double-render)', async () => {
    // Mutual exclusivity: when the interactive picker is shown (TTY +
    // autoResume), the passive bordered card must NOT also render — otherwise
    // the user sees the same options twice (prose card + menu). The card's
    // ' Usage paused ' chip is unique to usageLimitBox(); the picker header
    // says "Usage limit reached" instead, so the chip is a clean discriminator.
    const comp = makeFakeCompositor();
    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        yield {
          type: 'paused',
          reason: 'usage-limit',
          resetsAt: new Date('2025-01-01T00:00:00Z'),
          autoResume: true,
        } as const;
        await Promise.resolve();
        comp.capturedController?.onKey(undefined, { name: 'return' }); // keep waiting
        yield { type: 'resumed', hotSwapped: false } as const;
        yield { type: 'done', metadata: { durationMs: 5 } } as const;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const logged: string[] = [];
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    const { h: base } = makeHandles();
    const h: TurnHandles = {
      ...base,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
    };

    await runTurn({ text: 'q', attachments: [] }, session, makeStats(), h);

    expect(comp.enteredCount).toBeGreaterThanOrEqual(1);
    // The passive card chip must be absent — the picker replaced it.
    expect(logged.some((l) => l.includes('Usage paused'))).toBe(false);

    consoleSpy.mockRestore();
  });

  it('does NOT show picker when autoResume is false (passive card path)', async () => {
    const comp = makeFakeCompositor();

    const events: OutputEvent[] = [
      { type: 'paused', reason: 'usage-limit', autoResume: false },
      // Stream ends without resumed (manual-retry path).
    ];

    const session = streamFrom(events);
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { h: base } = makeHandles();
    const h: TurnHandles = {
      ...base,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
    };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // No picker should be shown for autoResume=false.
    expect(comp.enteredCount).toBe(0);

    consoleSpy.mockRestore();
  });

  it('does NOT show picker when compositor is null (non-TTY path)', async () => {
    const events: OutputEvent[] = [
      { type: 'paused', reason: 'usage-limit', autoResume: true },
    ];

    const session = streamFrom(events);
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // getCompositor returns null → non-TTY path; passive card only.
    const { h: base } = makeHandles();
    const h: TurnHandles = { ...base, getCompositor: () => null };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // No picker error; passive card path silently completes.
    expect(stats.totalTurns).toBe(0); // no done event

    consoleSpy.mockRestore();
  });

  it('"keep waiting" selection leaves paused=true so B\'s Enter-during-pause still works', async () => {
    // B-coexistence guard: after "keep waiting", compositor.paused must stay
    // true so a subsequent Enter fires the pause-interrupt handler normally.
    const comp = makeFakeCompositor();
    const setPausedState = vi.fn();

    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        yield { type: 'paused', reason: 'usage-limit', autoResume: true } as const;
        await Promise.resolve();
        // Simulate "keep waiting" (index 0, press Enter immediately).
        const ctrl = comp.capturedController;
        if (ctrl) ctrl.onKey(undefined, { name: 'return' });
        // After "keep waiting", the picker exits. The stream then auto-resumes.
        yield { type: 'resumed', hotSwapped: false } as const;
        yield { type: 'chunk', chunk: { type: 'content', content: 'answer' } } as const;
        yield { type: 'done', metadata: { durationMs: 5 } } as const;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { h: base } = makeHandles();
    const h: TurnHandles = {
      ...base,
      setPausedState,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
    };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // setPausedState(true) on paused event, then (false) on resumed, then
    // (false) again in finally. The key assertion: true is set (pause is live)
    // and false is set on resumed (not on picker dismiss — "keep waiting"
    // must not clear the flag).
    expect(setPausedState).toHaveBeenCalledWith(true);
    // No interrupt fired — auto-resume completed normally.
    expect(session.interrupt).not.toHaveBeenCalled();
    expect(stats.totalTurns).toBe(1);

    consoleSpy.mockRestore();
  });

  it('"stop waiting" selection triggers interrupt and suppresses recordTurn', async () => {
    const comp = makeFakeCompositor();
    const interrupt = vi.fn().mockResolvedValue(undefined);

    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        yield { type: 'paused', reason: 'usage-limit', autoResume: true } as const;
        await Promise.resolve();
        // Simulate "stop waiting" (index 2).
        const ctrl = comp.capturedController;
        if (ctrl) {
          // Navigate down twice to reach index 2, then confirm.
          ctrl.onKey(undefined, { name: 'down' });
          ctrl.onKey(undefined, { name: 'down' });
          ctrl.onKey(undefined, { name: 'return' });
        }
        // After interrupt(), the stream should end. Yield a late event to prove
        // the break guard drops it.
        yield { type: 'chunk', chunk: { type: 'content', content: 'LATE' } } as const;
        yield { type: 'done', metadata: { durationMs: 5 } } as const;
      },
      interrupt,
    } as unknown as AgentSession;

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { h: base, onTurnComplete } = makeHandles();
    const h: TurnHandles = {
      ...base,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
    };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // interrupt was called by the picker selection.
    expect(interrupt).toHaveBeenCalled();
    // Turn suppressed — late events after the picker selection are dropped.
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(stats.totalTurns).toBe(0);

    consoleSpy.mockRestore();
  });

  it('"switch model" selection triggers interrupt, prints hint, suppresses recordTurn', async () => {
    const comp = makeFakeCompositor();
    const interrupt = vi.fn().mockResolvedValue(undefined);

    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        yield { type: 'paused', reason: 'usage-limit', autoResume: true } as const;
        await Promise.resolve();
        // Simulate "switch model / provider" (index 1).
        const ctrl = comp.capturedController;
        if (ctrl) {
          ctrl.onKey(undefined, { name: 'down' });
          ctrl.onKey(undefined, { name: 'return' });
        }
        yield { type: 'chunk', chunk: { type: 'content', content: 'LATE' } } as const;
        yield { type: 'done', metadata: { durationMs: 5 } } as const;
      },
      interrupt,
    } as unknown as AgentSession;

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { h: base, onTurnComplete } = makeHandles();
    const h: TurnHandles = {
      ...base,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
    };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // interrupt was called.
    expect(interrupt).toHaveBeenCalled();
    // /model hint was printed.
    const wrote = consoleSpy.mock.calls.flat().join('\n');
    expect(wrote).toContain('/model');
    // Turn suppressed.
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(stats.totalTurns).toBe(0);

    consoleSpy.mockRestore();
  });

  it('picker is torn down (abort) when auto-resume fires before the user picks', async () => {
    // Race: auto-resume arrives while the picker is still open.
    // The resumed handler aborts the picker so it exits cleanly.
    const comp = makeFakeCompositor();

    const events: OutputEvent[] = [
      { type: 'paused', reason: 'usage-limit', autoResume: true },
      // No explicit picker selection — the stream resumes before user acts.
      { type: 'resumed', hotSwapped: false },
      { type: 'chunk', chunk: { type: 'content', content: 'auto-answered' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { h: base, onTurnComplete } = makeHandles();
    const h: TurnHandles = {
      ...base,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
    };
    const stats = makeStats();

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // The turn completed normally (auto-resume won the race).
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(stats.totalTurns).toBe(1);
    // No interrupt fired.
    expect(session.interrupt).not.toHaveBeenCalled();
    // Picker was entered and then exited (aborted by resumed).
    expect(comp.enteredCount).toBeGreaterThanOrEqual(1);
    expect(comp.exitedCount).toBeGreaterThanOrEqual(1);

    consoleSpy.mockRestore();
  });
});

describe('runTurn — ghost spinner regression', () => {
  it('emits the blank separator line before arm, not after', async () => {
    // Regression: a console.log() between arm() and the first stream event
    // shifts stdout without updating log-update's line tracker, stranding
    // the initial spinner frame in scrollback ("ghost spinner").
    //
    // Strategy: spy on console.log and capture the ordering relative to the
    // first stream event. The blank-line call must come before any event
    // is yielded (i.e., before the renderer can arm and draw a spinner).
    const callOrder: string[] = [];
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {
      callOrder.push('console.log');
    });

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'x' } },
      { type: 'done', metadata: { durationMs: 1 } },
    ];

    const session = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        callOrder.push('stream-start');
        for (const event of events) yield event;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const { h } = makeHandles();
    const stats = makeStats();

    await runTurn({ text: 'hi', attachments: [] }, session, stats, h);

    // The blank line must precede the stream (and therefore arm()).
    const logIdx = callOrder.indexOf('console.log');
    const streamIdx = callOrder.indexOf('stream-start');
    expect(logIdx).toBeGreaterThanOrEqual(0);
    expect(streamIdx).toBeGreaterThan(logIdx);

    consoleSpy.mockRestore();
  });
});

describe('runTurn — borrowed-compositor regression (PR 424 / Stage 3e)', () => {
  // Stage 3e introduced a persistent TerminalCompositor armed at REPL
  // startup. The bug: turn-handler's raw `console.log()` calls (pre-arm
  // separator, post-stream blank line, verdict card, footer) wrote
  // directly into a log-update-tracked region while the borrowed
  // compositor was still armed. The next repaint then redrew at the
  // displaced cursor row, stranding the previous frame above the new
  // one — the "stacked prompt" duplication symptom from PR 424.
  //
  // These tests exercise the borrow path with a stub compositor that
  // records `commitAbove` calls. Non-TTY in vitest means `renderer.arm()`
  // is a no-op for compositor assignment, but the borrowed-compositor
  // BRANCH at the pre-arm separator and the writeAbove fan-out below
  // both observe the input `borrowedCompositor` (via h.getCompositor)
  // rather than `renderer.getCompositor()`, so the test surface is the
  // same path live REPL takes.
  function makeStubCompositor() {
    const commitAboveCalls: string[] = [];
    return {
      commitAboveCalls,
      stub: {
        isArmed: () => true,
        commitAbove: (line: string) => { commitAboveCalls.push(line); },
        // Surface area only — runTurn never touches these in the borrow
        // path, but TurnHandles.getCompositor declares the full type.
        setInputMode: vi.fn(),
        setSpinner: vi.fn(),
        setOverlay: vi.fn(),
      },
    };
  }

  it('routes the pre-arm blank separator through commitAbove instead of console.log', async () => {
    const { commitAboveCalls, stub } = makeStubCompositor();
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const events: OutputEvent[] = [
      { type: 'done', metadata: { durationMs: 1 } },
    ];
    const session = streamFrom(events);
    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getCompositor: () => stub as any,
    };
    const stats = makeStats();

    await runTurn({ text: 'hi', attachments: [] }, session, stats, handles);

    // The blank separator (line 122-equivalent under the fix) must land
    // on the stub via commitAbove, NOT on console.log.
    expect(commitAboveCalls).toContain('');
    // Crucially: no raw console.log fires for the separator. The footer
    // path uses console.log only when completionWriter is absent (here
    // it is), but the SEPARATOR path is what stranded prompts in PR 424.
    // We assert the positive contract: commitAbove was called for ''.
    expect(commitAboveCalls.length).toBeGreaterThanOrEqual(1);

    consoleSpy.mockRestore();
  });

  it('routes post-stream / verdict / footer writes through completionWriter when borrowed', async () => {
    const { stub } = makeStubCompositor();
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    // Force a streaming-started flag and a verdict tail so the doneFired
    // block exercises every write site (post-stream `\n`, verdict card,
    // footer). The verdict parser expects a "✓ Done" or similar tail.
    const events: OutputEvent[] = [
      {
        type: 'chunk',
        chunk: { type: 'content', content: 'hello\n\n✓ Done\n  reasoning here.' },
      },
      {
        type: 'done',
        metadata: {
          durationMs: 25,
          totalCostUsd: 0.001,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ];
    const session = streamFrom(events);
    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getCompositor: () => stub as any,
    };
    const stats = makeStats();

    await runTurn(
      { text: 'q', attachments: [] },
      session,
      stats,
      handles,
      'summary',
      completionWriter,
    );

    // The writeAbove fan-out should have routed at least the post-stream
    // blank, the footer's cost line, and the trailing blank through
    // completionWriter — none of them should reach a raw console.log
    // while the borrowed compositor is armed.
    expect(writerCalls.length).toBeGreaterThan(0);
    // Trailing blank from printTurnFooter.
    expect(writerCalls).toContain('');
  });

  it('Ctrl+B promotes a running foreground subagent (no whole-turn detach)', async () => {
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    const promoteActiveForeground = vi.fn().mockResolvedValue([
      { jobId: 'bg-7', label: 'deep dive' },
    ]);
    const subagentControl = {
      hasPromotableForeground: () => true,
      promoteActiveForeground,
      hasActiveForeground: () => false,
      cancelActiveForeground: vi.fn().mockResolvedValue(0),
    };

    const { h, onTurnComplete } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      subagentControl,
      // Fire Ctrl+B immediately at install time (mimics a keypress while a
      // foreground subagent is running).
      setBackgroundHandler: (handler) => { handler?.(); },
    };

    // The turn runs to normal completion — promotion must not detach it.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'working' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    await runTurn(
      { text: 'q', attachments: [] },
      session,
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );
    await new Promise((r) => setImmediate(r)); // flush the async promotion note

    // The running subagent was promoted and the turn completed in the
    // foreground — it was NOT detached wholesale.
    expect(promoteActiveForeground).toHaveBeenCalledTimes(1);
    expect(onTurnComplete).toHaveBeenCalled();
    // Confirmation line routed through completionWriter.
    expect(writerCalls.some((l) => l.includes('backgrounded as bg-7'))).toBe(true);
  });

  // Queued-message flush: Ctrl+B with typed-ahead pending delivers the message
  // into the turn that is still running, instead of the next-turn drain.
  it('Ctrl+B flushes a queued message into the running turn and drops it from the queue', async () => {
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    const dropQueued = vi.fn(() => 1);
    const comp = Object.assign(makeFakeCompositor(), {
      peekQueuedText: () => ({
        text: 'actually check the tests first',
        preview: '[Pasted text: 30 chars]',
        payloads: [{}],
      }),
      dropQueued,
    });

    // Mimics the agent layer folding the note into the promotion tool_result.
    const promoteActiveForeground = vi.fn(
      async (note?: { readonly text: string; claimed: boolean }) => {
        if (note) note.claimed = true;
        return [{ jobId: 'bg-9', label: 'deep dive' }];
      },
    );
    const subagentControl = {
      hasPromotableForeground: () => true,
      promoteActiveForeground,
      hasActiveForeground: () => false,
      cancelActiveForeground: vi.fn().mockResolvedValue(0),
    };

    const { h } = makeHandles();
    const onUserMessage = vi.fn();
    const onQueuedUserMessage = vi.fn();
    const handles: TurnHandles = {
      ...h,
      onUserMessage,
      onQueuedUserMessage,
      subagentControl,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
      setBackgroundHandler: (handler) => { handler?.(); },
    };

    const session = streamFrom([
      { type: 'chunk', chunk: { type: 'content', content: 'working' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ]);

    await runTurn(
      { text: 'q', attachments: [] },
      session,
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );
    await new Promise((r) => setImmediate(r));

    // The queued text was handed to promotion...
    expect(promoteActiveForeground).toHaveBeenCalledTimes(1);
    expect(promoteActiveForeground.mock.calls[0]![0]?.text).toBe('actually check the tests first');
    // ...and dropped only after the claim confirmed delivery.
    expect(dropQueued).toHaveBeenCalledTimes(1);
    // Persisted through the mid-turn seam, NOT appendUser's turn-opening one:
    // routing the flush through onUserMessage force-closed the running turn
    // and duplicated its prompt in the transcript (PR #891 review finding).
    expect(onQueuedUserMessage).toHaveBeenCalledWith('actually check the tests first');
    expect(onUserMessage).not.toHaveBeenCalledWith('actually check the tests first');
    expect(writerCalls.some((l) => l.includes('[Pasted text: 30 chars]'))).toBe(true);
    expect(writerCalls.some((l) => l.includes('queued message sent to this turn'))).toBe(true);
  });

  it('Ctrl+B leaves the queued message queued when promotion does not claim it', async () => {
    // Cap-hit / no-registry: the subagent stayed foreground, so there is no
    // promotion tool_result for the note to ride. Losing it here was the whole
    // reason the flush is confirm-then-drain rather than drain-then-promote.
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    const dropQueued = vi.fn(() => 0);
    const comp = Object.assign(makeFakeCompositor(), {
      peekQueuedText: () => ({ text: 'must not be lost', preview: 'must not be lost', payloads: [{}] }),
      dropQueued,
    });

    const subagentControl = {
      hasPromotableForeground: () => true,
      // Resolves with no jobs and never sets `claimed`.
      promoteActiveForeground: vi.fn().mockResolvedValue([]),
      hasActiveForeground: () => false,
      cancelActiveForeground: vi.fn().mockResolvedValue(0),
    };

    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      subagentControl,
      getCompositor: () => comp as unknown as import('../../terminal-compositor.js').TerminalCompositor,
      setBackgroundHandler: (handler) => { handler?.(); },
    };

    await runTurn(
      { text: 'q', attachments: [] },
      streamFrom([{ type: 'done', metadata: { durationMs: 5 } }]),
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );
    await new Promise((r) => setImmediate(r));

    expect(dropQueued).not.toHaveBeenCalled();
    expect(writerCalls.some((l) => l.includes('queued message sent'))).toBe(false);
  });

  it('Ctrl+B is a no-op when no subagent is promotable (no whole-turn detach)', async () => {
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    const promoteActiveForeground = vi.fn();
    const subagentControl = {
      hasPromotableForeground: () => false, // nothing running to background
      promoteActiveForeground,
      hasActiveForeground: () => false,
      cancelActiveForeground: vi.fn().mockResolvedValue(0),
    };

    const { h, onTurnComplete } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      subagentControl,
      setBackgroundHandler: (handler) => { handler?.(); },
    };

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'hi' } },
      { type: 'done', metadata: { durationMs: 1 } },
    ];
    const session = streamFrom(events);

    await runTurn(
      { text: 'q', attachments: [] },
      session,
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );

    // Ctrl+B did nothing: no promotion, no detach, the turn ran to completion.
    expect(promoteActiveForeground).not.toHaveBeenCalled();
    expect(onTurnComplete).toHaveBeenCalled();
    expect(writerCalls.some((l) => l.includes('backgrounded'))).toBe(false);
  });

  // Worktree-conflict warning (#1513): non-isolated children share the parent's
  // worktree and can cause concurrent write conflicts when promoted to background.
  it('Ctrl+B emits a worktree-conflict warning when the promoted child shares the parent worktree', async () => {
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    // sharesWorktree: true — no isolation: "worktree" was set on the dispatch.
    const promoteActiveForeground = vi.fn().mockResolvedValue([
      { jobId: 'bg-warn', label: 'non-isolated job', sharesWorktree: true },
    ]);
    const subagentControl = {
      hasPromotableForeground: () => true,
      promoteActiveForeground,
      hasActiveForeground: () => false,
      cancelActiveForeground: vi.fn().mockResolvedValue(0),
    };

    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      subagentControl,
      setBackgroundHandler: (handler) => { handler?.(); },
    };

    await runTurn(
      { text: 'q', attachments: [] },
      streamFrom([{ type: 'done', metadata: { durationMs: 1 } }]),
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );
    await new Promise((r) => setImmediate(r));

    expect(promoteActiveForeground).toHaveBeenCalledTimes(1);
    // The worktree-conflict warning must appear.
    expect(writerCalls.some((l) => l.includes('Background child'))).toBe(true);
    expect(writerCalls.some((l) => l.includes('worktree'))).toBe(true);
  });

  it('Ctrl+B does NOT emit a worktree-conflict warning when the promoted child is isolated', async () => {
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    // sharesWorktree: false — isolation: "worktree" was set; child has its own tree.
    const promoteActiveForeground = vi.fn().mockResolvedValue([
      { jobId: 'bg-iso', label: 'isolated job', sharesWorktree: false },
    ]);
    const subagentControl = {
      hasPromotableForeground: () => true,
      promoteActiveForeground,
      hasActiveForeground: () => false,
      cancelActiveForeground: vi.fn().mockResolvedValue(0),
    };

    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      subagentControl,
      setBackgroundHandler: (handler) => { handler?.(); },
    };

    await runTurn(
      { text: 'q', attachments: [] },
      streamFrom([{ type: 'done', metadata: { durationMs: 1 } }]),
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );
    await new Promise((r) => setImmediate(r));

    expect(promoteActiveForeground).toHaveBeenCalledTimes(1);
    // The isolated job backgrounded normally — confirmation line present.
    expect(writerCalls.some((l) => l.includes('backgrounded as bg-iso'))).toBe(true);
    // No worktree-conflict warning for an isolated child.
    expect(writerCalls.some((l) => l.includes('Background child'))).toBe(false);
  });

  it('routes paused usage-limit box through completionWriter.fn (not console.log) when compositor armed', async () => {
    const { stub } = makeStubCompositor();
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const events: OutputEvent[] = [
      { type: 'paused', reason: 'usage-limit', resetsAt: new Date('2025-01-01T00:00:00Z'), accountId: 'acct-1' },
      { type: 'done', metadata: { durationMs: 1 } },
    ];
    const session = streamFrom(events);
    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getCompositor: () => stub as any,
    };
    const stats = makeStats();

    await runTurn(
      { text: 'hi', attachments: [] },
      session,
      stats,
      handles,
      'summary',
      completionWriter,
    );

    // The usage-limit box must arrive via completionWriter.fn — it is a
    // multi-line rendered string from usageLimitBox(), so at least one call
    // should be non-empty and console.log must not be called for it.
    expect(writerCalls.length).toBeGreaterThanOrEqual(1);
    // At least one call should be the rendered usage-limit box (non-empty string).
    expect(writerCalls.some(line => line.length > 0)).toBe(true);
    expect(consoleSpy).not.toHaveBeenCalled();

    consoleSpy.mockRestore();
  });

  it('routes resumed note through completionWriter.fn (not console.log) when compositor armed', async () => {
    const { stub } = makeStubCompositor();
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    // hotSwapped + accountId exercises the "▶ Resumed on <accountId>" branch.
    const events: OutputEvent[] = [
      { type: 'resumed', hotSwapped: true, accountId: 'acct-2' },
      { type: 'done', metadata: { durationMs: 1 } },
    ];
    const session = streamFrom(events);
    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getCompositor: () => stub as any,
    };
    const stats = makeStats();

    await runTurn(
      { text: 'hi', attachments: [] },
      session,
      stats,
      handles,
      'summary',
      completionWriter,
    );

    // The "▶ Resumed on acct-2" note must arrive via completionWriter.fn,
    // not raw console.log — compositor is still armed during the resumed event.
    expect(writerCalls.some(line => line.includes('Resumed'))).toBe(true);
    expect(consoleSpy).not.toHaveBeenCalled();

    consoleSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Soft-stop (ESC) tests
// ---------------------------------------------------------------------------
//
// Spec: ESC soft-stop halts the stream cleanly and preserves completed work.
// Tests assert against session state (interrupt called, recordTurn skipped),
// NOT against the renderer string — per plan-exit Risk #3: visible-success-
// with-silent-data-loss is the failure mode to guard against.
// ---------------------------------------------------------------------------

describe('runTurn — ESC soft-stop', () => {
  /**
   * Build a stream session where the softStop callback is fired after
   * `fireSoftStopAfter` events have been yielded. The generator simulates
   * the real stream: it yields those events, then when softStopRequested
   * is true it would naturally terminate on the next poll (because the
   * turn-handler breaks the loop). We model this by yielding a bounded
   * event list; the `break` in the turn-handler exits the iterator early.
   */
  function makeStreamWithSoftStop(
    events: OutputEvent[],
    opts: { fireAfterIndex: number },
  ): { session: AgentSession; fireSoftStop: () => void; installHook: (setSoftStop: (h: (() => void) | null) => void) => void } {
    let softStopFn: (() => void) | null = null;
    let softStopFired = false;

    const session: AgentSession = {
      sessionId: 'mock-soft-stop',
      sendMessageStream: async function* () {
        for (let i = 0; i < events.length; i++) {
          // Fire soft-stop after the Nth event to simulate ESC mid-stream.
          if (i === opts.fireAfterIndex && !softStopFired) {
            softStopFired = true;
            softStopFn?.();
          }
          yield events[i]!;
        }
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    return {
      session,
      fireSoftStop: () => { softStopFn?.(); },
      installHook: (setSoftStop) => {
        setSoftStop(() => { softStopFn = null; softStopFired = true; softStopFn?.(); });
        // Patch softStopFn to the ref the handler will call.
        // The turn-handler installs its own closure via setSoftStopHandler;
        // we override that here to fire it on our schedule.
        softStopFn = null;
      },
    };
  }

  it('calls session.interrupt() when softStop is triggered mid-stream', async () => {
    // Arrange: stream yields a content chunk, then soft-stop fires, then done.
    // Turn-handler must break on soft-stop before done.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);
    const interruptSpy = session.interrupt as ReturnType<typeof vi.fn>;

    // Install a setSoftStopHandler that we fire after the first event.
    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((h: (() => void) | null) => {
      installedHandler = h;
    });

    // Simulate: fire the soft-stop during the stream by patching sendMessageStream.
    const realStream = session.sendMessageStream;
    let callCount = 0;
    session.sendMessageStream = async function* (payload: unknown) {
      for await (const event of (realStream as typeof session.sendMessageStream).call(session, payload)) {
        yield event;
        callCount++;
        // After first event, trigger soft-stop.
        if (callCount === 1 && installedHandler) {
          installedHandler();
        }
      }
    };

    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      setSoftStopHandler,
    };

    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

    // Core assertion: session.interrupt() was called — stream halted.
    expect(interruptSpy).toHaveBeenCalledTimes(1);
  });

  // Regression: a turn suspended on a subagent `await` cannot be halted by
  // session.interrupt() alone. Soft-stop MUST also cancel in-flight foreground
  // subagents so the suspended parent unblocks and returns to the prompt —
  // otherwise ESC / Ctrl+C are dead for the whole subagent run (the "stuck
  // mid-subagent, have to fork the session" bug).
  it('cancels in-flight foreground subagents on soft-stop', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    const cancelActiveForeground = vi.fn().mockResolvedValue(1);
    const subagentControl = {
      hasPromotableForeground: () => false,
      promoteActiveForeground: vi.fn().mockResolvedValue([]),
      hasActiveForeground: () => true, // a subagent IS running
      cancelActiveForeground,
    };

    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((hh: (() => void) | null) => { installedHandler = hh; });

    let callCount = 0;
    const realStream = session.sendMessageStream;
    session.sendMessageStream = async function* (payload: unknown) {
      for await (const event of (realStream as typeof session.sendMessageStream).call(session, payload)) {
        yield event;
        callCount++;
        if (callCount === 1 && installedHandler) installedHandler();
      }
    };

    const { h } = makeHandles();
    const handles: TurnHandles = { ...h, subagentControl, setSoftStopHandler };

    await runTurn({ text: 'q', attachments: [] }, session, makeStats(), handles);

    expect(cancelActiveForeground).toHaveBeenCalledTimes(1);
  });

  it('does NOT cancel subagents on soft-stop when none are in flight', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    const cancelActiveForeground = vi.fn().mockResolvedValue(0);
    const subagentControl = {
      hasPromotableForeground: () => false,
      promoteActiveForeground: vi.fn().mockResolvedValue([]),
      hasActiveForeground: () => false, // nothing running
      cancelActiveForeground,
    };

    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((hh: (() => void) | null) => { installedHandler = hh; });

    let callCount = 0;
    const realStream = session.sendMessageStream;
    session.sendMessageStream = async function* (payload: unknown) {
      for await (const event of (realStream as typeof session.sendMessageStream).call(session, payload)) {
        yield event;
        callCount++;
        if (callCount === 1 && installedHandler) installedHandler();
      }
    };

    const { h } = makeHandles();
    const handles: TurnHandles = { ...h, subagentControl, setSoftStopHandler };

    await runTurn({ text: 'q', attachments: [] }, session, makeStats(), handles);

    expect(cancelActiveForeground).not.toHaveBeenCalled();
  });

  it('does NOT call onTurnComplete when soft-stopped (incomplete turn = no state write)', async () => {
    // Arrange: soft-stop fires after first event, before done.
    // onTurnComplete must NOT be called — no completed turn to persist.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);

    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((h: (() => void) | null) => {
      installedHandler = h;
    });

    let callCount = 0;
    const realStream = session.sendMessageStream;
    session.sendMessageStream = async function* (payload: unknown) {
      for await (const event of (realStream as typeof session.sendMessageStream).call(session, payload)) {
        yield event;
        callCount++;
        if (callCount === 1 && installedHandler) {
          installedHandler();
        }
      }
    };

    const { h, onTurnComplete } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      setSoftStopHandler,
    };

    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

    // Critical: onTurnComplete is the state-persistence gate. If this fires
    // on a soft-stopped turn, completed work is mis-recorded as a full turn.
    expect(onTurnComplete).not.toHaveBeenCalled();
  });

  it('clears the soft-stop handler in the finally block after turn completes', async () => {
    // Arrange: normal turn (no soft-stop). Verify handler is cleared to null.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'hello' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);
    const setSoftStopHandler = vi.fn();

    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      setSoftStopHandler,
    };

    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

    // setSoftStopHandler is called twice: once with the handler at turn start,
    // once with null in the finally block.
    const calls = setSoftStopHandler.mock.calls;
    expect(calls.length).toBe(2);
    // First call: installs a non-null handler.
    expect(calls[0]?.[0]).toBeTypeOf('function');
    // Second call (finally): clears to null.
    expect(calls[1]?.[0]).toBeNull();
  });

  it('does NOT call session.interrupt() on a full normal turn (no ESC pressed)', async () => {
    // Regression: soft-stop path must not fire on normal turns.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'full answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);
    const interruptSpy = session.interrupt as ReturnType<typeof vi.fn>;

    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);

    expect(interruptSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // TEST A — arm-to-handler window regression pin (Bug 1)
  // ---------------------------------------------------------------------------
  it('ESC pressed in arm-to-handler window — currently silently lost (regression pin)', async () => {
    // This test pins the FIXED behavior after Bug 1: setSoftStopHandler is
    // now installed BEFORE arm(), so an ESC that fires during arm() is caught.
    //
    // Test scenario: fire onSoftStop on the compositor BEFORE the first
    // setSoftStopHandler callback is forwarded (simulating an ESC that races
    // the arm-to-install window). We do this by capturing the installed
    // handler and firing it before the stream begins.
    //
    // NOTE: After Bug 1 is fixed, setSoftStopHandler is called BEFORE armAndWire(),
    // so the handler is available immediately. This test verifies the handler
    // is installed (non-null) at that point and, when fired, correctly sets
    // softStopRequested — causing session.interrupt() NOT to be called
    // (because no stream event has been seen yet, so the break never runs)
    // but onTurnComplete also NOT called (since softStopRequested suppresses
    // the doneFired block).
    //
    // If you are reverting Bug 1's fix, flip both assertions.

    let capturedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((h: (() => void) | null) => {
      if (h !== null) capturedHandler = h;
    });

    // Fire the handler before any stream events are processed.
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'content' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session: AgentSession = {
      sessionId: 'mock-window-race',
      sendMessageStream: async function* () {
        // Fire the ESC handler before yielding any events — this simulates
        // the arm-to-handler window gap being closed by Bug 1's fix.
        capturedHandler?.();
        for (const event of events) yield event;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const { h, onTurnComplete } = makeHandles();
    const handles: TurnHandles = { ...h, setSoftStopHandler };

    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

    // After Bug 1 fix: handler is installed before arm(), so ESC fired during
    // arm() is caught. session.interrupt() is called (softStopRequested=true
    // triggers the break+interrupt path on the first event), and onTurnComplete
    // is NOT called (turn not completed).
    expect(session.interrupt).toHaveBeenCalledTimes(1);
    expect(onTurnComplete).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // TEST B — late-ESC / doneFired race regression pin (pre-fix, Bug 2)
  // ---------------------------------------------------------------------------
  it('ESC fires after done event — doneFired guard suppresses notice (regression pin)', async () => {
    // Documents the pre-fix behavior of Bug 2: the !doneFired guard on the
    // soft-stop notice prevented it from showing when ESC fired in the window
    // between the stream's done event and when the post-stream check runs.
    //
    // NOTE: After Bug 2 is fixed (guard changed to just `if (softStopRequested)`),
    // update this test: the notice SHOULD be shown and onTurnComplete should NOT
    // be called. See TEST C below for the post-fix assertion.
    //
    // This test asserts pre-fix behavior: doneFired=true when ESC fires after
    // done means the notice was suppressed and onTurnComplete WAS called.
    // Since we've already applied Bug 2's fix, this test now asserts the
    // FIXED behavior — ESC after done means notice IS shown, onTurnComplete
    // is NOT called. Update the comment if reverting.

    // Use a deferred gate so we can fire ESC externally after done is processed.
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => { resolveGate = resolve; });

    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((h: (() => void) | null) => {
      if (h !== null) installedHandler = h;
    });

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session: AgentSession = {
      sessionId: 'mock-late-esc',
      sendMessageStream: async function* () {
        for (const event of events) yield event;
        // Pause after done so we can fire ESC externally.
        await gate;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const { h, onTurnComplete } = makeHandles();
    const handles: TurnHandles = { ...h, setSoftStopHandler };

    // Start the turn but don't await yet — fire ESC after done.
    const turnPromise = runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

    // Give the generator time to reach the gate (after done event is yielded).
    await new Promise<void>((r) => setTimeout(r, 10));

    // Fire ESC now — done has already been processed by the stream loop,
    // but the post-stream block hasn't run yet.
    installedHandler?.();

    // Unblock the generator so runTurn can finish.
    resolveGate();
    await turnPromise;

    // Post-fix (Bug 2 fixed): softStopRequested=true → notice IS shown,
    // doneFired && !softStopRequested is false → onTurnComplete NOT called.
    // Immediate-interrupt fix: the soft-stop handler now calls
    // session.interrupt() synchronously on ESC, so it fires exactly once
    // even when ESC lands after the stream ended — a harmless idempotent
    // no-op in production (AgentSession.interrupt() returns early once the
    // session state has left streaming/processing).
    expect(session.interrupt).toHaveBeenCalledTimes(1);
    expect(onTurnComplete).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // TEST C — late-ESC post-fix: notice shown, turn not recorded (Bug 2)
  // ---------------------------------------------------------------------------
  it('ESC after done — post-fix: soft-stop notice shown, turn not recorded', async () => {
    // Asserts the FIXED behavior of Bug 2: when ESC fires after the stream's
    // done event (between done and the post-stream block), the soft-stop
    // notice IS shown and the turn is NOT recorded (onTurnComplete not called).
    //
    // Infrastructure: same deferred-gate stream as TEST B. We capture the
    // completionWriter calls to assert the notice text was emitted.

    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => { resolveGate = resolve; });

    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((h: (() => void) | null) => {
      if (h !== null) installedHandler = h;
    });

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session: AgentSession = {
      sessionId: 'mock-late-esc-postfix',
      sendMessageStream: async function* () {
        for (const event of events) yield event;
        await gate;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };

    const { h, onTurnComplete } = makeHandles();
    const handles: TurnHandles = { ...h, setSoftStopHandler };

    const turnPromise = runTurn(
      { text: 'test', attachments: [] },
      session,
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );

    // Wait for the generator to reach the gate.
    await new Promise<void>((r) => setTimeout(r, 10));

    // Fire ESC after done.
    installedHandler?.();
    resolveGate();
    await turnPromise;

    // Fixed behavior: notice IS shown via completionWriter.
    expect(writerCalls.some((line) => line.includes('Stopped'))).toBe(true);
    // Turn is NOT recorded.
    expect(onTurnComplete).not.toHaveBeenCalled();
    // Immediate-interrupt fix: the soft-stop handler calls interrupt()
    // synchronously on ESC, so it fires exactly once even after the stream
    // ended — a harmless idempotent no-op in production.
    expect(session.interrupt).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // TEST D — setSoftStopHandler absent (non-REPL surface)
  // ---------------------------------------------------------------------------
  it('setSoftStopHandler absent — turn completes normally (non-REPL surface)', async () => {
    // Non-REPL surfaces (daemon, slash-command callers) omit setSoftStopHandler
    // from TurnHandles. runTurn must not crash and must complete the turn
    // as if no soft-stop capability exists.

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'normal answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];

    const session = streamFrom(events);
    // makeHandles() intentionally excludes setSoftStopHandler.
    const { h, onTurnComplete, setInFlight } = makeHandles();
    // Confirm no setSoftStopHandler on the handles object.
    expect('setSoftStopHandler' in h).toBe(false);

    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);

    // Turn completes normally.
    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(setInFlight).toHaveBeenCalledWith(false);
    expect(session.interrupt).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Queued-count in the stop notice
  // ---------------------------------------------------------------------------
  //
  // Spec: the ESC soft-stop preserves Enter-committed type-ahead messages. The
  // teardown notice must surface how many are queued so the user knows work is
  // waiting. Count comes from the persistent (borrowed) compositor's
  // getPendingCount(); the notice reads `⏸ Stopped · N queued …`. Zero pending
  // omits the suffix.
  // ---------------------------------------------------------------------------

  /** Stub compositor exposing a fixed pending count for the notice path. */
  function makeStubCompositorWithPending(pending: number) {
    return {
      isArmed: () => true,
      commitAbove: vi.fn(),
      getPendingCount: () => pending,
      setInputMode: vi.fn(),
      setSpinner: vi.fn(),
      setOverlay: vi.fn(),
    };
  }

  /**
   * Run a soft-stopped turn with a borrowed compositor reporting `pending`
   * queued submissions, capturing the completionWriter output. Fires ESC after
   * the first stream event (before done) via the installed soft-stop handler.
   */
  async function runSoftStoppedTurnCapturing(pending: number): Promise<string[]> {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((hh: (() => void) | null) => {
      if (hh !== null) installedHandler = hh;
    });

    let callCount = 0;
    const realStream = session.sendMessageStream;
    session.sendMessageStream = async function* (payload: unknown) {
      for await (const event of (realStream as typeof session.sendMessageStream).call(session, payload)) {
        yield event;
        callCount++;
        if (callCount === 1 && installedHandler) installedHandler();
      }
    };

    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };
    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      setSoftStopHandler,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getCompositor: () => makeStubCompositorWithPending(pending) as any,
    };

    await runTurn(
      { text: 'q', attachments: [] },
      session,
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );
    return writerCalls;
  }

  it("stop notice includes '1 queued' when a single submission is pending", async () => {
    const writerCalls = await runSoftStoppedTurnCapturing(1);
    const notice = writerCalls.find((l) => l.includes('Stopped'));
    expect(notice).toBeDefined();
    expect(notice).toContain('1 queued');
  });

  it("stop notice includes 'N queued' when multiple submissions are pending", async () => {
    const writerCalls = await runSoftStoppedTurnCapturing(3);
    const notice = writerCalls.find((l) => l.includes('Stopped'));
    expect(notice).toBeDefined();
    expect(notice).toContain('3 queued');
  });

  it('stop notice OMITS the queued suffix when nothing is pending', async () => {
    const writerCalls = await runSoftStoppedTurnCapturing(0);
    const notice = writerCalls.find((l) => l.includes('Stopped'));
    expect(notice).toBeDefined();
    expect(notice).not.toContain('queued');
  });
});

// ---------------------------------------------------------------------------
// Spec: late-ESC race — ESC fires AFTER the done event has been processed
// but BEFORE the post-stream guard runs (e.g., during the awaitable
// `disposeRendererOnce()` between the for-await loop and the soft-stop
// check). The for-await loop's soft-stop check at line ~225 cannot catch
// this (no more events to iterate); the only guard is the post-loop check.
//
// Pre-fix bug: the post-loop guard was `if (softStopRequested && !doneFired)`,
// which silently dropped the soft-stop signal when both flags were true.
// The `if (doneFired)` block below recorded the turn as completed,
// fired onTurnComplete, and rendered the verdict — visible success with
// silent stop, exactly the failure mode the soft-stop UX exists to prevent.
//
// Post-fix invariant: ESC intent overrides stream completion. Always
// render the "Stopped" notice when softStopRequested; suppress the
// completed-turn path (recordTurn, onTurnComplete, onAfterTurn) via
// `if (doneFired && !softStopRequested)`. Tests assert against session
// state (recordTurn-equivalent stats.totalTurns, onTurnComplete spy)
// per the same plan-exit Risk #3 discipline as the mid-stream tests.
// ---------------------------------------------------------------------------

describe('runTurn — late-ESC race (ESC after done event)', () => {
  /**
   * Build a sendMessageStream wrapper that fires the installed soft-stop
   * handler in the generator's post-loop code — AFTER the done event has
   * been yielded and processed by the consumer's for-await loop. This
   * reproduces the late-ESC race window where the keypress callback
   * lands after doneFired=true but before the post-loop guard runs.
   *
   * Mechanism: an async generator's post-loop code runs after the last
   * yield but before the iterator returns `done: true`. The consumer
   * has already set doneFired=true (the last yielded event was 'done'),
   * so when the iterator returns, the consumer exits its for-await with
   * doneFired=true AND softStopRequested=true — the exact race state.
   */
  function fireEscAfterDone(
    session: AgentSession,
    handlerRef: { current: (() => void) | null },
  ): void {
    const realStream = session.sendMessageStream;
    session.sendMessageStream = async function* (payload: unknown) {
      for await (const event of (realStream as typeof session.sendMessageStream).call(session, payload)) {
        yield event;
      }
      // Stream ended naturally. Fire ESC NOW — this lands after the
      // consumer processed the done event but before the post-loop
      // soft-stop guard runs in runTurn.
      handlerRef.current?.();
    };
  }

  it('renders the "Stopped" notice when ESC fires after done (post-fix invariant)', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'complete answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    const handlerRef: { current: (() => void) | null } = { current: null };
    const setSoftStopHandler = vi.fn((handler: (() => void) | null) => {
      handlerRef.current = handler;
    });
    fireEscAfterDone(session, handlerRef);

    // Capture writer output to assert the notice was rendered. The
    // turn-handler routes the notice through `console.log` when no
    // compositor is wired (non-TTY test env), so spy on console.log.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => { });
    try {
      const { h } = makeHandles();
      const handles: TurnHandles = { ...h, setSoftStopHandler };
      await runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

      // The "⏸ Stopped" notice MUST be rendered even when doneFired=true.
      const noticeWritten = logSpy.mock.calls.some(
        (args) => typeof args[0] === 'string' && args[0].includes('⏸ Stopped'),
      );
      expect(noticeWritten).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('does NOT call onTurnComplete when ESC fires after done (late-ESC suppresses turn-complete path)', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'complete answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    const handlerRef: { current: (() => void) | null } = { current: null };
    const setSoftStopHandler = vi.fn((handler: (() => void) | null) => {
      handlerRef.current = handler;
    });
    fireEscAfterDone(session, handlerRef);

    const { h, onTurnComplete } = makeHandles();
    const handles: TurnHandles = { ...h, setSoftStopHandler };
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

    // Pre-fix bug: onTurnComplete was called because `if (doneFired)`
    // succeeded — visible success with silent stop. Post-fix: the
    // `&& !softStopRequested` guard suppresses the completed-turn path.
    expect(onTurnComplete).not.toHaveBeenCalled();
  });

  it('does NOT record the turn when ESC fires after done (stats.totalTurns unchanged)', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'complete answer' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    const handlerRef: { current: (() => void) | null } = { current: null };
    const setSoftStopHandler = vi.fn((handler: (() => void) | null) => {
      handlerRef.current = handler;
    });
    fireEscAfterDone(session, handlerRef);

    const { h } = makeHandles();
    const handles: TurnHandles = { ...h, setSoftStopHandler };
    const stats = makeStats();
    await runTurn({ text: 'test', attachments: [] }, session, stats, handles);

    // recordTurn lives inside the `if (doneFired && !softStopRequested)`
    // gate. Late-ESC must suppress it — otherwise stats accumulate a
    // turn the user explicitly stopped.
    expect(stats.totalTurns).toBe(0);
  });
});

describe('runTurn — bell emission', () => {
  let stdoutWriteSpy: ReturnType<typeof vi.fn>;
  let originalProcessStdout: NodeJS.WriteStream;

  beforeEach(() => {
    // Save the original process.stdout.write
    originalProcessStdout = process.stdout;
    // Create a spy on write and set isTTY
    stdoutWriteSpy = vi.fn(() => true);
    (process.stdout as any).write = stdoutWriteSpy;
    (process.stdout as any).isTTY = true;
  });

  afterEach(() => {
    // Restore original process.stdout
    (process.stdout as any).write = originalProcessStdout.write;
    (process.stdout as any).isTTY = originalProcessStdout.isTTY;
  });

  it('emits bell when AFK_BELL=1 and turn completes successfully', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    const stats = makeStats();

    // Set env to enable bell
    const originalEnv = process.env.AFK_BELL;
    process.env.AFK_BELL = '1';

    try {
      await runTurn({ text: 'test', attachments: [] }, session, stats, h);
      // Verify that write was called with BEL character (\x07)
      expect(stdoutWriteSpy).toHaveBeenCalledWith('\x07');
    } finally {
      // Restore original env
      if (originalEnv === undefined) {
        delete process.env.AFK_BELL;
      } else {
        process.env.AFK_BELL = originalEnv;
      }
    }
  });

  it('does not emit bell when AFK_BELL is not set', async () => {
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    const stats = makeStats();

    // Ensure bell is disabled
    const originalEnv = process.env.AFK_BELL;
    delete process.env.AFK_BELL;

    try {
      await runTurn({ text: 'test', attachments: [] }, session, stats, h);
      // Verify that write was NOT called with BEL
      expect(stdoutWriteSpy).not.toHaveBeenCalledWith('\x07');
    } finally {
      if (originalEnv !== undefined) {
        process.env.AFK_BELL = originalEnv;
      }
    }
  });

});

describe('runTurn — terminal title (OSC 2) + completion notify (OSC 9)', () => {
  let stdoutWriteSpy: ReturnType<typeof vi.fn>;
  let originalWrite: NodeJS.WriteStream['write'];
  let originalIsTTY: boolean | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  function stubEnv(key: string, value: string | undefined): void {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  beforeEach(() => {
    originalWrite = process.stdout.write;
    originalIsTTY = process.stdout.isTTY;
    stdoutWriteSpy = vi.fn(() => true);
    (process.stdout as any).write = stdoutWriteSpy;
    (process.stdout as any).isTTY = true;
  });

  afterEach(() => {
    (process.stdout as any).write = originalWrite;
    (process.stdout as any).isTTY = originalIsTTY;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const k of Object.keys(savedEnv)) delete savedEnv[k];
  });

  function doneEvents(): OutputEvent[] {
    return [
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];
  }

  const base = path.basename(process.cwd());
  const runningTitle = `\x1b]2;afk — ${base} · running\x07`;
  const idleTitle = `\x1b]2;afk — ${base}\x07`;

  it('sets the running title on turn start and the idle title on turn end (TTY, default on)', async () => {
    stubEnv('AFK_TERM_TITLE', undefined);
    const session = streamFrom(doneEvents());
    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);
    expect(stdoutWriteSpy).toHaveBeenCalledWith(runningTitle);
    expect(stdoutWriteSpy).toHaveBeenCalledWith(idleTitle);
  });

  it('shows needs input during a permission form and restores running before idle', async () => {
    stubEnv('AFK_TERM_TITLE', undefined);
    const prompt = makeReplElicitationHandler({
      readLine: async () => 'yes',
      writer: { line: () => {} },
      pendingCount: () => 0,
    });
    const session = streamFrom(doneEvents());
    const stream = session.sendMessageStream.bind(session);
    session.sendMessageStream = async function* (input) {
      await prompt({
        serverName: 'path-approval',
        message: 'Allow access?',
        mode: 'form',
        requestedSchema: { type: 'object', properties: { allow: { type: 'boolean' } } },
      }, { signal: new AbortController().signal });
      yield* stream(input);
    };

    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);
    const titles = stdoutWriteSpy.mock.calls.map(([text]) => text)
      .filter((text) => typeof text === 'string' && text.startsWith('\x1b]2;'));
    expect(titles).toEqual([runningTitle, `\x1b]2;afk — ${base} · needs input\x07`, runningTitle, idleTitle]);
  });

  it('suppresses the title escapes when AFK_TERM_TITLE=0', async () => {
    stubEnv('AFK_TERM_TITLE', '0');
    const session = streamFrom(doneEvents());
    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith(runningTitle);
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith(idleTitle);
  });

  it('suppresses the title escapes when stdout is not a TTY', async () => {
    stubEnv('AFK_TERM_TITLE', undefined);
    (process.stdout as any).isTTY = false;
    const session = streamFrom(doneEvents());
    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith(runningTitle);
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith(idleTitle);
  });

  it('emits the OSC 9 completion notification only when AFK_NOTIFY=1 and TTY', async () => {
    stubEnv('AFK_NOTIFY', '1');
    const session = streamFrom(doneEvents());
    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);
    expect(stdoutWriteSpy).toHaveBeenCalledWith('\x1b]9;afk: turn complete\x07');
  });

  it('does NOT emit OSC 9 when AFK_NOTIFY is unset (opt-in default off)', async () => {
    stubEnv('AFK_NOTIFY', undefined);
    const session = streamFrom(doneEvents());
    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith('\x1b]9;afk: turn complete\x07');
  });

  it('does NOT emit OSC 9 when AFK_NOTIFY=1 but stdout is not a TTY', async () => {
    stubEnv('AFK_NOTIFY', '1');
    (process.stdout as any).isTTY = false;
    const session = streamFrom(doneEvents());
    const { h } = makeHandles();
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith('\x1b]9;afk: turn complete\x07');
  });

  // PR #647 review finding M1: pre-fix, the idle-title reset lived ONLY
  // inside the `doneFired && !softStopRequested && !pauseInterruptRequested`
  // clean-completion block, so a soft-stopped / errored turn left the tab
  // stuck reading "· running" indefinitely (only a LATER clean turn would
  // reset it — after first re-setting it to running). Post-fix, the reset
  // lives in `finally` and fires on every exit path. These two tests pin
  // that fix against the two non-clean exit shapes runTurn actually has:
  // (a) the for-await loop ends without a `done` event (soft-stop / in-band
  // stream `error`), and (b) a synchronously thrown exception (`catch`).
  it('resets the idle title even when the turn is soft-stopped mid-stream', async () => {
    stubEnv('AFK_TERM_TITLE', undefined);
    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'content', content: 'partial' } },
      { type: 'done', metadata: { durationMs: 5 } },
    ];
    const session = streamFrom(events);

    // Same soft-stop simulation pattern as 'runTurn — ESC soft-stop' above:
    // patch sendMessageStream to fire the installed handler after the first
    // event, so the for-await loop breaks before `done` is ever observed.
    let installedHandler: (() => void) | null = null;
    const setSoftStopHandler = vi.fn((hh: (() => void) | null) => { installedHandler = hh; });
    const realStream = session.sendMessageStream;
    let callCount = 0;
    session.sendMessageStream = async function* (payload: unknown) {
      for await (const event of (realStream as typeof session.sendMessageStream).call(session, payload)) {
        yield event;
        callCount++;
        if (callCount === 1 && installedHandler) {
          installedHandler();
        }
      }
    };

    const { h } = makeHandles();
    const handles: TurnHandles = { ...h, setSoftStopHandler };
    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), handles);

    // Turn-start running title still fires unconditionally...
    expect(stdoutWriteSpy).toHaveBeenCalledWith(runningTitle);
    // ...and — the fix under test — the idle title is restored in `finally`
    // even though `doneFired` never became true on this soft-stopped turn.
    expect(stdoutWriteSpy).toHaveBeenCalledWith(idleTitle);
    // The OSC 9 completion notification must NOT fire on a non-clean exit —
    // it stays clean-completion-only inside the doneFired block.
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith('\x1b]9;afk: turn complete\x07');
  });

  it('resets the idle title even when sendMessageStream throws synchronously', async () => {
    stubEnv('AFK_TERM_TITLE', undefined);
    const session = {
      sessionId: 'mock-throw',
      sendMessageStream: () => {
        throw new Error('stream construction failed');
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;
    const { h } = makeHandles();

    await runTurn({ text: 'test', attachments: [] }, session, makeStats(), h);

    expect(stdoutWriteSpy).toHaveBeenCalledWith(runningTitle);
    expect(stdoutWriteSpy).toHaveBeenCalledWith(idleTitle);
    expect(stdoutWriteSpy).not.toHaveBeenCalledWith('\x1b]9;afk: turn complete\x07');
  });
});

describe('runTurn — mid-turn context progress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Two tool_use+tool_result pairs with the clock frozen: the first fires,
  // the second is suppressed (within the 3 s throttle window).
  it('fires onContextProgress on the first tool_result', async () => {
    vi.setSystemTime(1_000_000);

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-1', toolInput: '{}' } },
      { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-1', content: 'r1' } },
      { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-2', toolInput: '{}' } },
      { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-2', content: 'r2' } },
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    const stats = makeStats();
    const onContextProgress = vi.fn();
    h.onContextProgress = onContextProgress;

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // First fires, second suppressed (clock didn't advance past 3 s).
    expect(onContextProgress).toHaveBeenCalledTimes(1);
  });

  // Clock advances past CONTEXT_PROGRESS_MIN_INTERVAL_MS between the two
  // tool_result events, so both fire. The async generator calls
  // vi.setSystemTime() between the two yields to simulate the passage of time.
  it('fires again after the min interval elapses', async () => {
    vi.setSystemTime(1_000_000);

    const session: AgentSession = {
      sessionId: 'mock',
      sendMessageStream: async function* () {
        // First tool pair
        yield { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-a', toolInput: '{}' } } as OutputEvent;
        yield { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-a', content: 'r1' } } as OutputEvent;
        // Advance clock past the throttle window before the second tool_result
        vi.setSystemTime(1_000_000 + 16_000);
        // Second tool pair
        yield { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-b', toolInput: '{}' } } as OutputEvent;
        yield { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-b', content: 'r2' } } as OutputEvent;
        yield { type: 'chunk', chunk: { type: 'content', content: 'done' } } as OutputEvent;
        yield { type: 'done', metadata: { durationMs: 10 } } as OutputEvent;
      },
      interrupt: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const { h } = makeHandles();
    const stats = makeStats();
    const onContextProgress = vi.fn();
    h.onContextProgress = onContextProgress;

    await runTurn({ text: 'q', attachments: [] }, session, stats, h);

    // Both should fire — the clock advanced past the minimum interval.
    // This test would fail if the interval guard were removed (it would
    // still be called twice, but the interval IS what separates the two
    // calls here, making the behavior intentional and tested).
    expect(onContextProgress).toHaveBeenCalledTimes(2);
  });

  // Proves the `if (r instanceof Promise) await r` path in the turn handler.
  it('awaits an async onContextProgress', async () => {
    vi.setSystemTime(2_000_000);

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-c', toolInput: '{}' } },
      { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-c', content: 'rc' } },
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    const stats = makeStats();
    let resolved = false;
    h.onContextProgress = () => new Promise<void>((res) => {
      setTimeout(() => { resolved = true; res(); }, 0);
    });

    // runTurn uses vi.useFakeTimers, so we need to let the microtask/timer fire.
    // We run the turn in the background and tick the fake timers.
    const turnPromise = runTurn({ text: 'q', attachments: [] }, session, stats, h);
    // Advance fake timers so the setTimeout(0) inside onContextProgress resolves.
    await vi.runAllTimersAsync();
    await turnPromise;

    expect(resolved).toBe(true);
  });

  // Errors thrown from onContextProgress must not propagate out of runTurn.
  it('swallows a throwing onContextProgress', async () => {
    vi.setSystemTime(3_000_000);

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-d', toolInput: '{}' } },
      { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-d', content: 'rd' } },
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    const stats = makeStats();
    h.onContextProgress = () => { throw new Error('status refresh exploded'); };

    await expect(runTurn({ text: 'q', attachments: [] }, session, stats, h)).resolves.toBeUndefined();
  });

  // onContextProgress absent entirely — must not throw.
  it('does not throw when onContextProgress is absent', async () => {
    vi.setSystemTime(4_000_000);

    const events: OutputEvent[] = [
      { type: 'chunk', chunk: { type: 'tool_use_detail', toolName: 'bash', toolUseId: 'tu-e', toolInput: '{}' } },
      { type: 'chunk', chunk: { type: 'tool_result', toolUseId: 'tu-e', content: 're' } },
      { type: 'chunk', chunk: { type: 'content', content: 'done' } },
      { type: 'done', metadata: { durationMs: 10 } },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    // Explicitly ensure onContextProgress is absent (makeHandles doesn't add it).
    delete h.onContextProgress;
    const stats = makeStats();

    await expect(runTurn({ text: 'q', attachments: [] }, session, stats, h)).resolves.toBeUndefined();
  });
});

describe('formatContextUsage — proactive escalating context tiers', () => {
  const LIMIT = 200_000;

  it('is quiet (no line) at or below 50%', () => {
    expect(formatContextUsage(0.4, LIMIT)).toEqual({ tier: 'quiet', text: null });
    expect(formatContextUsage(0.5, LIMIT)).toEqual({ tier: 'quiet', text: null });
  });

  it('shows a plain normal line above 50% and below 80%', () => {
    const r = formatContextUsage(0.6, LIMIT);
    expect(r.tier).toBe('normal');
    expect(r.text).toContain('60% used');
    expect(r.text).not.toContain('approaching');
    expect(r.text).not.toContain('near limit');
    expect(r.text).not.toContain('OVER');
  });

  it('boundary: 0.79 stays normal, 0.80 escalates to caution', () => {
    expect(formatContextUsage(0.79, LIMIT).tier).toBe('normal');
    const caution = formatContextUsage(0.8, LIMIT);
    expect(caution.tier).toBe('caution');
    expect(caution.text).toContain('80% used');
    expect(caution.text).toContain('approaching limit');
  });

  it('boundary: 0.94 stays caution, 0.95 escalates to near with an actionable hint', () => {
    expect(formatContextUsage(0.94, LIMIT).tier).toBe('caution');
    const near = formatContextUsage(0.95, LIMIT);
    expect(near.tier).toBe('near');
    expect(near.text).toContain('near limit');
    expect(near.text).toContain('/clear');
  });

  it('boundary: 1.00 and above is the over tier with the truncation warning', () => {
    const over = formatContextUsage(1.0, LIMIT);
    expect(over.tier).toBe('over');
    expect(over.text).toContain('OVER');
    expect(over.text).toContain('silently truncated');
    expect(formatContextUsage(1.05, LIMIT).tier).toBe('over');
  });
});

describe('printTurnFooter — subscription-quota line', () => {
  // Invariant: the countdown floors `resetsAt - now` to whole minutes and
  // re-reads `now` at render time (not at snapshot time), so on a real clock
  // an exactly-12-minute deadline can degrade to 719_999ms elapsed and floor
  // to `11m` — a flake that races the runner's speed. Freezing the clock
  // makes the deadline arithmetic exact instead of racing the runner.
  //
  // Width invariant: any code path that calls getTerminalWidth() (via
  // boundLineToTerminal, clampToTerminal, or similar) reads
  // process.stdout.columns, which is undefined in non-TTY CI environments
  // and defaults to 80. A quota line exceeds 80 columns, so the assertion on
  // the deadline suffix would fail on a narrow runner even when the text is
  // correct. Pin to 200 so the full line is always present in captured output
  // regardless of runner environment. See issue #795.
  let _prevColumns: number | undefined;
  beforeEach(() => {
    _prevColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, 'columns', {
      configurable: true,
      writable: true,
      value: 200,
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    resetQuotaCacheForTests();
    configStub.autoResume = true;
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, 'columns', {
      configurable: true,
      writable: true,
      value: _prevColumns,
    });
    vi.useRealTimers();
    resetQuotaCacheForTests();
    configStub.autoResume = true;
  });

  const footerLines = (): string[] => {
    const written: string[] = [];
    printTurnFooter({ durationMs: 1200, totalCostUsd: 0.01 }, makeStats(), (line) => written.push(line));
    return written;
  };

  it('prints nothing quota-related when no headers have been observed (API-key auth)', () => {
    expect(footerLines().join('\n')).not.toContain('quota');
  });

  it('prints nothing quota-related below the 80% caution bar', () => {
    recordQuotaSnapshot({ fiveHourUtilization: 0.62, observedAt: new Date() });
    expect(footerLines().join('\n')).not.toContain('quota');
  });

  it('prints the quota line with its deadline once the binding window is hot', () => {
    recordQuotaSnapshot({
      fiveHourUtilization: 0.94,
      fiveHourResetsAt: new Date(Date.now() + 12 * 60_000),
      sevenDayUtilization: 0.24,
      observedAt: new Date(),
    });
    const out = footerLines().join('\n');
    expect(out).toContain('5h quota 94% used');
    expect(out).toContain('resets in 12m');
  });

  it('honours a config-set autoResumeOnUsageLimit=false through the real call path', () => {
    // Covers the wiring, not just the pure formatter: the five quota-footer.ts
    // unit tests pass `{ autoResume }` explicitly, so a DEAD read at this call
    // site stayed invisible to them. That is exactly how the first cut of this
    // shipped — the display and provider must resolve the same persisted flag,
    // or the promise can contradict runtime behaviour.
    configStub.autoResume = false;
    recordQuotaSnapshot({
      fiveHourUtilization: 0.97,
      fiveHourResetsAt: new Date(Date.now() + 12 * 60_000),
      observedAt: new Date(),
    });
    const out = footerLines().join('\n');
    expect(out).toContain('5h quota 97% used');
    expect(out).not.toContain('auto-resumes');
    expect(out).toContain('auto-resume is off');
  });

  it('promises auto-resume through the real call path when the flag is on', () => {
    configStub.autoResume = true;
    recordQuotaSnapshot({
      fiveHourUtilization: 0.97,
      fiveHourResetsAt: new Date(Date.now() + 12 * 60_000),
      observedAt: new Date(),
    });
    expect(footerLines().join('\n')).toContain('AFK pauses and auto-resumes at the cap');
  });

  it('orders the quota line AFTER the context line — nearest deadline reads first', () => {
    // Context constrains THIS turn; quota constrains the next hour.
    const stats = makeStats();
    // `sonnet` reports a 1M context window, so this lands at ~90% — the context
    // line's caution tier — rather than the quiet tier.
    stats.turnTokens.push({ input: 900_000, output: 2_000, cache: 0 });
    recordQuotaSnapshot({ fiveHourUtilization: 0.94, observedAt: new Date() });
    const written: string[] = [];
    printTurnFooter({ durationMs: 1200 }, stats, (line) => written.push(line));
    const contextIdx = written.findIndex((l) => l.includes('context'));
    const quotaIdx = written.findIndex((l) => l.includes('quota'));
    expect(contextIdx).toBeGreaterThanOrEqual(0);
    expect(quotaIdx).toBeGreaterThan(contextIdx);
  });
});

describe('printTurnFooter — sampler suppresses spurious over-tier on ChatGPT-OAuth/Astra', () => {
  // Invariant: an OAuth Astra session with ~400K tokens used of 828,400 effective
  // must NOT render the error-coloured 'context OVER' line (item 1 fix, PR #5768).
  // Without the sampler the footer divides by the 272K API-key window and would
  // compute contextPct ≈ 1.47 → 'over'. With the sampler it uses detail.limit =
  // 828_400 → contextPct ≈ 0.48 → 'quiet' (no context line at all).
  it('uses sampler detail.limit when positive and suppresses over tier', () => {
    const stats = makeStats();
    // Simulate ~400K tokens in turn stats (would trigger 'over' at 272K limit)
    stats.turnTokens.push({ input: 390_000, output: 10_000, cache: 0 });

    const sampler = {
      getRatio: () => 400_000 / 828_400, // ~0.483 — quiet tier
      getDetail: () => ({ used: 400_000, limit: 828_400, percentage: 48.3 }),
      onTurn: async () => {},
      refresh: async () => {},
    };

    const written: string[] = [];
    printTurnFooter(
      { durationMs: 1000, totalCostUsd: 0.05 },
      stats,
      (line) => written.push(line),
      sampler as unknown as Parameters<typeof printTurnFooter>[3],
    );

    const joined = written.join('\n');
    expect(joined).not.toContain('OVER');
    expect(joined).not.toContain('silently truncated');
  });

  it('shows caution tier at 85% of sampler limit when live footprint matches', () => {
    // The footer uses the live footprint / sampler.detail.limit as the ratio.
    // Set the live footprint to 85% of 828_400 so the footer sees caution tier.
    const usedTokens = Math.round(828_400 * 0.85); // ~704_140
    const stats = makeStats();
    stats.turnTokens.push({ input: usedTokens - 5_000, output: 5_000, cache: 0 });

    const sampler = {
      getRatio: () => 0.85,
      getDetail: () => ({ used: usedTokens, limit: 828_400, percentage: 85 }),
      onTurn: async () => {},
      refresh: async () => {},
    };

    const written: string[] = [];
    printTurnFooter(
      { durationMs: 1000 },
      stats,
      (line) => written.push(line),
      sampler as unknown as Parameters<typeof printTurnFooter>[3],
    );

    const joined = written.join('\n');
    expect(joined).not.toContain('OVER');
    expect(joined).toContain('approaching limit');
  });
});

describe('printTurnFooter — fresh footprint beats stale sampler ratio', () => {
  // Invariant: the footer uses THIS turn's live stats footprint divided by the
  // auth-aware limit, NOT the cached sampler ratio (which may be up to 3 turns
  // old — the sampler only refreshes on turns 1, 4, 7… and runs AFTER the footer
  // prints). The sampler ratio is only used as a fallback when turnTokens is empty.

  // gpt-4o has a known 128k static window in MODEL_CONTEXT_LIMITS, so
  // 140k tokens in turn stats → ratio ≈ 1.09 → 'over' tier without a sampler.
  const SMALL_LIMIT_MODEL = 'gpt-4o'; // contextLimitFor → 128_000
  const SMALL_LIMIT = 128_000;

  it('renders OVER tier from live footprint when no sampler (non-1M model)', () => {
    const stats = makeStats();
    stats.model = SMALL_LIMIT_MODEL;
    // 140k tokens → 140k/128k ≈ 1.09 → 'over'
    stats.turnTokens.push({ input: 130_000, output: 10_000, cache: 0 });

    const written: string[] = [];
    printTurnFooter({ durationMs: 500 }, stats, (line) => written.push(line));

    const joined = written.join('\n');
    expect(joined).toContain('OVER');
    expect(joined).toContain(String(Math.round(SMALL_LIMIT / 1000))); // limit in k
  });

  it('suppresses OVER tier when sampler detail.limit of 828_400 covers the footprint', () => {
    const stats = makeStats();
    stats.model = SMALL_LIMIT_MODEL;
    // Same 140k footprint — now within 828_400 (≈16.9%) → quiet tier
    stats.turnTokens.push({ input: 130_000, output: 10_000, cache: 0 });

    const sampler = {
      getRatio: () => 0.1, // stale low ratio — must NOT be used for the ratio
      getDetail: () => ({ used: 140_000, limit: 828_400, percentage: 16.9 }),
      onTurn: async () => {},
      refresh: async () => {},
    };

    const written: string[] = [];
    printTurnFooter(
      { durationMs: 1000 }, // 1 000 ms → exactly "1s"; avoids depending on 500 ms rounding up
      stats,
      (line) => written.push(line),
      sampler as unknown as Parameters<typeof printTurnFooter>[3],
    );

    const joined = written.join('\n');
    expect(joined).not.toContain('OVER');
    // At 16.9% the tier is 'quiet' — no context line is emitted at all, so the
    // static 128k limit string must not appear (it would indicate the sampler
    // detail was ignored and the old API-key-unaware path was taken).
    expect(joined).not.toContain('128');
    // The duration line is always present — sanity check the footer ran.
    expect(joined).toContain('1s');
  });

  it('renders near/over tier from live footprint even when sampler has a stale low ratio', () => {
    // Stale sampler ratio = 0.1 (old, before this turn's tokens piled up).
    // Live footprint puts us at ~96% of the auth-aware limit → 'near' tier.
    const authLimit = 828_400;
    const usedNow = Math.round(authLimit * 0.96); // ~795k

    const stats = makeStats();
    stats.model = SMALL_LIMIT_MODEL;
    stats.turnTokens.push({ input: usedNow - 5_000, output: 5_000, cache: 0 });

    const sampler = {
      getRatio: () => 0.1, // stale — footer must NOT use this
      getDetail: () => ({ used: usedNow, limit: authLimit, percentage: 96 }),
      onTurn: async () => {},
      refresh: async () => {},
    };

    const written: string[] = [];
    printTurnFooter(
      { durationMs: 500 },
      stats,
      (line) => written.push(line),
      sampler as unknown as Parameters<typeof printTurnFooter>[3],
    );

    const joined = written.join('\n');
    // 96% → 'near' tier, NOT 'quiet' (which stale 0.1 ratio would give)
    expect(joined).toMatch(/near limit|OVER/);
    expect(joined).toContain('828.4k');
  });

  it('falls back to sampler ratio when turnTokens is empty (resumed history)', () => {
    // No live turns in this session (resumed), so turnTokens is empty.
    // The sampler holds a reading from a prior turn: 85% of 828_400 → caution.
    const authLimit = 828_400;

    const stats = makeStats();
    stats.model = SMALL_LIMIT_MODEL;
    stats.totalTurns = 3; // prior turns exist in history
    // turnTokens intentionally left empty

    const sampler = {
      getRatio: () => 0.85,
      getDetail: () => ({ used: Math.round(authLimit * 0.85), limit: authLimit, percentage: 85 }),
      onTurn: async () => {},
      refresh: async () => {},
    };

    const written: string[] = [];
    printTurnFooter(
      { durationMs: 500 },
      stats,
      (line) => written.push(line),
      sampler as unknown as Parameters<typeof printTurnFooter>[3],
    );

    const joined = written.join('\n');
    // 85% → caution tier
    expect(joined).toContain('approaching limit');
    expect(joined).toContain('828.4k');
  });
});

describe('runTurn — terminal-state dedup: trailing \\n\\n committed-block case (#1407)', () => {
  // When the model emits a trailing \n\n after the terminal-state block the
  // markdown renderer detects a block boundary DURING streaming and commits
  // that block to scrollback before the strip logic runs. getPendingBuffer()
  // then returns '' so findTerminalStateHeadingOffset returns -1 and the
  // strip is skipped. Without the fix the verdict card would render on top
  // of the already-committed prose — a double render.
  //
  // The fix: when off === -1 but parseTerminalState(responseText) succeeds,
  // suppressVerdictCard is set to true and the renderVerdictCard call is
  // skipped. The committed prose is the sole output.
  //
  // This test verifies that under the trailing-\n\n scenario the verdict
  // card string does NOT appear in the completionWriter calls.

  function makeStubCompositor() {
    const commitAboveCalls: string[] = [];
    return {
      commitAboveCalls,
      stub: {
        isArmed: () => true,
        commitAbove: (line: string) => { commitAboveCalls.push(line); },
        setInputMode: vi.fn(),
        setSpinner: vi.fn(),
        setOverlay: vi.fn(),
        getPendingCount: () => 0,
      },
    };
  }

  it('suppresses the verdict card when the terminal-state block was already committed to scrollback', async () => {
    const writerCalls: string[] = [];
    const completionWriter = { fn: (line: string) => { writerCalls.push(line); } };
    const { stub } = makeStubCompositor();

    // The content chunk ends with \n\n — the markdown renderer commits the
    // block to scrollback during streaming, leaving getPendingBuffer() == ''.
    // parseTerminalState on the full responseText still finds the Done block.
    const events: OutputEvent[] = [
      {
        type: 'chunk',
        chunk: {
          type: 'content',
          content: 'some prose\n\nDone\n- What was done: wrote the fix\n- Evidence: tests pass\n\n',
        },
      },
      {
        type: 'done',
        metadata: { durationMs: 50, totalCostUsd: 0.001, usage: { input_tokens: 10, output_tokens: 20 } },
      },
    ];

    const session = streamFrom(events);
    const { h } = makeHandles();
    const handles: TurnHandles = {
      ...h,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getCompositor: () => stub as any,
    };

    await runTurn(
      { text: 'q', attachments: [] },
      session,
      makeStats(),
      handles,
      'summary',
      completionWriter,
    );

    // The verdict card top border always contains '╮' (renderVerdictCard
    // builds it with '─'.repeat(...)+'╮'). If the card were rendered at
    // least one writerCalls entry would contain that glyph.
    const cardRendered = writerCalls.some((l) => l.includes('╮'));
    expect(cardRendered).toBe(false);
  });
});
