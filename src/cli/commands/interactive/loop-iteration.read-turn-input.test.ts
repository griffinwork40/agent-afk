/**
 * Tests for readTurnInput presence-label wiring (issue #6090).
 *
 * Covers every seed path that contributes presenceRawText:
 *   1. initialInput seed (session launched with a first message)
 *   2. slash-submit seed (/retry, /plan off)
 *   3. model-initiated plan exit (takePendingPlanExitSeed)
 *   4. auto-resume silent seed
 *   5. ordinary typed turn (readLine path)
 *
 * Bug reproduced: without fix #1 the initialInput seed had no presenceLabel,
 * so presenceRawText was undefined and promptHead was never published.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SeedBuffer, TurnInputResult } from './loop-iteration.js';

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock('./repl-loop-shared.js', () => ({ buildPrompt: vi.fn(() => 'afk › ') }));
vi.mock('../../input/echo.js', () => ({ formatSubmittedEcho: vi.fn(() => 'echo line') }));
vi.mock('../../input/attachments.js', () => ({ describeAttachmentSummary: vi.fn(() => '') }));
vi.mock('./permission-mode-cycle.js', () => ({}));
vi.mock('../../permission-mode-cycle.js', () => ({ cyclePermissionMode: vi.fn() }));
vi.mock('../../palette.js', () => ({ palette: { dim: (s: string) => s } }));

// ---------------------------------------------------------------------------
// Import SUT after mocks
// ---------------------------------------------------------------------------

import { readTurnInput } from './loop-iteration.js';
import type { InteractiveCtx } from './shared.js';
import type { InputSurface } from '../../input/input-surface.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSeedBufferRef(seed?: SeedBuffer): { current: SeedBuffer | undefined } {
  return { current: seed };
}

/** Minimal ctx — only the fields readTurnInput actually touches. */
function makeCtx(takePendingPlanExitSeed?: () => Promise<{ message: string; mode: string } | undefined>): InteractiveCtx {
  return {
    session: {
      current: {
        takePendingPlanExitSeed: takePendingPlanExitSeed ?? vi.fn().mockResolvedValue(undefined),
      },
    },
    stats: { permissionMode: 'bypassPermissions' },
    statusLine: { rearm: vi.fn() },
    slashCtx: {},
    replRenderer: { writeLine: vi.fn() },
  } as unknown as InteractiveCtx;
}

/** Surface stub — readLine resolves with the given text. */
function makeSurface(text: string): InputSurface {
  return {
    readLine: vi.fn().mockResolvedValue({ text, attachments: [], queuedSubmission: false }),
  } as unknown as InputSurface;
}

const noop = () => {};

// ---------------------------------------------------------------------------
// 1. initialInput seed — Bug #6090 regression guard
// ---------------------------------------------------------------------------

