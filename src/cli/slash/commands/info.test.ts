/**
 * Tests for the /model slash command's interactive picker + text-arg paths.
 *
 * The picker is exercised against a FakeHost that captures the PickerController
 * installed by runPicker and drives it synchronously (mirrors picker.test.ts).
 * No real compositor and no network — setModel is a spy.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// Deterministic availability stub: "large"/"opus" are reported unavailable so
// the non-TTY alias-list annotation test doesn't depend on real credentials.
const { unavailable } = vi.hoisted(() => ({ unavailable: new Set(['large', 'opus']) }));
vi.mock('../../../agent/auth/model-availability.js', () => ({
  isModelAvailable: (model: string | undefined) => !unavailable.has(model ?? ''),
}));

// /usage delegates entirely to collectUsageSummary() — mocked so tests
// never hit the network; each /usage test sets its own resolved value.
vi.mock('../../commands/usage.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../commands/usage.js')>(),
  collectUsageSummary: vi.fn(),
}));

// /history delegates to replayTurns (sidecar path) and replayJournal
// (journal-first path) — spy on both so tests can assert branch selection and
// call ordering.  vi.mock factories are hoisted to the top of the file, so we
// use vi.hoisted() to lift the stub declarations above the hoist boundary too.
const { mockReplayTurns, mockReplayJournal } = vi.hoisted(() => ({
  mockReplayTurns: vi.fn<typeof import('../../commands/interactive/turn-record-renderer.replay.js').replayTurns>(),
  mockReplayJournal: vi.fn<typeof import('../../commands/interactive/turn-record-renderer.replay.journal.js').replayJournal>(),
}));
vi.mock('../../commands/interactive/turn-record-renderer.replay.js', () => ({
  replayTurns: mockReplayTurns,
}));
vi.mock('../../commands/interactive/turn-record-renderer.replay.journal.js', () => ({
  replayJournal: mockReplayJournal,
}));

import { infoCommands } from './info.js';
import * as usageModule from '../../commands/usage.js';
import {
  CLAUDE_OPUS_ID,
  DEFAULT_SLOT_BINDINGS,
  MODEL_ALIASES_HINT,
  resetSlotBindings,
  setSlotBindings,
} from '../../../agent/session/model-slots.js';
import type { ChoiceRequest } from '../interaction.js';
import type { SlashContext, SessionStats } from '../types.js';
import type { PickerController, TerminalCompositor } from '../../terminal-compositor.js';

class FakeHost {
  controller: PickerController | null = null;
  enterCalls = 0;
  exitCalls = 0;

  enterPickerMode(controller: PickerController): void {
    this.enterCalls += 1;
    this.controller = controller;
  }
  exitPickerMode(): void {
    this.exitCalls += 1;
    this.controller = null;
  }
  repaintPicker(): void {}

  press(name: string): void {
    if (!this.controller) throw new Error('FakeHost: no controller installed');
    this.controller.onKey(undefined, { name, ctrl: false, shift: false });
  }
}

function makeStats(): SessionStats {
  return {
    totalTurns: 0,
    totalCostUsd: 0,
    unpricedTurns: 0,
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

function makeCtx(withCompositor: boolean): {
  ctx: SlashContext;
  lines: string[];
  setModel: ReturnType<typeof vi.fn>;
  host: FakeHost;
} {
  const lines: string[] = [];
  const setModel = vi.fn(async () => {});
  const host = new FakeHost();
  const ctx = {
    session: {
      current: { setModel, sessionId: undefined } as unknown as SlashContext['session']['current'],
    } as SlashContext['session'],
    stats: makeStats(),
    out: {
      line: (t = ''): void => { lines.push(t); },
      raw: (t: string): void => { lines.push(t); },
      success: (t: string): void => { lines.push(`SUCCESS:${t}`); },
      info: (t: string): void => { lines.push(`INFO:${t}`); },
      warn: (t: string): void => { lines.push(`WARN:${t}`); },
      error: (t: string): void => { lines.push(`ERROR:${t}`); },
    },
    ui: { clearScreen: vi.fn(), repaintStatusLine: vi.fn() },
    ...(withCompositor ? { getCompositor: (): TerminalCompositor => host as unknown as TerminalCompositor } : {}),
  } as unknown as SlashContext;
  return { ctx, lines, setModel, host };
}

const modelCmd = infoCommands.find((c) => c.name === '/model')!;

describe('/model', () => {
  it('bare /model opens a picker and switches to the selected model (TTY)', async () => {
    const { ctx, setModel, host } = makeCtx(true);
    // current = sonnet (index 6); two downs → haiku (index 8).
    const p = modelCmd.handler(ctx, '');
    host.press('down');
    host.press('down');
    host.press('return');
    await p;

    expect(host.enterCalls).toBe(1);
    expect(host.exitCalls).toBe(1);
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith('haiku');
  });

  it('cancelling the picker (Esc) switches nothing', async () => {
    const { ctx, setModel, host } = makeCtx(true);
    const p = modelCmd.handler(ctx, '');
    host.press('escape');
    await p;

    expect(host.exitCalls).toBe(1);
    expect(setModel).not.toHaveBeenCalled();
  });

  it('/model <name> switches without opening a picker', async () => {
    const { ctx, setModel, host } = makeCtx(true);
    await modelCmd.handler(ctx, 'haiku');

    expect(setModel).toHaveBeenCalledWith('haiku');
    expect(host.enterCalls).toBe(0);
  });

  it('accepts a raw Anthropic wire id, not just short aliases (#548)', async () => {
    const { ctx, setModel } = makeCtx(true);
    await modelCmd.handler(ctx, 'claude-sonnet-5');

    // Previously rejected as "Unknown model" — a full claude- id is now selectable.
    expect(setModel).toHaveBeenCalledWith('claude-sonnet-5');
  });

  it('still rejects a bare typo that matches no alias/tier/provider', async () => {
    const { ctx, setModel, lines } = makeCtx(true);
    await modelCmd.handler(ctx, 'sonnnet');

    expect(setModel).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/Unknown model/);
  });

  it('bare /model on a non-TTY surface prints the current model (no picker)', async () => {
    const { ctx, lines, setModel } = makeCtx(false);
    await modelCmd.handler(ctx, '');

    expect(setModel).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/Current model/);
  });

  it('non-TTY alias list annotates unavailable handles additively (never removes them)', async () => {
    const { ctx, lines } = makeCtx(false);
    await modelCmd.handler(ctx, '');

    const aliasLine = lines.join('\n');
    // Unavailable (per the mock above) → annotated, but still present.
    expect(aliasLine).toMatch(/large \(needs sign-in\)/);
    expect(aliasLine).toMatch(/opus \(needs sign-in\)/);
    // Available handles are listed bare, with no marker.
    expect(aliasLine).toMatch(/(?:^|, )haiku(?:,|\s|$)/);
    expect(aliasLine).not.toMatch(/haiku \(needs sign-in\)/);
    // Every alias remains listed — additive-only guarantee.
    for (const alias of ['local', 'small', 'medium', 'large', 'opus', 'sonnet', 'haiku', 'fable']) {
      expect(aliasLine).toContain(alias);
    }
  });

  // ── ctx.choose path (web / Telegram surface) ─────────────────────────────

  describe('ctx.choose path — web/Telegram model picker', () => {
    // Helper: builds a ctx with a choose stub and captures submitted options.
    // Returns a `handle` object — the caller reads `handle.resolve` AFTER the
    // handler fires so it sees the value assigned by the choose stub (not the
    // undefined that existed at construction time).
    function makeChooseCtx(currentModel: string): {
      ctx: SlashContext;
      capturedOptions: Array<{ value: string; label: string }>;
      handle: { resolve: ((v: string | null) => void) | undefined };
      setModel: ReturnType<typeof vi.fn>;
    } {
      const capturedOptions: Array<{ value: string; label: string }> = [];
      const handle: { resolve: ((v: string | null) => void) | undefined } = { resolve: undefined };
      const setModel = vi.fn(async () => {});
      const ctx = {
        session: {
          current: { setModel, sessionId: undefined } as unknown as SlashContext['session']['current'],
        } as SlashContext['session'],
        stats: { ...makeStats(), model: currentModel },
        out: {
          line: (): void => {},
          raw: (): void => {},
          success: (): void => {},
          info: (): void => {},
          warn: (): void => {},
          error: (): void => {},
        },
        ui: { clearScreen: vi.fn(), repaintStatusLine: vi.fn() },
        choose: (req: import('../interaction.js').ChoiceRequest): Promise<string | null> => {
          capturedOptions.push(...(req.options as Array<{ value: string; label: string }>));
          return new Promise<string | null>((resolve) => { handle.resolve = resolve; });
        },
      } as unknown as SlashContext;
      return { ctx, capturedOptions, handle, setModel };
    }

    it('includes a raw model id in options when the session was launched on one (#6093)', async () => {
      // Reproduce: session launched on a raw wire id not in MODEL_ALIASES_HINT.
      // Before fix: options only contained MODEL_ALIASES_HINT entries, so the
      // broker rejected the submitted value with invalid_value.
      const rawId = 'claude-opus-5-6';
      const { ctx, capturedOptions, handle, setModel } = makeChooseCtx(rawId);

      const p = modelCmd.handler(ctx, '');
      // Yield so the async handler reaches ctx.choose and populates capturedOptions.
      await Promise.resolve();
      // The raw id must appear in the options the web UI will submit back.
      expect(capturedOptions.some((o) => o.value === rawId)).toBe(true);
      // Selecting it must invoke switchModel without error.
      handle.resolve!(rawId);
      await p;
      expect(setModel).toHaveBeenCalledWith(rawId);
    });

    it('includes a custom slot name in options when the session was launched on one (#6093)', async () => {
      // Reproduce: session launched via a custom slot name (e.g. "fast").
      // Before fix: custom names were not in MODEL_ALIASES_HINT.
      const customName = 'fast';
      setSlotBindings({
        ...DEFAULT_SLOT_BINDINGS,
        small: { id: 'claude-haiku-5-5', name: customName },
      });
      try {
        const { ctx, capturedOptions, handle, setModel } = makeChooseCtx(customName);

        const p = modelCmd.handler(ctx, '');
        // Yield so the async handler reaches ctx.choose and populates capturedOptions.
        await Promise.resolve();
        expect(capturedOptions.some((o) => o.value === customName)).toBe(true);
        handle.resolve!(customName);
        await p;
        expect(setModel).toHaveBeenCalledWith(customName);
      } finally {
        resetSlotBindings();
      }
    });

    it('does not produce duplicate rows when current model is already a standard alias', async () => {
      // 'sonnet' is in MODEL_ALIASES_HINT; adding it again would produce two
      // identical rows and confuse the broker's unique-values check.
      const { ctx, capturedOptions, handle } = makeChooseCtx('sonnet');

      const p = modelCmd.handler(ctx, '');
      // Yield so the async handler reaches ctx.choose and populates capturedOptions.
      await Promise.resolve();
      const sonnetEntries = capturedOptions.filter((o) => o.value === 'sonnet');
      expect(sonnetEntries).toHaveLength(1);
      handle.resolve!(null); // cancel
      await p;
    });

    it('does not produce duplicate rows when current model resolves to a listed alias', async () => {
      // 'claude-sonnet-4-6' is the wire id for 'sonnet'; the picker must not
      // show both 'sonnet' and 'claude-sonnet-4-6' as separate selectable rows.
      const { ctx, capturedOptions, handle } = makeChooseCtx('claude-sonnet-4-6');

      const p = modelCmd.handler(ctx, '');
      // Yield so the async handler reaches ctx.choose and populates capturedOptions.
      await Promise.resolve();
      // The raw id itself should appear at most once (deduplicated).
      const rawEntries = capturedOptions.filter((o) => o.value === 'claude-sonnet-4-6');
      expect(rawEntries).toHaveLength(1);
      handle.resolve!(null);
      await p;
    });

    it('does not offer "undefined" as an option when no model is set', async () => {
      // Reproduce: ctx.stats.model is undefined (session not yet fully
      // initialised). Before fix: String(undefined) === 'undefined' was added
      // as an extra option, surfacing as a spurious selectable row.
      const { ctx, capturedOptions, handle } = makeChooseCtx('sonnet');
      ctx.stats.model = undefined as unknown as string;

      const p = modelCmd.handler(ctx, '');
      await Promise.resolve();
      expect(capturedOptions.some((o) => o.value === 'undefined')).toBe(false);
      handle.resolve!(null);
      await p;
    });
  });
});

describe('/model menu — opus row shows its version', () => {
  beforeEach(() => {
    setSlotBindings(DEFAULT_SLOT_BINDINGS);
    unavailable.delete('opus');
  });
  afterEach(() => {
    resetSlotBindings();
    unavailable.add('opus');
  });

  /** Open the menu, answer with `reply`, and return the rows it offered. */
  async function openMenu(reply: string | null = null) {
    const { ctx, setModel } = makeCtx(false);
    const choose = vi.fn(async (_request: ChoiceRequest) => reply);
    ctx.choose = choose;
    await modelCmd.handler(ctx, '');
    const rows = choose.mock.calls[0]![0].options;
    return { rows, setModel, opusLabel: rows.find((row) => row.value === 'opus')?.label };
  }

  /** Point the `opus` handle at another id (a custom tier name wins over the alias). */
  function resolveOpusTo(id: string): void {
    setSlotBindings({ ...DEFAULT_SLOT_BINDINGS, large: { id, name: 'opus' } });
  }

  it('adds the version of the model opus resolves to by default', async () => {
    const version = CLAUDE_OPUS_ID.replace('claude-opus-', '').replace('-', '.');
    expect((await openMenu()).opusLabel).toBe(`opus ${version}`);
  });

  it.each([
    ['claude-opus-7-1', 'opus 7.1'],
    ['claude-opus-8', 'opus 8'],
    ['claude-opus-4-20250514', 'opus 4'],
    ['claude-opus-4-1-20250805', 'opus 4.1'],
    ['gpt-5.5', 'opus'],
    ['claude-opus-next', 'opus'],
  ])('when opus resolves to %s the row reads "%s"', async (id, label) => {
    resolveOpusTo(id);
    expect((await openMenu()).opusLabel).toBe(label);
  });

  it('keeps the sign-in suffix after the version', async () => {
    resolveOpusTo('claude-opus-5-6');
    unavailable.add('opus');
    expect((await openMenu()).opusLabel).toBe('opus 5.6 (needs sign-in)');
  });

  it('selecting the row switches to the alias, not the label', async () => {
    const { setModel } = await openMenu('opus');
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith('opus');
  });

  it('leaves every other row and the order unchanged', async () => {
    const { rows } = await openMenu();
    expect(rows.map((row) => row.value)).toEqual(MODEL_ALIASES_HINT);
    for (const { value, label } of rows.filter((row) => row.value !== 'opus')) {
      expect(label).toBe(value === 'large' ? 'large (needs sign-in)' : value);
    }
  });
});

