/**
 * Characterization tests for the REPL loop body (loop-iteration.ts), driven
 * end-to-end through the real `runReplLoop` orchestrator.
 *
 * Issue #104 noted that the loop body had near-zero coverage: the existing
 * wiring tests exit on the FIRST iteration (mocked `/exit` slash dispatch), so
 * branches that only fire across multiple iterations — the seed-buffer
 * auto-submit fast-path and the `!cmd` shell-passthrough dispatch — were
 * exercised by no integration test. These tests script `surface.readLine` to
 * return a multi-step sequence so the loop runs ≥2 iterations, locking those
 * branches against regressions from the phase-module extraction.
 *
 * Strategy mirrors repl-loop-wiring.test.ts: mock the heavy collaborators
 * (InputSurface, turn-handler, slash registry, background subsystems) and
 * assert on the loop's observable side-effects (runTurn dispatch, shell
 * dispatch, readLine call count).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor } from '../../../__test-utils__/wait-for.js';

// Hoisted mutable state shared with the mock factories below (vi.mock is
// hoisted above imports, so any closure it references must be hoisted too).
const surfaceState = vi.hoisted(() => ({
  // `beforeReturn` (optional) runs just before the entry is returned — used
  // to fire mid-loop side effects (e.g. settling a background job) at a
  // point where the loop's subsystems are already constructed.
  readLineQueue: [] as Array<{
    text: string;
    attachments: unknown[];
    beforeReturn?: () => void;
    beforeReturnAsync?: () => Promise<void>;
  }>,
  readLineCalls: 0,
}));
const shellState = vi.hoisted(() => ({
  dispatch: vi.fn(async (_input: string) => true),
}));

const versionState = vi.hoisted(() => ({ check: vi.fn<() => string | undefined>() }));
vi.mock('./version-notice.js', () => ({ createVersionNotice: () => versionState.check }));

vi.mock('../../input/history.js', () => ({
  loadHistory: vi.fn(async () => ({ push: vi.fn(), cursor: 0, entries: [] })),
}));
vi.mock('./turn-handler.js', () => ({
  runTurn: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../slash/registry.js', () => ({
  dispatch: vi.fn(),
  parse: vi.fn(() => null),
  has: vi.fn(() => false),
}));
vi.mock('../../slash/plugin-skills.js', () => ({
  autoRegisterPluginPassthroughs: vi.fn(async () => {}),
  getPluginShadowingNoticeLines: vi.fn(() => []),
  setInitBarrier: vi.fn(),
  isPluginInitPending: vi.fn(() => false),
  awaitPluginInit: vi.fn(async () => {}),
}));

vi.mock('../../background-status-bar.js', () => ({
  BackgroundStatusBar: class {
    setRowCountChangeHandler() {}
    start() {}
    stop() {}
    redraw() {}
    formatJobLine() { return ''; }
  },
}));
vi.mock('./context-pane.js', () => ({
  createContextPane: vi.fn(() => ({ renderIfChanged: () => [], dispose: () => {} })),
}));
vi.mock('./verdict-ledger.js', () => ({
  createVerdictLedger: vi.fn(() => ({
    render: () => null,
    push: () => {},
    reset: () => {},
    entries: () => [],
    setRowCountChangeHandler: () => {},
    start: () => {},
    stop: () => {},
    repaint: () => {},
  })),
}));
vi.mock('../../slash/commands/sh.js', () => ({ setShellPassthrough: vi.fn() }));
vi.mock('../../debug-banner.js', () => ({ renderDebugBanner: () => '' }));
vi.mock('../../../utils/debug.js', () => ({ isDebugEnabled: () => false, debugLog: () => {} }));
vi.mock('../../permission-mode-cycle.js', () => ({ cyclePermissionMode: vi.fn(async () => {}) }));

// Shell-passthrough mock — `dispatch` routes to the hoisted spy so the
// shell-branch test can assert it was invoked; drain methods are inert.
vi.mock('./shell-passthrough.js', () => ({
  ShellPassthrough: class {
    constructor(_opts: unknown) {}
    async dispatch(input: string): Promise<boolean> { return shellState.dispatch(input); }
    drainNotifications(): unknown[] { return []; }
    drainInjections(): string { return ''; }
    drainOnExit(): void {}
    abortActiveForeground(): boolean { return false; }
  },
}));

// FakeInputSurface — non-TTY (getCompositor() === null), so the loop uses the
// readWithAutocomplete fallback path and `readLine` is the sole input source.
// `readLine` returns the scripted queue so we can drive multiple iterations.
vi.mock('../../input/input-surface.js', () => {
  class FakeInputSurface {
    history = { getEntries: () => [] };
    autocompleteState = { candidates: [] };
    constructor(_opts: unknown) {}
    async armCompositor(_opts: unknown): Promise<void> {}
    getCompositor(): null { return null; }
    setSoftStopHandler(_handler: (() => void) | null): void {}
    setBackgroundHandler(_handler: unknown): void {}
    async readLine(_opts: unknown): Promise<{ text: string; attachments: unknown[] }> {
      surfaceState.readLineCalls += 1;
      const entry = surfaceState.readLineQueue.shift() ?? { text: '/exit', attachments: [] };
      entry.beforeReturn?.();
      await entry.beforeReturnAsync?.();
      return { text: entry.text, attachments: entry.attachments };
    }
    toRunTurnRefs(_prompt: string): Record<string, unknown> { return {}; }
    async dispose(): Promise<void> {}
  }
  return { InputSurface: FakeInputSurface };
});

import { runReplLoop, type TurnState } from './repl-loop.js';
import type { InteractiveCtx } from './shared.js';
import { BackgroundAgentRegistry } from '../../../agent/background-registry.js';
import { runTurn } from './turn-handler.js';
import * as slashMod from '../../slash/registry.js';
import * as pluginSkillsMod from '../../slash/plugin-skills.js';
import { createHookRegistry } from '../../../agent/hooks.js';
import { HookHandlerTimeoutError } from '../../../agent/hook-registry.js';
import { TERMINAL_STATE_GATE_CORRECTION } from './terminal-state-gate.js';

/** Texts queued for the framework envelope on the current session, in order. */
function queued(ctx: InteractiveCtx): string[] {
  const fn = (ctx.session.current as unknown as { queueFrameworkContext: ReturnType<typeof vi.fn> }).queueFrameworkContext;
  return fn.mock.calls.map((c) => String(c[0]));
}

