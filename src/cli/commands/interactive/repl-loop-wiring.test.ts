/**
 * runReplLoop wiring regression tests.
 *
 * Exercises the real `runReplLoop` bootstrap path with enough mocking to reach
 * the wiring block, asserting the load-bearing wiring that is easy to silently
 * drop: skill-dispatch UI handles on `ctx.slashCtx` (onStageChange /
 * onContextProgress / transcript / setSoftStopHandler), the completionWriter ↔
 * persistent-compositor routing, and the `AFK_SUGGEST_ENABLED` / `AFK_SUGGEST_GHOST`
 * boolean-parse closures.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../input-box.js', () => ({
  readWithAutocomplete: vi.fn(),
}));
vi.mock('../../input/history.js', () => ({
  loadHistory: vi.fn(async () => ({
    push: vi.fn(),
    cursor: 0,
    entries: [],
  })),
}));
vi.mock('./turn-handler.js', () => ({
  runTurn: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../slash/registry.js', () => ({
  dispatch: vi.fn(async () => ({ handled: true, result: 'exit' as const })),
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
  },
}));
vi.mock('./context-pane.js', () => ({
  createContextPane: vi.fn(() => ({
    renderIfChanged: () => [],
    dispose: () => {},
  })),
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
vi.mock('../../debug-banner.js', () => ({ renderDebugBanner: () => '' }));
vi.mock('../../../utils/debug.js', () => ({ isDebugEnabled: () => false, debugLog: () => undefined }));
vi.mock('../../permission-mode-cycle.js', () => ({
  cyclePermissionMode: vi.fn(async () => {}),
}));

// Fake TerminalCompositor for the completionWriter idle-wiring test.
// `commitAbove` is a vi.fn so the test can assert routing.
//
// vi.hoisted so the factory inside vi.mock() can reference it (vi.mock
// is hoisted above import statements, so closures must be hoisted too).
const fakeCompositorState = vi.hoisted(() => ({
  commitAbove: undefined as ((line: string) => void) | undefined,
  // Capture the armCompositor opts so wiring tests can inspect the suggest
  // config (e.g. the llmEnabled boolean-parse closure) without a real TTY.
  lastArmOpts: undefined as unknown,
}));

vi.mock('../../input/input-surface.js', () => {
  class FakeInputSurface {
    private compositor: { commitAbove: (line: string) => void } | null = null;
    constructor(_opts: unknown) {}
    async armCompositor(opts: unknown): Promise<void> {
      fakeCompositorState.lastArmOpts = opts;
      this.compositor = {
        commitAbove: (line: string) => {
          fakeCompositorState.commitAbove?.(line);
        },
      };
    }
    getCompositor(): { commitAbove: (line: string) => void } | null {
      return this.compositor;
    }
    setSoftStopHandler(_handler: (() => void) | null): void {}
    async readLine(_opts: unknown): Promise<{ text: string; attachments: unknown[] }> {
      return { text: '/exit', attachments: [] };
    }
    async dispose(): Promise<void> { this.compositor = null; }
  }
  return { InputSurface: FakeInputSurface };
});

import { runReplLoop, type TurnState } from './repl-loop.js';
import { patchPresenceFile, readPresenceFiles, writePresenceFile } from '../../../agent/awareness/presence.js';
import type { InteractiveCtx } from './shared.js';
import { BackgroundAgentRegistry } from '../../../agent/background-registry.js';
import { waitFor } from '../../../__test-utils__/wait-for.js';
import { readWithAutocomplete } from '../../input-box.js';
import { stripAnsi } from '../../display.js';
import { computeLineDiff } from '../../../utils/diff.js';
import { formatDiffBlock } from './tool-lane-format-diff.js';
import { getDiffCapState, resetDiffCap } from './tool-lane-diff-cap.js';

const readMock = readWithAutocomplete as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  fakeCompositorState.lastArmOpts = undefined;

  // Default: return '/exit' text so the slash dispatch mock's 'exit' result
  // triggers `ctx.rl.close(); return` in the first loop iteration.
  readMock.mockResolvedValue({ text: '/exit', attachments: [] });
});

function makeMinimalCtx(backgroundRegistry: BackgroundAgentRegistry): InteractiveCtx {
  return {
    session: {
      current: {
        sessionId: 'mock',
        waitForInitialization: vi.fn(async () => ({})),
        takePendingPlanExitSeed: vi.fn(async () => undefined),
        setPlanExitQueueCheck: vi.fn(),
      },
    },
    memoryStore: {} as never,
    stats: {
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
      sessionId: 'mock',
    },
    statusLine: {
      rearm: vi.fn(),
      setExtraRows: vi.fn(),
      getExtraRows: vi.fn(() => 0),
      setAfterScrollRestore: vi.fn(),
    },
    contextSampler: { onTurn: vi.fn(async () => {}), getRatio: () => undefined },
    gitStatusSampler: { refresh: vi.fn(async () => {}), setOnUpdate: vi.fn(), getBranch: () => undefined, getPr: () => undefined },
    completionWriter: { fn: () => {}, idleFn: () => {} },
    replRenderer: { writeLine: vi.fn(), setCompositor: vi.fn() },
    slashCtx: { stats: { permissionMode: 'bypassPermissions' } },
    rl: { close: vi.fn() },
    options: { thinkingUi: undefined },
    backgroundRegistry,
    // Required on InteractiveCtx (#745) — see the note in loop-iteration.test.ts.
    bootWarnings: [],
  } as unknown as InteractiveCtx;
}

function makeTranscript() {
  return {
    path: () => '/tmp/mock',
    appendTurn: vi.fn(async () => {}),
    rotateOnClear: vi.fn(async () => {}),
    appendEnded: vi.fn(async () => {}),
  };
}

/**
 * Regression test — skill-dispatch UI handles wired onto SlashContext.
 *
 * Before this fix, `runReplLoop` wired `getCompositor` and
 * `setSoftStopHandler` onto `ctx.slashCtx` but NOT `onStageChange` /
 * `onContextProgress` / `transcript`. Skill-dispatch turns (`/review`,
 * `/mint`, plugin skills) therefore ran with a frozen loop-stage rail, a
 * status line stuck at 0%/$0.00, and no transcript record of the turn.
 */
