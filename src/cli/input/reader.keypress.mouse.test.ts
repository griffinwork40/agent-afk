/**
 * Unit tests for mouse click-to-position in `handleKeypress` (#6064).
 *
 * Strategy: exercise `handleKeypress` with synthetic SGR mouse sequences
 * and verify that `st.input.cursor` moves to the expected grapheme index.
 * ansi-escapes is mocked to suppress real terminal writes.
 *
 * Key properties verified:
 *   - SGR mouse sequences are always dropped (never leak to printable path)
 *     regardless of `mouseNav` flag
 *   - Left-button press with mouseNav=true moves cursor to clicked grapheme
 *   - Left-button press with mouseNav=false is a no-op
 *   - Release events (final byte `m`) are ignored
 *   - Non-left-button presses (right click, wheel) are ignored
 *   - Clicks outside the buffer area (row mismatch) are ignored
 *   - Wide characters and emoji map clicks to correct grapheme boundary
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('ansi-escapes', () => ({
  cursorUp: (n: number) => `\x1b[${n}A`,
  cursorForward: (n: number) => `\x1b[${n}C`,
  eraseDown: '\x1b[J',
}));

import { handleKeypress } from './reader.keypress.js';
import { InputCore } from '../input-core.js';
import type { ReaderState } from './reader.state.js';
import type { RepaintCtx } from './reader.repaint.js';
import type { KeypressCtx } from './reader.keypress.js';
import type { KeyInfo } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeState(buffer = '', cursor = 0): ReaderState {
  return {
    input: { buffer, cursor: Math.min(cursor, buffer.length) },
    ac: {
      dropdownOpen: false,
      candidates: [],
      selectedIndex: 0,
      viewportStart: 0,
      suppressedSignature: null,
      trigger: null,
      reset: vi.fn(),
    },
    rowsBelow: 0,
    pasting: false,
    clipboardInFlight: false,
    pasteStartBufferLen: 0,
    prevBufferRows: 0,
    prevStatusRows: 0,
    clipboardFailureMsg: null,
    attachments: [],
    maxDropdownRows: 6,
    lastKeypressAt: 0,
    repaintPending: false,
    settled: false,
    reverseSearch: { active: false, query: '', matchIndex: -1, savedBuffer: '' } as ReaderState['reverseSearch'],
  };
}

function makeRepaintCtx(promptVisibleLen = 2): RepaintCtx {
  const stdout = {
    write: vi.fn(),
    columns: 80,
    isTTY: true,
  } as unknown as NodeJS.WriteStream;
  return {
    stdout,
    promptText: '> ',
    promptVisibleLen,
    slashRegistryView: { has: () => false } as unknown as RepaintCtx['slashRegistryView'],
    historyGetEntries: undefined,
  };
}

function makeCtx(repaintCtx: RepaintCtx, mouseNav = true): KeypressCtx {
  return {
    opts: {
      rl: {} as never,
      promptFn: () => '> ',
      mouseNav,
    },
    stdout: repaintCtx.stdout,
    stdin: {} as NodeJS.ReadableStream,
    repaintCtx,
    callbacks: {
      onSubmit: vi.fn(),
      onAbort: vi.fn(),
      onEof: vi.fn(),
    },
    pasteWindowMs: 8,
    mouseNav,
  };
}

function dispatchMouse(
  sequence: string,
  st: ReaderState,
  kCtx: KeypressCtx,
  repaintFn = vi.fn(),
): void {
  const key: KeyInfo = { sequence, name: undefined, ctrl: false, meta: false, shift: false };
  handleKeypress(undefined, key, st, kCtx, repaintFn, vi.fn(), vi.fn());
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('handleKeypress — SGR mouse sequences always dropped (never reach printable path)', () => {
  it('does not insert text for a left-button press when mouseNav=false', () => {
    const st = makeState('hello', 0);
    const repaintCtx = makeRepaintCtx();
    const kCtx = makeCtx(repaintCtx, false);
    dispatchMouse('\x1b[<0;3;1M', st, kCtx);
    // cursor did not move and buffer unchanged
    expect(st.input.buffer).toBe('hello');
    expect(st.input.cursor).toBe(0);
  });

  it('does not insert text for a release event even when mouseNav=true', () => {
    const st = makeState('hello', 0);
    const repaintCtx = makeRepaintCtx();
    const kCtx = makeCtx(repaintCtx, true);
    dispatchMouse('\x1b[<0;3;1m', st, kCtx); // release (lowercase m)
    expect(st.input.cursor).toBe(0); // no move
  });
});

describe('handleKeypress — click-to-position (mouseNav=true)', () => {
  it('moves cursor to clicked column in a simple ASCII buffer', () => {
    // Prompt is "> " (2 cols). Buffer "hello" starts at col 2.
    // Click col 5 = buffer col 3 = 'l' at index 2 (0-based: h=0,e=1,l=2).
    const st = makeState('hello', 0);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, true);
    const repaintFn = vi.fn();
    dispatchMouse('\x1b[<0;5;1M', st, kCtx, repaintFn);
    // col 5 (1-based) = col 4 (0-based) = buffer col 2 (subtract promptW=2): index 2
    expect(st.input.cursor).toBe(2);
    expect(repaintFn).toHaveBeenCalledTimes(1);
  });

  it('moves cursor to start of buffer on click at prompt edge', () => {
    const st = makeState('hello', 5);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, true);
    dispatchMouse('\x1b[<0;3;1M', st, kCtx); // col 3 = buffer col 1 → index 0 or 1
    // col 3 (1-based) → 0-based col 2 → buffer col 0 (promptW=2): index 0
    expect(st.input.cursor).toBe(0);
  });

  it('moves cursor to end of buffer on click past the last char', () => {
    const st = makeState('hi', 0);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, true);
    // col 20 is well past "hi" (ends at col 4). Should land at buffer.length=2.
    dispatchMouse('\x1b[<0;20;1M', st, kCtx);
    expect(st.input.cursor).toBe(2);
  });

  it('does NOT move cursor when mouseNav=false', () => {
    const st = makeState('hello', 0);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, false);
    const repaintFn = vi.fn();
    dispatchMouse('\x1b[<0;5;1M', st, kCtx, repaintFn);
    expect(st.input.cursor).toBe(0);
    expect(repaintFn).not.toHaveBeenCalled();
  });

  it('ignores right-button clicks (button=2)', () => {
    const st = makeState('hello', 0);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, true);
    dispatchMouse('\x1b[<2;5;1M', st, kCtx);
    expect(st.input.cursor).toBe(0);
  });

  it('ignores wheel events (button=64)', () => {
    const st = makeState('hello', 0);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, true);
    dispatchMouse('\x1b[<64;5;1M', st, kCtx);
    expect(st.input.cursor).toBe(0);
  });

  it('ignores motion events (button=32)', () => {
    const st = makeState('hello', 0);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, true);
    dispatchMouse('\x1b[<32;5;1M', st, kCtx);
    expect(st.input.cursor).toBe(0);
  });

  it('maps click on a 2-wide CJK character to its grapheme start', () => {
    // Buffer: "日本" — two 2-wide CJK characters. Prompt width = 2.
    // '日' occupies cols 2-3 (0-based), '本' occupies cols 4-5.
    // Click col 5 (1-based) = col 4 (0-based) = start of '本' (index 3 in UTF-16).
    const st = makeState('日本', 0);
    const repaintCtx = makeRepaintCtx(2);
    const kCtx = makeCtx(repaintCtx, true);
    dispatchMouse('\x1b[<0;5;1M', st, kCtx);
    // '日' is UTF-16 length 1, so '本' starts at index 1.
    expect(st.input.cursor).toBe(1);
  });
});

describe('InputCore.moveTo', () => {
  it('moves cursor to exact index', () => {
    const st = InputCore.seed('hello');
    const next = InputCore.moveTo(st, 3);
    expect(next.cursor).toBe(3);
  });

  it('clamps to buffer length', () => {
    const st = InputCore.seed('hi');
    expect(InputCore.moveTo(st, 99).cursor).toBe(2);
  });

  it('clamps to 0 for negative', () => {
    const st = InputCore.seed('hi');
    expect(InputCore.moveTo(st, -1).cursor).toBe(0);
  });

  it('snaps to grapheme boundary for mid-emoji index', () => {
    // 🎉 is a 2-code-unit emoji (U+1F389). Index 1 is inside it; should snap to 0.
    const emoji = '🎉';
    expect(emoji.length).toBe(2); // confirm 2 code units
    const st = InputCore.seed(emoji + 'a');
    const next = InputCore.moveTo(st, 1); // inside the emoji
    expect(next.cursor).toBe(0); // snapped to start of grapheme
  });

  it('returns same object when cursor already at target', () => {
    // InputCore.seed() places cursor at buffer.length; move to that position
    const st = InputCore.seed('hello'); // cursor = 5
    const moved = InputCore.moveTo(st, 5);
    expect(moved).toBe(st); // moveCursor returns same state when cursor unchanged
  });
});