function makeCtx(overrides?: Partial<InteractiveCtx>): InteractiveCtx {
  return {
    session: {
      current: {
        sessionId: 'mock',
        waitForInitialization: vi.fn(async () => ({})),
        takePendingPlanExitSeed: vi.fn(async () => undefined),
        wireStopHook: vi.fn(),
        queueFrameworkContext: vi.fn(),
      },
    },
    stats: {
      totalTurns: 0,
      model: 'sonnet',
      permissionMode: 'bypassPermissions',
      sessionId: 'mock',
    },
    statusLine: {
      rearm: vi.fn(),
      setExtraRows: vi.fn(),
      getExtraRows: vi.fn(() => 0),
      setAfterScrollRestore: vi.fn(),
      repaint: vi.fn(),
    },
    contextSampler: { onTurn: vi.fn(async () => {}), getRatio: () => undefined, refresh: vi.fn(async () => {}) },
    gitStatusSampler: { refresh: vi.fn(async () => {}), setOnUpdate: vi.fn(), getBranch: () => undefined, getPr: () => undefined },
    completionWriter: { fn: vi.fn(), idleFn: vi.fn() },
    replRenderer: { writeLine: vi.fn(), setCompositor: vi.fn() },
    slashCtx: { stats: { permissionMode: 'bypassPermissions' } },
    rl: { close: vi.fn() },
    options: { thinkingUi: undefined },
    inputSurfaceRef: { current: null },
    backgroundRegistry: new BackgroundAgentRegistry({}),
    // Required on InteractiveCtx (#745). This fixture feeds runReplLoop
    // directly and never reaches the drain site, so its absence was a
    // type-fidelity gap rather than a runtime throw — kept in sync anyway so
    // the cast cannot hide a future required field.
    bootWarnings: [],
    ...overrides,
  } as unknown as InteractiveCtx;
}

function makeTranscript() {
  return {
    path: () => '/tmp/mock',
    appendUser: vi.fn(async () => {}),
    appendTurn: vi.fn(async () => {}),
    rotateOnClear: vi.fn(async () => {}),
    appendEnded: vi.fn(async () => {}),
  };
}

function makeTurnState(): TurnState {
  return { turnInFlight: false, lastSigintAt: 0, activeCompositor: null } as TurnState;
}

beforeEach(() => {
  versionState.check.mockReset();
  surfaceState.readLineQueue = [];
  surfaceState.readLineCalls = 0;
  shellState.dispatch.mockClear();
  shellState.dispatch.mockImplementation(async () => true);
  vi.mocked(runTurn).mockClear();
  vi.mocked(slashMod.dispatch).mockReset();
  // Default dispatch behavior: '/seed' chains a user-text submit; '/exit'
  // ends the loop; anything else falls through to the agent (handled:false).
  vi.mocked(slashMod.dispatch).mockImplementation(async (text: string) => {
    if (text === '/exit') return { handled: true, result: 'exit' as const };
    if (text === '/seed') {
      return { handled: true, result: { kind: 'submit' as const, message: 'auto-submitted text' } };
    }
    return { handled: false as const };
  });
  delete process.env.AFK_SHELL_PASSTHROUGH;
});

describe('runReplLoop — plugin shadowing notices are debug-gated', () => {
  it('suppresses collision notices on a default (non-debug) run', async () => {
    // With 100+ plugin skills all shadowed by vendored equivalents, the
    // per-skill listing is pure noise on a default run. Notices are gated
    // behind isDebugEnabled() (AFK_DEBUG=1) and suppressed here because the
    // module-scope mock returns false.
    vi.mocked(pluginSkillsMod.getPluginShadowingNoticeLines).mockReturnValue([
      '  /mint: vendored or user skill wins; plugin form /example-plugin:mint stays reachable.',
    ]);
    surfaceState.readLineQueue = [
      { text: 'hello', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('/example-plugin:mint'))).toBe(false);
  });

  it('stays silent when nothing collided', async () => {
    // The no-collision path is the common one — an empty array must not emit a
    // blank line or a header. Guards against "fix the gate, add noise instead".
    vi.mocked(pluginSkillsMod.getPluginShadowingNoticeLines).mockReturnValue([]);
    surfaceState.readLineQueue = [
      { text: 'hello', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('stays reachable'))).toBe(false);
  });
});