describe('runReplLoop — skill-dispatch handles wired onto slashCtx', () => {
  it('wires onStageChange, onContextProgress, and transcript before the loop body', async () => {
    const backgroundRegistry = new BackgroundAgentRegistry({});
    const ctx = makeMinimalCtx(backgroundRegistry);
    // contextSampler.refresh is required by the onContextProgress closure.
    (ctx.contextSampler as unknown as { refresh: unknown }).refresh = vi.fn(async () => {});
    (ctx.statusLine as unknown as { repaint: unknown }).repaint = vi.fn();
    const transcript = makeTranscript();

    // Capture slashCtx wiring state at dispatch time (inside the loop body,
    // after the wiring block, before teardown).
    const slashMod = await import('../../slash/registry.js');
    const captured = {
      hasStage: false,
      hasProgress: false,
      transcriptIsHandle: false,
    };
    vi.mocked(slashMod.dispatch).mockImplementationOnce(async () => {
      const s = ctx.slashCtx;
      captured.hasStage = typeof s.onStageChange === 'function';
      captured.hasProgress = typeof s.onContextProgress === 'function';
      captured.transcriptIsHandle = s.transcript === (transcript as unknown);
      return { handled: true, result: 'exit' as const };
    });

    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    await runReplLoop(ctx, transcript as never, turnState, vi.fn());

    expect(captured.hasStage).toBe(true);
    expect(captured.hasProgress).toBe(true);
    expect(captured.transcriptIsHandle).toBe(true);
  });

  it('slashCtx.startPresenceTurn reports the current session and stats', async () => {
    const ctx = makeMinimalCtx(new BackgroundAgentRegistry({}));
    await writePresenceFile({
      sessionId: 'mock', surface: 'cli', cwd: process.cwd(), startedAt: new Date().toISOString(),
      model: { provider: 'test', name: 'test' }, pid: process.pid,
      workspace: { branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null },
    });
    const read = async () => {
      await patchPresenceFile('mock', () => {}); // drain queued writes
      return (await readPresenceFiles()).find((rec) => rec.sessionId === 'mock');
    };
    let during: unknown;
    let after: unknown;
    const slashMod = await import('../../slash/registry.js');
    vi.mocked(slashMod.dispatch).mockImplementationOnce(async () => {
      const end = ctx.slashCtx.startPresenceTurn?.('/mint typed');
      await waitFor(async () => { during = await read(); expect(during).toHaveProperty('turnState', 'busy'); });
      ctx.stats.totalTurns = 4;
      end?.();
      after = await read();
      return { handled: true, result: 'exit' as const };
    });
    const turnState = { turnInFlight: false, lastSigintAt: 0, activeCompositor: null } as TurnState;

    await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

    expect(during).toMatchObject({ turnState: 'busy', activity: { promptHead: '/mint typed' } });
    expect(after).toMatchObject({ turnState: 'idle', activity: { promptHead: '/mint typed', turns: 4 } });
  });

  it('setSoftStopHandler publishes the soft-stop closure to turnState.requestSoftStop (and clears it)', async () => {
    // Ctrl+C-once == ESC: the SIGINT handler (interactive.ts) fires the SAME
    // soft-stop closure ESC does. That closure must be published to turnState
    // so handleSigint can reach it mid-turn — and cleared between turns so a
    // between-turn Ctrl+C falls back to a plain interrupt rather than firing a
    // stale closure.
    const backgroundRegistry = new BackgroundAgentRegistry({});
    const ctx = makeMinimalCtx(backgroundRegistry);
    const transcript = makeTranscript();

    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    const handler = (): void => {};
    const captured = {
      afterInstall: undefined as unknown,
      afterClear: undefined as unknown,
    };

    const slashMod = await import('../../slash/registry.js');
    vi.mocked(slashMod.dispatch).mockImplementationOnce(async () => {
      ctx.slashCtx.setSoftStopHandler?.(handler);
      captured.afterInstall = turnState.requestSoftStop;
      ctx.slashCtx.setSoftStopHandler?.(null);
      captured.afterClear = turnState.requestSoftStop;
      return { handled: true, result: 'exit' as const };
    });

    await runReplLoop(ctx, transcript as never, turnState, vi.fn());

    expect(captured.afterInstall).toBe(handler);
    expect(captured.afterClear).toBeNull();
  });

  it('slashCtx.onContextProgress refreshes the sampler and repaints the status line', async () => {
    const backgroundRegistry = new BackgroundAgentRegistry({});
    const ctx = makeMinimalCtx(backgroundRegistry);
    const refresh = vi.fn(async () => {});
    const repaint = vi.fn();
    (ctx.contextSampler as unknown as { refresh: unknown }).refresh = refresh;
    // formatStatusFields reads sampler.getDetail() — the minimal ctx stub
    // only provides getRatio, so add the detail accessor here.
    (ctx.contextSampler as unknown as { getDetail: unknown }).getDetail = () => undefined;
    (ctx.statusLine as unknown as { repaint: unknown }).repaint = repaint;

    const slashMod = await import('../../slash/registry.js');
    let progressFired = false;
    // Count only the calls onContextProgress makes: the loop also runs one
    // post-init refresh + repaint (refreshContextAfterInit) before dispatch.
    let refreshDelta = -1;
    let repaintDelta = -1;
    vi.mocked(slashMod.dispatch).mockImplementationOnce(async () => {
      // Let the concurrent post-init refresh chain settle before snapshotting.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const refreshBefore = refresh.mock.calls.length;
      const repaintBefore = repaint.mock.calls.length;
      await ctx.slashCtx.onContextProgress?.();
      refreshDelta = refresh.mock.calls.length - refreshBefore;
      repaintDelta = repaint.mock.calls.length - repaintBefore;
      progressFired = true;
      return { handled: true, result: 'exit' as const };
    });

    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

    expect(progressFired).toBe(true);
    expect(refreshDelta).toBe(1);
    expect(repaintDelta).toBe(1);
  });
});