const tokensCmd = infoCommands.find((c) => c.name === '/tokens')!;

/** Minimal getContextUsage() stub — only the fields renderSdkBreakdown reads. */
function makeUsagePayload(overrides: {
  totalTokens?: number;
  contextWindowTokens?: number;
  cacheRead?: number;
  cacheCreate?: number;
}): unknown {
  return {
    totalTokens: overrides.totalTokens,
    maxTokens: 200_000,
    percentage: 10,
    isAutoCompactEnabled: false,
    apiUsage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: overrides.cacheRead ?? 0,
      cache_creation_input_tokens: overrides.cacheCreate ?? 0,
      ...(overrides.contextWindowTokens !== undefined
        ? { context_window_tokens: overrides.contextWindowTokens }
        : {}),
    },
  };
}

function makeTokensCtx(usagePayload: unknown): { ctx: SlashContext; lines: string[] } {
  const lines: string[] = [];
  const ctx = {
    session: {
      current: {
        getContextUsage: vi.fn(async () => usagePayload),
      } as unknown as SlashContext['session']['current'],
    } as SlashContext['session'],
    stats: makeStats(),
    out: {
      line: (t = ''): void => { lines.push(t); },
      raw: (t: string): void => { lines.push(t); },
      success: (t: string): void => { lines.push(`SUCCESS:${t}`); },
      info: (t: string): void => { lines.push(`INFO:${t}`); },
      warn: (t: string): void => { lines.push(`WARN:${t}`); },
      error: (t: string): void => { lines.push(`ERROR:${t}`); },
    },
    ui: { clearScreen: vi.fn(), repaintStatusLine: vi.fn() },
  } as unknown as SlashContext;
  return { ctx, lines };
}