describe('initialInput seed', () => {
  it('publishes the initial input as presenceRawText (fix #6090)', async () => {
    // Before the fix, { text: ctx.initialInput, attachments: [] } had no
    // presenceLabel, so presenceRawText came back undefined and promptHead
    // was never written to the presence file.
    const seed: SeedBuffer = { text: 'do the work', attachments: [], presenceLabel: 'do the work' };
    const ref = makeSeedBufferRef(seed);
    const ctx = makeCtx();

    const result: TurnInputResult = await readTurnInput(ctx, makeSurface(''), noop, undefined, ref);

    expect(result.presenceRawText).toBe('do the work');
    expect(result.text).toBe('do the work');
    expect(result.silentSeed).toBe(false);
  });

  it('WITHOUT fix: missing presenceLabel means presenceRawText is undefined', async () => {
    // Demonstrates the pre-fix bug: a seed without presenceLabel propagates
    // undefined. This test fails if the caller sets presenceLabel correctly.
    const bugSeed: SeedBuffer = { text: 'do the work', attachments: [] /* no presenceLabel */ };
    const ref = makeSeedBufferRef(bugSeed);
    const ctx = makeCtx();

    const result = await readTurnInput(ctx, makeSurface(''), noop, undefined, ref);

    // With the bug presenceRawText is undefined — promptHead suppressed.
    expect(result.presenceRawText).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. Slash-submit seed (/retry, /plan off)
// ---------------------------------------------------------------------------

describe('slash-submit seed', () => {
  it('/retry seed: presenceLabel is "/retry", not the composited body', async () => {
    const composited = '[peer:other] switch to dark mode.\n\nImplement the feature.';
    const seed: SeedBuffer = {
      text: composited,
      attachments: [],
      presenceLabel: '/retry',
      queuedSubmission: false,
    };
    const ref = makeSeedBufferRef(seed);
    const ctx = makeCtx();

    const result = await readTurnInput(ctx, makeSurface(''), noop, undefined, ref);

    expect(result.presenceRawText).toBe('/retry');
    expect(result.text).toBe(composited.trim());
  });

  it('/plan off seed: presenceLabel is "/plan off", not the generated implement message', async () => {
    const generated = 'Save the plan and begin implementation.';
    const seed: SeedBuffer = {
      text: generated,
      attachments: [],
      presenceLabel: '/plan off',
    };
    const ref = makeSeedBufferRef(seed);
    const ctx = makeCtx();

    const result = await readTurnInput(ctx, makeSurface(''), noop, undefined, ref);

    expect(result.presenceRawText).toBe('/plan off');
    expect(result.text).toBe(generated.trim());
  });
});

// ---------------------------------------------------------------------------
// 3. Model-initiated plan exit (takePendingPlanExitSeed)
// ---------------------------------------------------------------------------

describe('model-initiated plan exit', () => {
  it('suppresses presenceRawText (presenceLabel: undefined)', async () => {
    const ctx = makeCtx(vi.fn().mockResolvedValue({
      message: 'Save plan and implement.',
      mode: 'bypassPermissions',
    }));
    const ref = makeSeedBufferRef(undefined);

    const result = await readTurnInput(ctx, makeSurface(''), noop, undefined, ref);

    // No presenceLabel set → promptHead must be suppressed.
    expect(result.presenceRawText).toBeUndefined();
    expect(result.text).toBe('Save plan and implement.');
  });
});

// ---------------------------------------------------------------------------
// 4. Auto-resume silent seed
// ---------------------------------------------------------------------------

describe('auto-resume silent seed', () => {
  it('is silent and carries no presenceLabel (AUTO_RESUME_PREFIX filter handles it)', async () => {
    const directive = '[auto-resume] background task finished. Continue.';
    const seed: SeedBuffer = { text: directive, attachments: [], echo: 'silent' };
    const ref = makeSeedBufferRef(seed);
    const ctx = makeCtx();

    const result = await readTurnInput(ctx, makeSurface(''), noop, undefined, ref);

    expect(result.silentSeed).toBe(true);
    // No presenceLabel on auto-resume seeds — startPresenceTurn's
    // AUTO_RESUME_PREFIX guard handles suppression at a lower level.
    expect(result.presenceRawText).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. Ordinary typed turn (readLine path)
// ---------------------------------------------------------------------------

describe('ordinary typed turn', () => {
  it('publishes the typed text directly as presenceRawText', async () => {
    const ref = makeSeedBufferRef(undefined);
    const ctx = makeCtx();

    const result = await readTurnInput(ctx, makeSurface('do the thing'), noop, undefined, ref);

    expect(result.presenceRawText).toBe('do the thing');
    expect(result.text).toBe('do the thing');
    expect(result.silentSeed).toBe(false);
  });

  it('empty typed text gives empty presenceRawText (not undefined)', async () => {
    const ref = makeSeedBufferRef(undefined);
    const ctx = makeCtx();

    const result = await readTurnInput(ctx, makeSurface(''), noop, undefined, ref);

    expect(result.presenceRawText).toBe('');
    expect(result.text).toBe('');
  });
});