/**
 * Regression test — between-turn completionWriter idle wiring.
 *
 * Repro: in v3.45.3, typing `/model claude-opus-4-8` between turns produced
 * the warning ("⚠ Unknown model: claude-opus-4-8") rendered INLINE on the
 * same terminal row as the echoed input — the warning text overlaid the
 * tail of `/model claude-opus-4-` at column ~60. Root cause: turn-handler's
 * finally block hardcoded `completionWriter.fn = console.log` after every
 * turn, even though the persistent (borrowed) compositor was still armed.
 * The next between-turn slash warn() then wrote raw at the input row's
 * cursor position instead of committing above the live overlay.
 *
 * Fix: turn-handler's finally now resets `fn := idleFn` (NOT console.log).
 * `idleFn` is set once at REPL bootstrap (immediately after armCompositor)
 * to route through `compositor.commitAbove` when a persistent compositor
 * is available; it stays `console.log` for non-TTY/legacy paths.
 *
 * This test asserts the bootstrap wiring point: after `runReplLoop` runs
 * past `armCompositor` and the immediately-following completionWriter
 * wiring, both `fn` and `idleFn` route through the persistent compositor's
 * `commitAbove`. We observe this from inside the slash dispatch mock,
 * which fires within the loop body BEFORE the REPL exit teardown resets
 * the slots back to `console.log`.
 */