describe('/tokens — cache hit rate', () => {
  it('renders a 90% hit rate via the shared cacheHitRate formula', async () => {
    const { ctx, lines } = makeTokensCtx(makeUsagePayload({ cacheRead: 9000, cacheCreate: 1000 }));
    await tokensCmd.handler(ctx, '');
    expect(lines.join('\n')).toMatch(/cache hit\s+90%/);
  });

  it('reports 0% for a cold, write-only call rather than omitting the line', async () => {
    const { ctx, lines } = makeTokensCtx(makeUsagePayload({ cacheRead: 0, cacheCreate: 50_000 }));
    await tokensCmd.handler(ctx, '');
    expect(lines.join('\n')).toMatch(/cache hit\s+0%/);
  });

  it('omits the cache-hit line entirely when there is no cacheable activity', async () => {
    const { ctx, lines } = makeTokensCtx(makeUsagePayload({ cacheRead: 0, cacheCreate: 0 }));
    await tokensCmd.handler(ctx, '');
    expect(lines.join('\n')).not.toMatch(/cache hit/);
  });
});

describe('/tokens — last-turn window precedence', () => {
  it('prefers totalTokens over context_window_tokens when both are present', async () => {
    const { ctx, lines } = makeTokensCtx(
      makeUsagePayload({ totalTokens: 42_000, contextWindowTokens: 99_000 }),
    );
    await tokensCmd.handler(ctx, '');
    expect(lines.join('\n')).toMatch(/window\s+42k/);
  });

  it('falls back to context_window_tokens when totalTokens is absent', async () => {
    const { ctx, lines } = makeTokensCtx(
      makeUsagePayload({ totalTokens: undefined, contextWindowTokens: 77_000 }),
    );
    await tokensCmd.handler(ctx, '');
    expect(lines.join('\n')).toMatch(/window\s+77k/);
  });
});