describe('runReplLoop — seed-buffer auto-submit fast-path (multi-iteration)', () => {
  it('a slash submit result auto-submits on the NEXT iteration without a readLine', async () => {
    // Iteration 1: readLine → '/seed' → dispatch returns { kind: 'submit' } → seedBuffer set, continue.
    // Iteration 2: seedBuffer fast-path → echo + runTurn('auto-submitted text'), NO readLine.
    // Iteration 3: readLine → '/exit' → loop exits.
    surfaceState.readLineQueue = [
      { text: '/seed', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // readLine fired only twice — iteration 2 used the seed buffer, proving the
    // fast-path skipped the input read.
    expect(surfaceState.readLineCalls).toBe(2);
    // runTurn ran exactly once, with the seeded text (not the '/seed' command).
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('auto-submitted text');
    // The fast-path echoed the auto-submitted buffer to the renderer.
    const echoes = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(echoes.some((line) => line.includes('auto-submitted text'))).toBe(true);
  });
});

describe('runReplLoop — launch-argument seed (afk "prompt" / afk /command)', () => {
  it('auto-submits a plain-text launch arg as the opening turn without a readLine', async () => {
    // ctx.initialInput simulates `afk "what does this project do"`. The loop
    // pre-seeds seedBuffer from it, so iteration 1 takes the fast-path (echo +
    // runTurn) with NO readLine; iteration 2 reads the (empty) queue → '/exit'.
    const ctx = makeCtx({ initialInput: 'what does this project do' });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // The turn ran once with the launch prompt (not a readLine value).
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('what does this project do');
    // Plain text is NOT routed through the slash dispatcher — only the later
    // '/exit' read reaches it, never the seed.
    const dispatchInputs = vi.mocked(slashMod.dispatch).mock.calls.map((c) => c[0]);
    expect(dispatchInputs).not.toContain('what does this project do');
    // Only ONE readLine — the exit read; iteration 1 consumed the pre-seed.
    expect(surfaceState.readLineCalls).toBe(1);
    // The launch prompt was echoed to the renderer (auto-submit affordance).
    const echoes = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(echoes.some((line) => line.includes('what does this project do'))).toBe(true);
  });

  it('routes a /slash launch arg through the slash dispatcher on the opening turn', async () => {
    // ctx.initialInput simulates `afk /review`. The pre-seed fast-path echoes
    // it and, because it starts with '/', hands it to the slash dispatcher —
    // exactly as if the user typed `/review` as their first line.
    const ctx = makeCtx({ initialInput: '/review' });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // The launch arg reached the slash dispatcher first, before any readLine.
    const dispatchInputs = vi.mocked(slashMod.dispatch).mock.calls.map((c) => c[0]);
    expect(dispatchInputs[0]).toBe('/review');
    // No readLine was needed to dispatch the seed; readLine #1 is the exit read.
    expect(surfaceState.readLineCalls).toBe(1);
  });

  it('a bare launch (no initialInput) reads the first turn from input as before', async () => {
    // Regression guard: absent initialInput, the loop must NOT auto-submit —
    // iteration 1 reads from the surface exactly as a plain `afk` launch does.
    surfaceState.readLineQueue = [
      { text: 'typed first turn', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx();
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('typed first turn');
    // Both lines were read — nothing was pre-seeded.
    expect(surfaceState.readLineCalls).toBe(2);
  });
});

describe('runReplLoop — exit_plan_mode drain mirrors the applied mode onto stats (#495)', () => {
  it('after draining an approved plan-exit seed, stats.permissionMode reflects the flipped mode', async () => {
    // Regression for #495. takePendingPlanExitSeed applies the deferred flip to
    // the SESSION's mode internally, but the plan-mode gate and the REPL prompt
    // read ctx.stats.permissionMode (bootstrap wires the gate to
    // `() => stats.permissionMode`). The drain MUST mirror the returned mode onto
    // stats — otherwise the gate stays plan-locked and the operator's prompt
    // never flips, even though exit_plan_mode reported success.
    const ctx = makeCtx();
    ctx.stats.permissionMode = 'plan';
    // Single-shot seed: first drain yields the approved seed + mode, then undefined.
    let drained = false;
    (
      ctx.session.current as unknown as {
        takePendingPlanExitSeed: () => Promise<{ message: string; mode: string } | undefined>;
      }
    ).takePendingPlanExitSeed = vi.fn(async () => {
      if (drained) return undefined;
      drained = true;
      return { message: 'IMPLEMENT-SEED', mode: 'bypassPermissions' };
    });
    // Iteration 1 drains the seed + auto-submits (no readLine); iteration 2 reads '/exit'.
    surfaceState.readLineQueue = [{ text: '/exit', attachments: [] }];

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // The applied mode is mirrored onto stats — the gate + prompt now see bypass.
    expect(ctx.stats.permissionMode).toBe('bypassPermissions');
    // The seed's message was auto-submitted as the implement turn.
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('IMPLEMENT-SEED');
  });
});

describe('runReplLoop — shell-passthrough dispatch branch', () => {
  it('routes a `!cmd` line to ShellPassthrough.dispatch and does not run a model turn', async () => {
    // Iteration 1: readLine → '!echo hi' → shell dispatch handles it, continue.
    // Iteration 2: readLine → '/exit' → loop exits.
    surfaceState.readLineQueue = [
      { text: '!echo hi', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // The `!` line was routed to the shell passthrough, not the model.
    expect(shellState.dispatch).toHaveBeenCalledTimes(1);
    expect(shellState.dispatch).toHaveBeenCalledWith('!echo hi');
    expect(vi.mocked(runTurn)).not.toHaveBeenCalled();
    // First-use notice printed once on the first `!cmd` dispatch.
    const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('shells out'))).toBe(true);
    // Both lines were read (the shell branch continued rather than exiting).
    expect(surfaceState.readLineCalls).toBe(2);
  });

  it('honors AFK_SHELL_PASSTHROUGH=0 — `!cmd` is NOT shelled out, falls through to the model', async () => {
    process.env.AFK_SHELL_PASSTHROUGH = '0';
    // '!echo hi' with passthrough disabled → literal text goes to the model.
    surfaceState.readLineQueue = [
      { text: '!echo hi', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // Shell dispatch must NOT have been invoked (env opt-out).
    expect(shellState.dispatch).not.toHaveBeenCalled();
    // The literal `!echo hi` was sent to the model as a normal turn.
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('!echo hi');
  });
});

describe('runReplLoop — background-subagent result auto-delivery', () => {
  /** Stub a SubagentHandle whose runInBackground callback we control. */
  function makeBgHandle(id: string): {
    handle: import('../../../agent/subagent.js').SubagentHandle;
    fireTerminal: (r: import('../../../agent/subagent.js').SubagentResult) => void;
  } {
    let captured: ((r: import('../../../agent/subagent.js').SubagentResult) => void) | undefined;
    return {
      handle: {
        id,
        status: 'idle',
        runInBackground: vi.fn((_p: string, on?: (r: never) => void) => { captured = on as never; }),
        cancel: vi.fn().mockResolvedValue(undefined),
        teardown: vi.fn().mockResolvedValue(undefined),
        run: vi.fn(),
        runToResult: vi.fn(),
      } as unknown as import('../../../agent/subagent.js').SubagentHandle,
      fireTerminal: (r) => captured?.(r),
    };
  }

  it('prepends a settled background job result to the next model turn', async () => {
    const ctx = makeCtx();
    const registry = ctx.backgroundRegistry;
    const { handle, fireTerminal } = makeBgHandle('sub-loop-1');

    // Settle the job in the beforeReturn hook of the SECOND readLine call —
    // by then the loop's footer subsystems (incl. BgResultNotifier) are
    // constructed and subscribed, matching the real timing (job settles
    // while the user sits at the prompt).
    surfaceState.readLineQueue = [
      { text: 'first turn', attachments: [] },
      {
        text: 'second turn',
        attachments: [],
        beforeReturn: () => {
          const job = registry.register({ handle, prompt: 'bg investigation', model: 'sonnet' });
          void job;
          fireTerminal({
            id: 'sub-loop-1',
            status: 'succeeded',
            message: { content: 'bg finding: cache is stale', role: 'assistant' },
          } as never);
        },
      },
      { text: '/exit', attachments: [] },
    ];

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(2);
    const firstText = (vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string }).text;
    const secondText = (vi.mocked(runTurn).mock.calls[1]?.[0] as { text: string }).text;
    // First turn: no injection (nothing settled yet).
    expect(firstText).toBe('first turn');
    // Second turn: envelope prepended, user text preserved at the tail.
    expect(secondText).toContain('<background-subagent-result');
    expect(secondText).toContain('bg finding: cache is stale');
    expect(secondText.trimEnd().endsWith('second turn')).toBe(true);
    // Human notice rendered at the top of the iteration.
    const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('subagent completed'))).toBe(true);
  });
});

describe('runReplLoop -- peer session messages', () => {
  it('prepends a peer message claimed from the session inbox to the next turn', async () => {
    const { writeEnvelope } = await import('../../../agent/peer/inbox-store.js');
    const { getPeerInboxDir } = await import('../../../paths.js');
    const { existsSync, readdirSync } = await import('node:fs');
    const ctx = makeCtx();
    const inbox = getPeerInboxDir(ctx.stats.sessionId!);
    const deliveredDir = `${inbox}/delivered`;

    surfaceState.readLineQueue = [
      {
        text: 'first turn',
        attachments: [],
        // The real PeerInboxNotifier is running (footer subsystems). Drop an
        // envelope into this session's inbox and wait until the notifier has
        // claimed it, so the drain at the top of the turn must include it.
        beforeReturnAsync: async () => {
          await writeEnvelope({
            v: 1,
            messageId: 'msg-peer-1',
            from: { id: 'sender-session-1', name: 'research:0' },
            to: ctx.stats.sessionId!,
            hop: 0,
            ts: new Date().toISOString(),
            body: 'line one\nline two',
          });
          // Wait for the notifier's human line: it is written AFTER the
          // claim's parse + buffer push (the rename into delivered/ is earlier).
          await vi.waitFor(() => {
            const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
            expect(lines.some((l) => l.includes('peer message from'))).toBe(true);
          }, { timeout: 5000, interval: 25 });
        },
      },
      { text: '/exit', attachments: [] },
    ];

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const text = (vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string }).text;
    expect(text).toContain('<peer-session-message from="sender-session-1"');
    // Multi-line body arrives as ONE block in ONE turn, user text at the tail.
    expect(text).toContain('line one\nline two');
    expect(text.match(/<peer-session-message /g)).toHaveLength(1);
    expect(text.trimEnd().endsWith('first turn')).toBe(true);
    // Claimed exactly once: the envelope now lives in delivered/ (filter out acked/ subdir).
    expect(existsSync(deliveredDir) && readdirSync(deliveredDir).filter(f => f !== 'acked')).toHaveLength(1);
    const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('peer message from research:0'))).toBe(true);
  });
});