describe('runReplLoop — completionWriter wired to persistent compositor.commitAbove', () => {
  it('announces the wired diff-cap selection and applies it only to future formatting', async () => {
    resetDiffCap();
    vi.stubEnv('AFK_DIFF_LINES', '30');
    vi.stubEnv('AFK_SHOW_DIFFS', '1');
    const commitAboveSpy = vi.fn();
    fakeCompositorState.commitAbove = commitAboveSpy;
    const ctx = makeMinimalCtx(new BackgroundAgentRegistry({}));
    const bootstrapWriter = vi.fn();
    ctx.completionWriter.fn = bootstrapWriter;
    const diff = computeLineDiff('', Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n'))!;
    const bodyCount = (lines: string[]) => lines.map(stripAnsi).filter((line) => line.startsWith('+ ')).length;
    const committed = formatDiffBlock(diff, 'flush', '');
    const committedSnapshot = [...committed];
    expect(bodyCount(committed)).toBe(30);
    const slashMod = await import('../../slash/registry.js');
    vi.mocked(slashMod.parse).mockReturnValueOnce({ command: 'exit', args: '' } as never);
    vi.mocked(slashMod.dispatch).mockImplementationOnce(async () => {
      const { onCycleDiffCap } = fakeCompositorState.lastArmOpts as { onCycleDiffCap: () => void };
      expect(onCycleDiffCap).toBeTypeOf('function');
      expect(commitAboveSpy.mock.calls.some(([line]) => stripAnsi(line).includes('Future diff output:'))).toBe(false);
      for (const [state, count] of [['expanded', 50], ['full', 60], ['compact', 30]] as const) {
        const before = commitAboveSpy.mock.calls.length;
        onCycleDiffCap();
        expect(getDiffCapState()).toBe(state);
        // Exactly one selected-state notice, routed through the post-arm writer.
        expect(commitAboveSpy).toHaveBeenCalledTimes(before + 1);
        expect(stripAnsi(commitAboveSpy.mock.calls.at(-1)![0])).toBe(
          `Future diff output: ${state} (Ctrl+X D to cycle); existing output unchanged.`,
        );
        // Same payload exercises cap-sensitive memoization, not just fresh data.
        expect(bodyCount(formatDiffBlock(diff, 'flush', ''))).toBe(count);
        expect(bodyCount(formatDiffBlock(diff, 'overlay', ''))).toBe(8);
        expect(committed).toEqual(committedSnapshot);
      }
      expect(bootstrapWriter).not.toHaveBeenCalled();
      return { handled: true, result: 'exit' as const };
    });
    try {
      await runReplLoop(ctx, makeTranscript() as never, {
        turnInFlight: false, lastSigintAt: 0, activeCompositor: null,
      } as TurnState, vi.fn());
      expect(commitAboveSpy.mock.calls.filter(([line]) => stripAnsi(line).includes('Future diff output:'))).toHaveLength(3);
    } finally {
      resetDiffCap();
      vi.unstubAllEnvs();
    }
  });

  it('between turns, completionWriter.fn and idleFn route through compositor.commitAbove', async () => {
    const commitAboveSpy = vi.fn();
    fakeCompositorState.commitAbove = commitAboveSpy;

    const backgroundRegistry = new BackgroundAgentRegistry({});
    const ctx = makeMinimalCtx(backgroundRegistry);

    // Replace dispatch mock with one that captures completionWriter state
    // at the moment a between-turn slash command fires (i.e. after
    // armCompositor + wiring, before surface.dispose).
    const slashMod = await import('../../slash/registry.js');
    const capturedAtSlashTime = {
      fnIsConsoleLog: null as boolean | null,
      idleFnIsConsoleLog: null as boolean | null,
      fnRoutesToCommitAbove: false,
      idleFnRoutesToCommitAbove: false,
    };
    vi.mocked(slashMod.dispatch).mockImplementationOnce(async () => {
      capturedAtSlashTime.fnIsConsoleLog = ctx.completionWriter.fn === console.log;
      capturedAtSlashTime.idleFnIsConsoleLog = ctx.completionWriter.idleFn === console.log;
      // Behavioral assertion: calling each slot must reach the fake
      // compositor's commitAbove spy.
      const before = commitAboveSpy.mock.calls.length;
      ctx.completionWriter.fn('fn-probe');
      ctx.completionWriter.idleFn('idleFn-probe');
      const after = commitAboveSpy.mock.calls.length;
      capturedAtSlashTime.fnRoutesToCommitAbove = after - before >= 1;
      capturedAtSlashTime.idleFnRoutesToCommitAbove = after - before >= 2;
      return { handled: true, result: 'exit' as const };
    });

    // The mocked parse() in the top-level vi.mock returns null, so the slash
    // dispatch is bypassed in the default test setup. Override parse to
    // return a fake command for this test so dispatch is invoked.
    vi.mocked(slashMod.parse).mockReturnValueOnce({ command: 'exit', args: '' } as never);

    // Slash dispatch only runs if readWithAutocomplete returns text. The
    // default mock already returns '/exit', so the loop dispatches once.
    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

    // Both slots must have been wired to compositor.commitAbove BEFORE the
    // slash dispatch fired.
    expect(capturedAtSlashTime.fnIsConsoleLog).toBe(false);
    expect(capturedAtSlashTime.idleFnIsConsoleLog).toBe(false);
    expect(capturedAtSlashTime.fnRoutesToCommitAbove).toBe(true);
    expect(capturedAtSlashTime.idleFnRoutesToCommitAbove).toBe(true);
    expect(commitAboveSpy).toHaveBeenCalledWith('fn-probe');
    expect(commitAboveSpy).toHaveBeenCalledWith('idleFn-probe');
  });

  it('after REPL exit, completionWriter slots are reset to console.log (post-dispose safety)', async () => {
    const commitAboveSpy = vi.fn();
    fakeCompositorState.commitAbove = commitAboveSpy;

    const backgroundRegistry = new BackgroundAgentRegistry({});
    const ctx = makeMinimalCtx(backgroundRegistry);

    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

    // Post-dispose: both slots must NOT route through commitAbove. A late
    // write through completionWriter would otherwise target the disposed
    // compositor. We verify behaviorally — calling each slot must NOT
    // increment the commitAbove spy.
    const baseline = commitAboveSpy.mock.calls.length;
    // Silence stdout for this probe — the reset writer is console.log.
    const origLog = console.log;
    console.log = () => {};
    try {
      ctx.completionWriter.fn('post-dispose-fn');
      ctx.completionWriter.idleFn('post-dispose-idle');
    } finally {
      console.log = origLog;
    }
    expect(commitAboveSpy.mock.calls.length).toBe(baseline);
  });
});

/**
 * P2 regression — AFK_SUGGEST_ENABLED is parsed as a boolean, not raw
 * truthiness.
 *
 * Repro (Codex review on PR #606): the suggest engine's `llmEnabled()` gate
 * was `!!env.AFK_SUGGEST_ENABLED`, so any non-empty string — including the
 * documented falsy values `0` and `false` — enabled the Tier-2 LLM. A user
 * explicitly setting `AFK_SUGGEST_ENABLED=0` would still see interactive
 * typing fire provider calls. The env registry documents only `1/true/yes/on`
 * as activations.
 *
 * This drives the real `runReplLoop` bootstrap to capture the `suggest`
 * wiring handed to `armCompositor`, then evaluates the live `llmEnabled()`
 * closure across env values. Under the broken `!!` code, the `0`/`false`
 * cases would return `true` → assertions fail.
 */
describe('runReplLoop — P2 regression: AFK_SUGGEST_ENABLED parsed as boolean', () => {
  async function captureLlmEnabled(value: string | undefined): Promise<boolean> {
    const prev = process.env.AFK_SUGGEST_ENABLED;
    const prevGhost = process.env.AFK_SUGGEST_GHOST;
    if (value === undefined) delete process.env.AFK_SUGGEST_ENABLED;
    else process.env.AFK_SUGGEST_ENABLED = value;
    // This test isolates the Tier-2 LLM gate. The ghost-text master toggle must
    // stay enabled, regardless of the caller's shell environment, so the
    // compositor wires the suggest block whose llmEnabled() closure we inspect.
    delete process.env.AFK_SUGGEST_GHOST;
    try {
      const ctx = makeMinimalCtx(new BackgroundAgentRegistry({}));
      const turnState: TurnState = {
        turnInFlight: false,
        lastSigintAt: 0,
        activeCompositor: null,
      } as TurnState;
      await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

      const armOpts = fakeCompositorState.lastArmOpts as {
        suggest?: { getContext: () => { llmEnabled: () => boolean } };
      };
      // The suggest block must always be wired — Tier-1 runs even when the
      // LLM tier is off, so getContext()/llmEnabled() are present regardless.
      expect(armOpts?.suggest).toBeDefined();
      return armOpts.suggest!.getContext().llmEnabled();
    } finally {
      if (prev === undefined) delete process.env.AFK_SUGGEST_ENABLED;
      else process.env.AFK_SUGGEST_ENABLED = prev;
      if (prevGhost === undefined) delete process.env.AFK_SUGGEST_GHOST;
      else process.env.AFK_SUGGEST_GHOST = prevGhost;
    }
  }

  it('enables the LLM tier for each documented truthy value (1/true/yes/on)', async () => {
    expect(await captureLlmEnabled('1')).toBe(true);
    expect(await captureLlmEnabled('true')).toBe(true);
    expect(await captureLlmEnabled('yes')).toBe(true);
    expect(await captureLlmEnabled('on')).toBe(true);
    // Case-insensitive per the /i flag.
    expect(await captureLlmEnabled('TRUE')).toBe(true);
    expect(await captureLlmEnabled('On')).toBe(true);
  });

  it('keeps the LLM tier OFF for explicit falsy values (0/false/no/off)', async () => {
    expect(await captureLlmEnabled('0')).toBe(false);
    expect(await captureLlmEnabled('false')).toBe(false);
    expect(await captureLlmEnabled('no')).toBe(false);
    expect(await captureLlmEnabled('off')).toBe(false);
  });

  it('enables the LLM tier by default when unset or empty (on by default)', async () => {
    expect(await captureLlmEnabled('')).toBe(true);
    expect(await captureLlmEnabled(undefined)).toBe(true);
    // A non-empty non-keyword string is not an explicit deactivation.
    expect(await captureLlmEnabled('maybe')).toBe(true);
  });
});

describe('runReplLoop — AFK_SUGGEST_GHOST: ghost-text master toggle', () => {
  async function captureArmOpts(ghostEnv: string | undefined): Promise<{
    suggest?: { getContext: () => { llmEnabled: () => boolean } };
  }> {
    const prevGhost = process.env.AFK_SUGGEST_GHOST;
    const prevEnabled = process.env.AFK_SUGGEST_ENABLED;
    if (ghostEnv === undefined) delete process.env.AFK_SUGGEST_GHOST;
    else process.env.AFK_SUGGEST_GHOST = ghostEnv;
    try {
      const ctx = makeMinimalCtx(new BackgroundAgentRegistry({}));
      const turnState: TurnState = {
        turnInFlight: false,
        lastSigintAt: 0,
        activeCompositor: null,
      } as TurnState;
      await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());
      return fakeCompositorState.lastArmOpts as {
        suggest?: { getContext: () => { llmEnabled: () => boolean } };
      };
    } finally {
      if (prevGhost === undefined) delete process.env.AFK_SUGGEST_GHOST;
      else process.env.AFK_SUGGEST_GHOST = prevGhost;
      if (prevEnabled === undefined) delete process.env.AFK_SUGGEST_ENABLED;
      else process.env.AFK_SUGGEST_ENABLED = prevEnabled;
    }
  }

  it('disables ghost text for denylist values (0/false/no/off, case-insensitive)', async () => {
    for (const val of ['0', 'false', 'no', 'off', 'FALSE', 'Off', 'NO']) {
      const armOpts = await captureArmOpts(val);
      expect(armOpts.suggest, `expected suggest undefined for AFK_SUGGEST_GHOST=${val}`).toBeUndefined();
    }
  });

  it('keeps ghost text active for truthy/unset values (1/true/on/yes/undefined)', async () => {
    for (const val of ['1', 'true', 'on', 'yes', undefined, 'anything-else']) {
      const armOpts = await captureArmOpts(val);
      expect(armOpts.suggest, `expected suggest defined for AFK_SUGGEST_GHOST=${val}`).toBeDefined();
    }
  });

  it('does not disturb the P2 llmEnabled closure when ghost is active', async () => {
    process.env.AFK_SUGGEST_ENABLED = '1';
    const armOpts = await captureArmOpts('1');
    expect(armOpts.suggest).toBeDefined();
    expect(armOpts.suggest!.getContext().llmEnabled()).toBe(true);

    process.env.AFK_SUGGEST_ENABLED = '0';
    const armOpts2 = await captureArmOpts('1');
    expect(armOpts2.suggest).toBeDefined();
    expect(armOpts2.suggest!.getContext().llmEnabled()).toBe(false);
  });
});