const usageCmd = infoCommands.find((c) => c.name === '/usage')!;
const mockCollectUsageSummary = vi.mocked(usageModule.collectUsageSummary);

describe('/usage', () => {
  it('renders all four windows with percentages', async () => {
    const { ctx, lines } = makeCtx(false);
    mockCollectUsageSummary.mockResolvedValueOnce({
      asOfMs: Date.now(),
      providers: [{
        provider: 'anthropic', account: 'oauth', status: 'ok', ageMs: 0,
        fiveHour: { utilization: 0.42, utilizationPct: 42, resetsIn: '2h' },
        sevenDay: { utilization: 0.10, utilizationPct: 10 },
        sevenDaySonnet: { utilization: 0.05, utilizationPct: 5 },
        sevenDayOpus: { utilization: 0.01, utilizationPct: 1 },
      }],
    } as never);

    await usageCmd.handler(ctx, '');

    const text = lines.join('\n');
    expect(text).toMatch(/5h/);
    expect(text).toMatch(/42%/);
    expect(text).toMatch(/7d/);
    expect(text).toMatch(/10%/);
    expect(text).toMatch(/5%/);
    expect(text).toMatch(/1%/);
  });

  it('renders a single 5h window', async () => {
    const { ctx, lines } = makeCtx(false);
    mockCollectUsageSummary.mockResolvedValueOnce({
      asOfMs: Date.now(),
      providers: [{
        provider: 'anthropic', account: 'oauth', status: 'ok', ageMs: 0,
        fiveHour: { utilization: 0.75, utilizationPct: 75 },
      }],
    } as never);

    await usageCmd.handler(ctx, '');

    const text = lines.join('\n');
    expect(text).toMatch(/5h/);
    expect(text).toMatch(/75%/);
  });

  it('renders provider/account header on error status', async () => {
    const { ctx, lines } = makeCtx(false);
    mockCollectUsageSummary.mockResolvedValueOnce({
      asOfMs: Date.now(),
      providers: [{ provider: 'anthropic', account: 'oauth', status: 'error', errorDetail: 'no credentials found' }],
    } as never);

    await usageCmd.handler(ctx, '');

    const text = lines.join('\n');
    expect(text).toMatch(/anthropic/);
  });
});