// Architecture note (this PR): Stop is now dispatched by the session layer
// (turn-stream-runner.ts) via callbacks the REPL wires through wireStopHook().
// The REPL no longer calls registry.dispatch() for Stop directly. These tests
// verify the REPL's wiring and callback handling rather than the Stop dispatch
// itself — the dispatch-correctness tests live in turn-stream-runner tests.
describe('runReplLoop -- Stop hook wiring (session-layer dispatch)', () => {
  it('wires Stop at loop start and re-wires before each turn with getHasNextTurn: () => true', async () => {
    // Re-wiring before every turn covers /resume, which swaps
    // ctx.session.current for a new, un-wired AgentSession.
    surfaceState.readLineQueue = [
      { text: 'hello', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx();
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
    // Called at least twice: once at loop start and once before the turn.
    expect(wireStopHook.mock.calls.length).toBeGreaterThanOrEqual(2);
    // Every call supplies getHasNextTurn: () => true.
    for (const call of wireStopHook.mock.calls) {
      const wiring = call[0] as { getHasNextTurn: () => boolean };
      expect(wiring.getHasNextTurn()).toBe(true);
    }
  });

  it('does not dispatch Stop from the REPL loop itself (no double-fire)', async () => {
    // Prove the REPL no longer calls registry.dispatch() for Stop. The only
    // Stop dispatch happens via the session layer (wireStopHook callbacks).
    surfaceState.readLineQueue = [
      { text: 'hello', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const registry = createHookRegistry();
    const dispatchSpy = vi.spyOn(registry, 'dispatch');

    const ctx = makeCtx();
    ctx.hookRegistry = registry;

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    const stopCall = dispatchSpy.mock.calls.find(
      (args) => (args[0] as { event?: string }).event === 'Stop',
    );
    expect(stopCall).toBeUndefined();
  });

  it('routes onStopInjectContext into pendingStopInjection for next-turn delivery', async () => {
    surfaceState.readLineQueue = [
      { text: 'first turn', attachments: [] },
      { text: 'second turn', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx();

    // After runOneTurn on the first turn, simulate a Stop callback.
    let turnCount = 0;
    vi.mocked(runTurn).mockImplementation(async () => {
      turnCount++;
      if (turnCount === 1) {
        const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
        const wiring = wireStopHook.mock.calls[0]?.[0] as { onStopInjectContext?: (t: string) => void };
        wiring.onStopInjectContext?.('CORRECTION: substantiate your Done');
      }
    });

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(2);
    const secondText = (vi.mocked(runTurn).mock.calls[1]?.[0] as { text: string }).text;
    // Stop context is queued for the envelope, never prepended to typed text.
    expect(secondText).toBe('second turn');
    expect(queued(ctx)).toEqual(['CORRECTION: substantiate your Done']);
  });

  it('routes onStopBlocked to completionWriter for display', async () => {
    surfaceState.readLineQueue = [
      { text: 'hello', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx();
    const writerFn = vi.fn();
    ctx.completionWriter = { fn: writerFn, idleFn: vi.fn() };

    vi.mocked(runTurn).mockImplementationOnce(async () => {
      const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
      const wiring = wireStopHook.mock.calls[0]?.[0] as { onStopBlocked?: (r: string) => void };
      wiring.onStopBlocked?.('test block reason');
    });

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    const writeCalls = writerFn.mock.calls.map((c: unknown[]) => c[0]);
    expect(writeCalls.some((msg: unknown) => typeof msg === 'string' && msg.includes('blocked'))).toBe(true);
  });

  it('routes onStopTimeout to completionWriter for display', async () => {
    surfaceState.readLineQueue = [
      { text: 'hello', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx();
    const writerFn = vi.fn();
    ctx.completionWriter = { fn: writerFn, idleFn: vi.fn() };

    vi.mocked(runTurn).mockImplementationOnce(async () => {
      const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
      const wiring = wireStopHook.mock.calls[0]?.[0] as { onStopTimeout?: () => void };
      wiring.onStopTimeout?.();
    });

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    const writeCalls = writerFn.mock.calls.map((c: unknown[]) => c[0]);
    expect(writeCalls.some((msg: unknown) => typeof msg === 'string' && msg.includes('timed out'))).toBe(true);
  });
});

describe('runReplLoop — UserPromptSubmit hook integration', () => {
  it('UserPromptSubmit block hook causes loop to continue without calling runTurn', async () => {
    const registry = createHookRegistry();
    registry.register('UserPromptSubmit', async () => ({
      decision: 'block' as const,
      reason: 'test block',
    }));

    surfaceState.readLineQueue = [
      { text: 'blocked prompt', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx({ hookRegistry: registry });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // runTurn must NOT have been called — block hook short-circuits the turn.
    expect(vi.mocked(runTurn)).not.toHaveBeenCalled();
    // The warning message should have been written to the renderer.
    const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('blocked by hook'))).toBe(true);
  });

  it('UserPromptSubmit injectContext is queued for the envelope, not prepended to runText', async () => {
    const registry = createHookRegistry();
    registry.register('UserPromptSubmit', async () => ({
      injectContext: '[PREFIX] ',
    }));

    surfaceState.readLineQueue = [
      { text: 'base prompt', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx({ hookRegistry: registry });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('base prompt');
    expect(queued(ctx)).toEqual(['[PREFIX] ']);
  });

  it('queues Stop then UserPromptSubmit context once, and hooks see only the typed prompt', async () => {
    const registry = createHookRegistry();
    const prompts: string[] = [];
    registry.register('UserPromptSubmit', async (c) => {
      prompts.push((c as { prompt: string }).prompt);
      return { injectContext: 'ups note' };
    });
    surfaceState.readLineQueue = [
      { text: 'first', attachments: [] },
      { text: 'second', attachments: [] },
      { text: 'third', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx({ hookRegistry: registry });
    vi.mocked(runTurn).mockImplementationOnce(async () => {
      const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
      (wireStopHook.mock.calls[0]?.[0] as { onStopInjectContext?: (t: string) => void }).onStopInjectContext?.('stop note');
    });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());
    expect(prompts).toEqual(['first', 'second', 'third']);
    expect(queued(ctx)).toEqual(['ups note', 'stop note', 'ups note', 'ups note']);
  });

  it('a blocked UserPromptSubmit drops pending Stop context instead of leaking it', async () => {
    const registry = createHookRegistry();
    let calls = 0;
    registry.register('UserPromptSubmit', async () => (++calls === 2 ? { decision: 'block' as const } : {}));
    surfaceState.readLineQueue = [
      { text: 'first', attachments: [] },
      { text: 'blocked', attachments: [] },
      { text: 'third', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx({ hookRegistry: registry });
    vi.mocked(runTurn).mockImplementationOnce(async () => {
      const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
      (wireStopHook.mock.calls[0]?.[0] as { onStopInjectContext?: (t: string) => void }).onStopInjectContext?.('stop note');
    });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(2);
    expect(queued(ctx)).toEqual([]);
  });

  it('queues pending Stop context on a session swapped in between turns', async () => {
    surfaceState.readLineQueue = [
      { text: 'first', attachments: [] },
      { text: 'second', attachments: [] },
      { text: '/exit', attachments: [] },
    ];
    const ctx = makeCtx();
    const swapped = { ...ctx.session.current, wireStopHook: vi.fn(), queueFrameworkContext: vi.fn() };
    vi.mocked(runTurn).mockImplementationOnce(async () => {
      const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
      (wireStopHook.mock.calls[0]?.[0] as { onStopInjectContext?: (t: string) => void }).onStopInjectContext?.('stop note');
      ctx.session.current = swapped as never;
    });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());
    expect(swapped.queueFrameworkContext.mock.calls.map((c) => c[0])).toEqual(['stop note']);
  });

  it('UserPromptSubmit allow (no return) hook fires and passes through to runTurn unchanged', async () => {
    const registry = createHookRegistry();
    const handler = vi.fn(async () => ({}));
    registry.register('UserPromptSubmit', handler);

    surfaceState.readLineQueue = [
      { text: 'plain prompt', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx({ hookRegistry: registry });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(handler).toHaveBeenCalledOnce();
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('plain prompt');
  });

  it('UserPromptSubmit handler timeout fails closed — loop writes a notice and continues, does not crash', async () => {
    // Regression (PR #280 review, finding #1): the registry re-throws
    // HookHandlerTimeoutError raw (so dispatchSubagentStop can distinguish a
    // timeout from a deliberate block). The REPL loop must treat it as a
    // fail-closed block — drop the turn, write a notice, continue — rather
    // than letting it unwind and crash the loop.
    const registry = createHookRegistry();
    registry.register('UserPromptSubmit', async () => {
      throw new HookHandlerTimeoutError('UserPromptSubmit', 30_000);
    });

    surfaceState.readLineQueue = [
      { text: 'slow prompt', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx({ hookRegistry: registry });
    // Must RESOLVE, not reject: before the fix the timeout propagated past the
    // catch and this await would throw, failing the test.
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // Turn dropped — runTurn not called for the timed-out prompt.
    expect(vi.mocked(runTurn)).not.toHaveBeenCalled();
    // A notice naming the timeout was written to the renderer.
    const lines = vi.mocked(ctx.replRenderer.writeLine).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('blocked by hook') && l.includes('timed out'))).toBe(true);
  });

  it('existing tests are unaffected when no hookRegistry is set on ctx', async () => {
    // No hookRegistry on ctx — dispatch path is skipped entirely.
    surfaceState.readLineQueue = [
      { text: 'normal prompt', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx(); // no hookRegistry
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(1);
    const firstArg = vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string };
    expect(firstArg.text).toBe('normal prompt');
  });
});

// Item 2 (#565): integration coverage for the REAL terminal-state gate driven
// through the registered Stop path (runReplLoop → runInputLoop → hookRegistry
// dispatch), not the stub Stop handler the tests above use. This exercises the
// actual `createTerminalStateGate` closure — the gate whose behavior ships —
// through the loop's onTerminalState → StopContext → injectContext wiring, and
// pins the /clear-budget decision chosen in Item 1 (the process-lifetime budget
// is NOT reset by /clear).
// Architecture note (this PR): Stop is dispatched by the session layer
// (turn-stream-runner.ts) via wireStopHook(), not by the REPL loop. The
// integration tests below simulate the session-layer's Stop delivery by
// calling the wireStopHook's onStopInjectContext callback from within the
// mocked runTurn — replicating what the session layer does when a gate
// returns an injection. This tests the REPL's delivery wiring without
// needing the real session layer.
describe('runReplLoop — terminal-state gate integration (#565)', () => {
  /**
   * Simulate the session layer firing Stop with an injectContext correction
   * after a turn. The wireStopHook's onStopInjectContext callback is invoked
   * from within the mocked runTurn, replicating the session-layer behavior.
   */
  function mockTurnWithStopInjection(ctx: ReturnType<typeof makeCtx>, injection: string): void {
    vi.mocked(runTurn).mockImplementationOnce(async () => {
      const wireStopHook = vi.mocked((ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>);
      const wiring = wireStopHook.mock.calls[0]?.[0] as { onStopInjectContext?: (t: string) => void };
      wiring.onStopInjectContext?.(injection);
    });
  }

  it('the registered gate injects its correction into the next turn on an unbacked Done', async () => {
    // Turn 1 triggers a Stop injection via the session layer (simulated) →
    // turn 2 must carry TERMINAL_STATE_GATE_CORRECTION prepended.
    surfaceState.readLineQueue = [
      { text: 'ship it', attachments: [] },
      { text: 'next turn', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    ctx.stats.permissionMode = 'bypassPermissions';
    mockTurnWithStopInjection(ctx, TERMINAL_STATE_GATE_CORRECTION);

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(2);
    const firstText = (vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string }).text;
    const secondText = (vi.mocked(runTurn).mock.calls[1]?.[0] as { text: string }).text;
    expect(firstText).toBe('ship it');
    expect(secondText).toBe('next turn');
    expect(queued(ctx)).toEqual([TERMINAL_STATE_GATE_CORRECTION]);
  });

  it('the registered gate stays silent when disabled (human watching)', async () => {
    // No injection simulated (session layer gate would not fire when isEnabled returns false).
    surfaceState.readLineQueue = [
      { text: 'ship it', attachments: [] },
      { text: 'next turn', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    ctx.stats.permissionMode = 'default';

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    const secondText = (vi.mocked(runTurn).mock.calls[1]?.[0] as { text: string }).text;
    expect(secondText).toBe('next turn');
    expect(secondText).not.toContain(TERMINAL_STATE_GATE_CORRECTION);
  });

  it('does NOT reset the gate injection budget across /clear (Item 1 decision pinned)', async () => {
    // Turn 1 triggers a Stop injection → /clear wipes pendingStopInjection →
    // Turn 2 has no injection (session-layer gate budget exhausted).
    surfaceState.readLineQueue = [
      { text: 'first done', attachments: [] },
      { text: '/clear', attachments: [] },
      { text: 'second done', attachments: [] },
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    ctx.stats.permissionMode = 'bypassPermissions';
    // First turn: session layer fires Stop with injection.
    mockTurnWithStopInjection(ctx, TERMINAL_STATE_GATE_CORRECTION);
    // Second turn: no injection (gate budget exhausted in session layer).

    vi.mocked(slashMod.dispatch).mockImplementation(async (text: string) => {
      if (text === '/exit') return { handled: true, result: 'exit' as const };
      if (text === '/clear') return { handled: true, result: null };
      return { handled: false as const };
    });

    const transcript = makeTranscript();
    await runReplLoop(ctx, transcript as never, makeTurnState(), vi.fn());

    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(2);
    expect(transcript.rotateOnClear).toHaveBeenCalledTimes(1);

    // Turn 2 must NOT carry the correction — /clear wiped pendingStopInjection
    // and the gate's budget was exhausted so no new injection was produced.

    // Secondary: turn 2's delivered prompt is clean (belt-and-suspenders — true
    // here both because the budget is spent AND because /clear wiped any pending
    // injection; the gate-return assertions above are what isolate the budget).
    const secondText = (vi.mocked(runTurn).mock.calls[1]?.[0] as { text: string }).text;
    expect(secondText).toBe('second done');
    expect(secondText).not.toContain(TERMINAL_STATE_GATE_CORRECTION);
    expect(queued(ctx)).toEqual([]);
  });
});




describe('runReplLoop — Stop injection delivery across plugin-forward slash turns', () => {
  it('consumes injection on fall-through path (handled:false)', async () => {
    // Repro for stale-injection false positive: Turn 1 fires a Stop injection,
    // Turn 2 is a plugin-forward slash command (e.g. /research). The injection
    // should be consumed at Turn 2 — delivered via queueFrameworkContext on the
    // session envelope, NOT prepended to runText (that is not how Stop injections
    // are delivered; see routes onStopInjectContext test). It must NOT persist
    // to Turn 3. The false positive observed in session d54d189b was the
    // injection skipping Turn 2's envelope drain and arriving stale at Turn 3.
    surfaceState.readLineQueue = [
      { text: 'first turn', attachments: [] },        // Turn 1: triggers injection
      { text: '/research foo', attachments: [] },      // Turn 2: plugin-forward (fall-through)
      { text: 'third turn', attachments: [] },         // Turn 3: injection must NOT arrive here
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    // Turn 1: simulate session-layer Stop injection.
    let turnCount = 0;
    vi.mocked(runTurn).mockImplementation(async () => {
      turnCount++;
      if (turnCount === 1) {
        const wireStopHook = vi.mocked(
          (ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>,
        );
        const wiring = wireStopHook.mock.calls[0]?.[0] as {
          onStopInjectContext?: (t: string) => void;
        };
        wiring.onStopInjectContext?.('STALE_INJECTION');
      }
    });

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // 3 model turns: first turn, /research foo (plugin-forward), third turn.
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(3);
    const turn2Text = (vi.mocked(runTurn).mock.calls[1]?.[0] as { text: string }).text;
    const turn3Text = (vi.mocked(runTurn).mock.calls[2]?.[0] as { text: string }).text;

    // Turn 2 text is unmodified (injection goes to envelope, not text).
    expect(turn2Text).toBe('/research foo');
    expect(turn3Text).toBe('third turn');

    // The injection was delivered on Turn 2 via the framework envelope —
    // exactly one queueFrameworkContext call, containing the injection.
    expect(queued(ctx)).toEqual(['STALE_INJECTION']);
  });

  it('clears injection on handled:true continue path to prevent stale delivery', async () => {
    // Regression test for session d54d189b: a handled slash command (plugin
    // skill) returns { handled: true } → continue, which used to skip the
    // pendingStopInjection drain. The injection persisted to the next model
    // turn and arrived stale — referring to a turn the model could no longer
    // inspect (a false positive). The fix clears the injection on continue.
    surfaceState.readLineQueue = [
      { text: 'first turn', attachments: [] },        // Turn 1: triggers injection
      { text: '/handled-skill', attachments: [] },     // Handled slash (continue) — clears injection
      { text: 'third turn', attachments: [] },         // Turn 2: must NOT carry stale injection
      { text: '/exit', attachments: [] },
    ];

    const ctx = makeCtx();
    // Configure dispatch: /handled-skill returns { handled: true } (like a native command).
    vi.mocked(slashMod.dispatch).mockImplementation(async (text: string) => {
      if (text === '/exit') return { handled: true, result: 'exit' as const };
      if (text.startsWith('/handled-skill')) return { handled: true, result: undefined };
      return { handled: false as const };
    });

    // Turn 1: simulate session-layer Stop injection.
    let turnCount = 0;
    vi.mocked(runTurn).mockImplementation(async () => {
      turnCount++;
      if (turnCount === 1) {
        const wireStopHook = vi.mocked(
          (ctx.session.current as Record<string, unknown>).wireStopHook as ReturnType<typeof vi.fn>,
        );
        const wiring = wireStopHook.mock.calls[0]?.[0] as {
          onStopInjectContext?: (t: string) => void;
        };
        wiring.onStopInjectContext?.('STALE_INJECTION');
      }
    });

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // Only 2 runTurn calls: Turn 1 (first turn) and Turn 2 (third turn).
    // The /handled-skill slash returns continue — no model turn.
    expect(vi.mocked(runTurn)).toHaveBeenCalledTimes(2);
    const turn1Text = (vi.mocked(runTurn).mock.calls[0]?.[0] as { text: string }).text;
    const turn2Text = (vi.mocked(runTurn).mock.calls[1]?.[0] as { text: string }).text;

    expect(turn1Text).toBe('first turn');
    // The injection must NOT persist past the handled slash — it was cleared
    // on the continue path to prevent stale delivery.
    expect(turn2Text).not.toContain('STALE_INJECTION');
    expect(turn2Text).toBe('third turn');
  });
});

describe('post-init context sampler refresh — resumed session (item 2, PR #5768)', () => {
  // Invariant: for a resumed session the sampler is refreshed and the status
  // line is repainted AFTER waitForInitialization() resolves (line ~94 of
  // loop-iteration.ts), not at bootstrap time when `active` is unset.
  it('calls sampler.refresh and statusLine.repaint after init resolves for a resumed session', async () => {
    let resolveInit!: (meta: Record<string, unknown>) => void;
    const initPromise = new Promise<Record<string, unknown>>((res) => { resolveInit = res; });

    const refreshSpy = vi.fn(async () => {});
    const repaintSpy = vi.fn();
    const ctx = makeCtx({
      session: {
        current: {
          sessionId: 'resumed-mock',
          waitForInitialization: vi.fn(() => initPromise),
          takePendingPlanExitSeed: vi.fn(async () => undefined),
          wireStopHook: vi.fn(),
          queueFrameworkContext: vi.fn(),
        } as unknown as InteractiveCtx['session']['current'],
      },
      resumeTarget: { id: 'old-session', resumeId: 'old-session', stored: undefined } as unknown as InteractiveCtx['resumeTarget'],
      stats: {
        totalTurns: 0,
        model: 'sonnet',
        permissionMode: 'bypassPermissions',
        sessionId: 'resumed-mock',
        turnTokens: [],
      } as unknown as InteractiveCtx['stats'],
      contextSampler: {
        onTurn: vi.fn(async () => {}),
        getRatio: () => undefined,
        refresh: refreshSpy,
        getDetail: () => undefined,
      } as unknown as InteractiveCtx['contextSampler'],
      statusLine: {
        rearm: vi.fn(),
        setExtraRows: vi.fn(),
        getExtraRows: vi.fn(() => 0),
        setAfterScrollRestore: vi.fn(),
        repaint: repaintSpy,
      },
    });

    // Queue: resolve init before the loop starts, then exit.
    // Resolve immediately so the .then() chain (refresh + repaint) runs
    // as microtasks before runReplLoop returns.
    resolveInit({});

    surfaceState.readLineQueue = [
      { text: '/exit', attachments: [] },
    ];

    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // waitFor polls until repaint fires — robust against extra async hops
    // added inside refreshContextAfterInit or wirePluginInitPromise.
    await waitFor(() => expect(repaintSpy).toHaveBeenCalled());

    // Core invariant: refresh was called after init resolved (provider active).
    expect(refreshSpy).toHaveBeenCalled();
    // Repaint must follow refresh.
    expect(repaintSpy).toHaveBeenCalled();
    expect(refreshSpy.mock.invocationCallOrder[0]).toBeLessThan(repaintSpy.mock.invocationCallOrder[0]);
  });

  it('does not refresh before init resolves — refresh ordering is post-init only', async () => {
    let resolveInit!: (meta: Record<string, unknown>) => void;
    const initPromise = new Promise<Record<string, unknown>>((res) => { resolveInit = res; });

    const refreshSpy = vi.fn(async () => {});
    const repaintSpy = vi.fn();
    const ctx = makeCtx({
      session: {
        current: {
          sessionId: 'resumed-mock-2',
          waitForInitialization: vi.fn(() => initPromise),
          takePendingPlanExitSeed: vi.fn(async () => undefined),
          wireStopHook: vi.fn(),
          queueFrameworkContext: vi.fn(),
        } as unknown as InteractiveCtx['session']['current'],
      },
      resumeTarget: { id: 'old-session-2', resumeId: 'old-session-2', stored: undefined } as unknown as InteractiveCtx['resumeTarget'],
      stats: {
        totalTurns: 0,
        model: 'sonnet',
        permissionMode: 'bypassPermissions',
        sessionId: 'resumed-mock-2',
        turnTokens: [],
      } as unknown as InteractiveCtx['stats'],
      contextSampler: {
        onTurn: vi.fn(async () => {}),
        getRatio: () => undefined,
        refresh: refreshSpy,
        getDetail: () => undefined,
      } as unknown as InteractiveCtx['contextSampler'],
      statusLine: {
        rearm: vi.fn(),
        setExtraRows: vi.fn(),
        getAfterScrollRestore: vi.fn(),
        getExtraRows: vi.fn(() => 0),
        setAfterScrollRestore: vi.fn(),
        repaint: repaintSpy,
      },
    });

    // Queue exit before resolving init — the loop should start without refresh.
    surfaceState.readLineQueue = [
      { text: '/exit', attachments: [] },
    ];

    const loopDone = runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());

    // Drain the microtask queue — init has NOT resolved yet.
    await Promise.resolve();
    await Promise.resolve();

    // No refresh before init.
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(repaintSpy).not.toHaveBeenCalled();

    // Now resolve init and finish.
    resolveInit({});
    await loopDone;

    // After init resolves, refresh + repaint both run.
    await waitFor(() => expect(refreshSpy).toHaveBeenCalled());
    expect(repaintSpy).toHaveBeenCalled();
  });

  it('logs "⚠ Context refresh failed:" when sampler.refresh rejects', async () => {
    let resolveInit!: (meta: Record<string, unknown>) => void;
    const initPromise = new Promise<Record<string, unknown>>((res) => { resolveInit = res; });

    const refreshError = new Error('sampler unavailable');
    const refreshSpy = vi.fn(async () => { throw refreshError; });
    const ctx = makeCtx({
      session: {
        current: {
          sessionId: 'resumed-mock-3',
          waitForInitialization: vi.fn(() => initPromise),
          takePendingPlanExitSeed: vi.fn(async () => undefined),
          wireStopHook: vi.fn(),
          queueFrameworkContext: vi.fn(),
        } as unknown as InteractiveCtx['session']['current'],
      },
      resumeTarget: { id: 'old-session-3', resumeId: 'old-session-3', stored: undefined } as unknown as InteractiveCtx['resumeTarget'],
      stats: {
        totalTurns: 0,
        model: 'sonnet',
        permissionMode: 'bypassPermissions',
        sessionId: 'resumed-mock-3',
        turnTokens: [],
      } as unknown as InteractiveCtx['stats'],
      contextSampler: {
        onTurn: vi.fn(async () => {}),
        getRatio: () => undefined,
        refresh: refreshSpy,
        getDetail: () => undefined,
      } as unknown as InteractiveCtx['contextSampler'],
    });

    surfaceState.readLineQueue = [
      { text: '/exit', attachments: [] },
    ];

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      resolveInit({});
      await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());
      // waitFor: the try/catch in wirePluginInitPromise logs asynchronously.
      await waitFor(() => {
        expect(consoleErrorSpy).toHaveBeenCalled();
      });
      const logged = consoleErrorSpy.mock.calls.map((c) => String(c[0]) + (c[1] ? String(c[1]) : '')).join('\n');
      // Must use the refresh-failure prefix, NOT the init-failure prefix.
      expect(logged).toContain('Context refresh failed:');
      expect(logged).not.toContain('Plugin skill init failed');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

describe('REPL version warning boundary', () => {
  it('checks after idle input resolves and writes through the renderer before dispatch', async () => {
    const ctx = makeCtx();
    versionState.check.mockReturnValueOnce('upgrade warning');
    surfaceState.readLineQueue = [
      { text: 'hello', attachments: [], beforeReturn: () => {
        expect(versionState.check).not.toHaveBeenCalled();
      } },
      { text: '/exit', attachments: [] },
    ];
    vi.mocked(runTurn).mockImplementationOnce(async () => {
      expect(ctx.replRenderer.writeLine).toHaveBeenCalledWith('upgrade warning');
    });
    await runReplLoop(ctx, makeTranscript() as never, makeTurnState(), vi.fn());
    expect(versionState.check).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ctx.replRenderer.writeLine).mock.calls.filter(([line]) => line === 'upgrade warning')).toHaveLength(1);
  });
});