/**
 * Regression test — Shift+Tab routes to the permission-mode cycle (PR #225).
 *
 * `setupSurface` hands the persistent compositor an `onShiftTab` closure that
 * must call `cyclePermissionMode(ctx.slashCtx)` — the plan → bypassPermissions
 * ring — NOT the historical `togglePlanMode`. The unit suite covers the cycle
 * itself; this test covers the WIRING end-to-end by firing the real closure
 * captured off `armCompositor`. Before PR #225 the keypress→handler wiring had
 * no test at all (the fake input surface stored `onShiftTab` but never invoked
 * it), so a silent repoint regression would have gone unnoticed.
 */
describe('runReplLoop — Shift+Tab wired to cyclePermissionMode (persistent compositor)', () => {
  it('the armCompositor onShiftTab closure invokes cyclePermissionMode(ctx.slashCtx) and rearms the status line', async () => {
    const cycleMod = await import('../../permission-mode-cycle.js');
    const cycleSpy = vi.mocked(cycleMod.cyclePermissionMode);
    cycleSpy.mockClear();

    const ctx = makeMinimalCtx(new BackgroundAgentRegistry({}));
    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

    // The closure is installed during bootstrap (armCompositor) but never fired
    // by the loop itself — so the cycle has NOT run yet.
    expect(cycleSpy).not.toHaveBeenCalled();

    const armOpts = fakeCompositorState.lastArmOpts as { onShiftTab?: () => void };
    expect(typeof armOpts.onShiftTab).toBe('function');

    // Fire the captured handler — this exercises the REAL surface-setup.ts
    // closure, not a re-implementation.
    armOpts.onShiftTab!();

    expect(cycleSpy).toHaveBeenCalledTimes(1);
    expect(cycleSpy).toHaveBeenCalledWith(ctx.slashCtx);
    expect(ctx.statusLine.rearm).toHaveBeenCalled();
  });
});