const historyCmd = infoCommands.find((c) => c.name === '/history')!;

describe('/history', () => {
  beforeEach(() => {
    mockReplayTurns.mockReset();
    // Explicit void contract: the handler does not use replayTurns' return
    // value, but making it explicit avoids a silent undefined after mockReset().
    mockReplayTurns.mockReturnValue(undefined);
    // Default: journal has nothing → fall through to sidecar path, so the
    // existing sidecar tests work without changes.
    mockReplayJournal.mockReset();
    mockReplayJournal.mockResolvedValue(null);
  });

  // ── sidecar-path tests (journal returns null → sidecar fallback) ──────────

  it('shows an info message when there are no turns', async () => {
    const { ctx, lines } = makeCtx(false);
    ctx.stats.turns = [];
    await historyCmd.handler(ctx, '');
    expect(lines.join('\n')).toMatch(/No conversation history yet/);
    // replayJournal is still called (journal-first), but with an empty hints
    // list since there are no sidecar turns to extract user texts from.
    expect(mockReplayJournal).toHaveBeenCalledOnce();
    const [, , emptyHintsOpts] = mockReplayJournal.mock.calls[0]!;
    expect(emptyHintsOpts).toEqual(expect.objectContaining({ hints: [] }));
    expect(mockReplayTurns).not.toHaveBeenCalled();
  });

  it('calls replayTurns with all turns when there are 3 turns and no arg', async () => {
    const { ctx } = makeCtx(false);
    const turns = [
      { user: 'hello', assistant: 'hi' },
      { user: 'question', assistant: 'answer' },
      { user: 'bye', assistant: 'farewell' },
    ] as import('../types.js').TurnRecord[];
    ctx.stats.turns = turns;
    await historyCmd.handler(ctx, '');
    expect(mockReplayTurns).toHaveBeenCalledOnce();
    const [calledRecords, , calledOpts] = mockReplayTurns.mock.calls[0]!;
    expect(calledRecords).toBe(turns);
    expect(calledOpts?.maxTurns).toBeUndefined();
  });

  it('passes maxTurns when a numeric argument is given (e.g. /history 2)', async () => {
    const { ctx } = makeCtx(false);
    const turns = [
      { user: 'a', assistant: '1' },
      { user: 'b', assistant: '2' },
      { user: 'c', assistant: '3' },
      { user: 'd', assistant: '4' },
      { user: 'e', assistant: '5' },
    ] as import('../types.js').TurnRecord[];
    ctx.stats.turns = turns;
    await historyCmd.handler(ctx, '2');
    expect(mockReplayTurns).toHaveBeenCalledOnce();
    const [, , calledOpts] = mockReplayTurns.mock.calls[0]!;
    expect(calledOpts?.maxTurns).toBe(2);
  });

  // ── journal-first path tests ───────────────────────────────────────────────

  it('uses the journal when replayJournal returns a count, skipping replayTurns', async () => {
    // Journal has 3 turns rendered — sidecar must not be consulted.
    mockReplayJournal.mockResolvedValue(3);
    const { ctx } = makeCtx(false);
    const turns = [
      { user: 'hello', assistant: 'hi' },
      { user: 'question', assistant: 'answer' },
      { user: 'bye', assistant: 'farewell' },
    ] as import('../types.js').TurnRecord[];
    ctx.stats.turns = turns;
    await historyCmd.handler(ctx, '');
    expect(mockReplayJournal).toHaveBeenCalledOnce();
    expect(mockReplayTurns).not.toHaveBeenCalled();
  });

  it('forwards maxTurns to replayJournal when a numeric arg is given', async () => {
    mockReplayJournal.mockResolvedValue(2);
    const { ctx } = makeCtx(false);
    ctx.stats.turns = [
      { user: 'a', assistant: '1' },
      { user: 'b', assistant: '2' },
      { user: 'c', assistant: '3' },
    ] as import('../types.js').TurnRecord[];
    await historyCmd.handler(ctx, '2');
    expect(mockReplayJournal).toHaveBeenCalledOnce();
    const [, , opts] = mockReplayJournal.mock.calls[0]!;
    expect(opts?.maxTurns).toBe(2);
    expect(mockReplayTurns).not.toHaveBeenCalled();
  });

  it('passes sidecar user texts as hints to replayJournal', async () => {
    mockReplayJournal.mockResolvedValue(2);
    const { ctx } = makeCtx(false);
    ctx.stats.turns = [
      { user: 'hello', assistant: 'hi' },
      { user: 'bye', assistant: 'farewell' },
    ] as import('../types.js').TurnRecord[];
    await historyCmd.handler(ctx, '');
    expect(mockReplayJournal).toHaveBeenCalledOnce();
    const [, , opts] = mockReplayJournal.mock.calls[0]!;
    expect(opts?.hints).toEqual(['hello', 'bye']);
  });

  // ── flush-before-read ordering ────────────────────────────────────────────

  it('flushes the live journal before calling replayJournal', async () => {
    // Arrange: flush resolves asynchronously; we track call order.
    const order: string[] = [];
    let releaseFlush!: () => void;
    const flush = vi.fn(
      () => new Promise<void>((resolve) => { releaseFlush = () => { order.push('flushed'); resolve(); }; }),
    );
    mockReplayJournal.mockImplementation(() => { order.push('replayJournal'); return Promise.resolve(1); });

    const { ctx } = makeCtx(false);
    (ctx.session.current as unknown as { messageJournal: unknown }).messageJournal = { flush };

    const done = historyCmd.handler(ctx, '');
    // Single-tick probe: the handler must not have called replayJournal within
    // the first microtask tick, because it is still awaiting the flush promise.
    // NOTE: this assertion is tied to the assumption that no additional `await`
    // exists between handler entry and the flush call; the ordering assertion
    // below (`expect(order)`) is the canonical invariant and is tick-agnostic.
    await Promise.resolve();
    expect(mockReplayJournal).not.toHaveBeenCalled();

    releaseFlush();
    await done;

    expect(flush).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['flushed', 'replayJournal']);
  });

  it('still replays when the flush rejects (failed flush is non-fatal)', async () => {
    mockReplayJournal.mockResolvedValue(2);
    const { ctx } = makeCtx(false);
    (ctx.session.current as unknown as { messageJournal: unknown }).messageJournal = {
      flush: () => Promise.reject(new Error('disk error')),
    };
    // Note: the turns[] below are not consulted — replayJournal returns 2 so
    // the journal path is taken regardless; setting turns documents that the
    // sidecar is NOT consulted even when turns exist (flush-error isolation).
    ctx.stats.turns = [
      { user: 'a', assistant: '1' },
      { user: 'b', assistant: '2' },
    ] as import('../types.js').TurnRecord[];

    await expect(historyCmd.handler(ctx, '')).resolves.toBe('continue');
    expect(mockReplayJournal).toHaveBeenCalledOnce();
    expect(mockReplayTurns).not.toHaveBeenCalled();
  });

  // ── journal has content but turns[] is empty (c0251df0 regression guard) ──

  it('does NOT print "No conversation history yet" when journal has content but turns[] is empty', async () => {
    // Reproduces the pre-fix behaviour: a resumed session may have journal
    // content but an empty sidecar turns[] (the sidecar only tracks turns from
    // the current session start, not replayed history). The journal-first path
    // must satisfy the command — no fallback to the empty-turns message.
    mockReplayJournal.mockResolvedValue(5);
    const { ctx, lines } = makeCtx(false);
    ctx.stats.turns = []; // sidecar is empty, journal has 5 turns
    await historyCmd.handler(ctx, '');
    expect(lines.join('\n')).not.toMatch(/No conversation history yet/);
    expect(mockReplayJournal).toHaveBeenCalledOnce();
    expect(mockReplayTurns).not.toHaveBeenCalled();
  });
});