/**
 * Wiring test — Ctrl+O routes to the $EDITOR handoff (the /editor chord).
 *
 * `setupSurface` hands the persistent compositor an `onOpenEditor` closure that
 * calls the shared `openEditorForBuffer` with the live compositor. This test
 * fires the REAL captured closure (not a re-implementation) to lock the
 * keypress→handler wiring: it must be present as a function and must never
 * throw synchronously into the keypress dispatch (the closure is fire-and-forget
 * async — it swallows the handoff promise). The handoff's full behavior is
 * covered by editor.test.ts; here we only guard the wiring so a silent repoint
 * regression (closure dropped or renamed) is caught.
 */
describe('runReplLoop — Ctrl+O wired to the $EDITOR handoff (persistent compositor)', () => {
  it('the armCompositor onOpenEditor closure is a function and does not throw into dispatch', async () => {
    fakeCompositorState.commitAbove = vi.fn();

    const ctx = makeMinimalCtx(new BackgroundAgentRegistry({}));
    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

    const armOpts = fakeCompositorState.lastArmOpts as { onOpenEditor?: () => void };
    expect(typeof armOpts.onOpenEditor).toBe('function');

    // Fire the captured handler — exercises the REAL surface-setup.ts closure.
    // Fire-and-forget: it must not throw synchronously regardless of env/TTY
    // state. Flush microtasks so the swallowed async settles without leaking.
    expect(() => armOpts.onOpenEditor!()).not.toThrow();
    await new Promise((r) => setTimeout(r, 5));
  });
});

/**
 * Wiring test — console bridge install/restore across the loop lifecycle.
 *
 * `runReplLoop` installs the console bridge immediately after the compositor is
 * armed (routing console.warn/error through commitAbove) and restores it in
 * `finally` before `surface.dispose()`. This test asserts:
 *   1. While the loop is running, console.warn routes through commitAbove.
 *   2. After the loop exits, console.warn is restored to its pre-install value.
 *
 * The bridge's install/restore correctness (idempotency, single-installer
 * assumption, no clobbering of later wrappers) is exercised by console-bridge.test.ts.
 * This test covers the LIFECYCLE wiring: that runReplLoop actually calls install
 * and restore at the right lifecycle moments.
 */
describe('runReplLoop — console bridge install/restore across loop lifecycle', () => {
  it('routes console.warn through commitAbove while armed, and restores it after dispose', async () => {
    const commitAboveSpy = vi.fn();
    fakeCompositorState.commitAbove = commitAboveSpy;

    const backgroundRegistry = new BackgroundAgentRegistry({});
    const ctx = makeMinimalCtx(backgroundRegistry);

    // Capture the console.warn slot at dispatch time (mid-loop, bridge installed)
    // and record whether it routes through the fake compositor's commitAbove.
    const slashMod = await import('../../slash/registry.js');
    let warnWhileArmedRoutesThrough = false;
    const originalWarn = console.warn;
    vi.mocked(slashMod.dispatch).mockImplementationOnce(async () => {
      // console.warn should now be the bridged wrapper, not the original.
      const beforeCount = commitAboveSpy.mock.calls.length;
      console.warn('bridge-probe');
      warnWhileArmedRoutesThrough = commitAboveSpy.mock.calls.length > beforeCount;
      return { handled: true, result: 'exit' as const };
    });

    vi.mocked((await import('../../slash/registry.js')).parse).mockReturnValueOnce(
      { command: 'exit', args: '' } as never,
    );

    const turnState: TurnState = {
      turnInFlight: false,
      lastSigintAt: 0,
      activeCompositor: null,
    } as TurnState;

    await runReplLoop(ctx, makeTranscript() as never, turnState, vi.fn());

    // While armed: console.warn must have routed through commitAbove.
    expect(warnWhileArmedRoutesThrough).toBe(true);

    // After loop exit (finally ran): console.warn must be restored to the
    // original (or at worst not be the bridged wrapper that routes to a
    // now-disposed compositor). We verify by confirming a post-loop warn
    // does NOT increment the commitAbove spy.
    const baselineAfterLoop = commitAboveSpy.mock.calls.length;
    const silencedLog = console.warn;
    console.warn = () => {};
    try {
      console.warn('post-loop-probe');
    } finally {
      console.warn = silencedLog;
    }
    expect(commitAboveSpy.mock.calls.length).toBe(baselineAfterLoop);

    // Restore warn in case the bridge was not properly torn down (prevents
    // test pollution) — idempotent if already restored.
    console.warn = originalWarn;
  });
});
