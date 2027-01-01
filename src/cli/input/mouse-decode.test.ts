/**
 * Unit tests for `src/cli/input/mouse-decode.ts` (#6064).
 *
 * Strategy: `parseSgrMouseSequence`, `isSgrMouseSequence`, and
 * `isLeftButtonPress` are pure functions with no I/O — tested via direct
 * invocation with synthetic SGR sequences. The tests verify:
 *   - valid press/release parses for left, right, and wheel buttons
 *   - modifier combinations (shift, meta, ctrl)
 *   - motion events are excluded by `isLeftButtonPress`
 *   - non-SGR sequences return null / false
 *   - column > 223 (SGR-only range) are parsed correctly
 */

import { describe, it, expect } from 'vitest';
import {
  parseSgrMouseSequence,
  isSgrMouseSequence,
  isLeftButtonPress,
  SGR_LEFT_BUTTON,
} from './mouse-decode.js';

describe('parseSgrMouseSequence', () => {
  it('parses a plain left-button press at col 5 row 3', () => {
    const ev = parseSgrMouseSequence('\x1b[<0;5;3M');
    expect(ev).toEqual({ button: 0, col: 5, row: 3, press: true });
  });

  it('parses a plain left-button release', () => {
    const ev = parseSgrMouseSequence('\x1b[<0;5;3m');
    expect(ev).toEqual({ button: 0, col: 5, row: 3, press: false });
  });

  it('parses a right-button press (button=2)', () => {
    const ev = parseSgrMouseSequence('\x1b[<2;10;1M');
    expect(ev).toEqual({ button: 2, col: 10, row: 1, press: true });
  });

  it('parses a shift+left-button press (button=4)', () => {
    const ev = parseSgrMouseSequence('\x1b[<4;1;1M');
    expect(ev).toEqual({ button: 4, col: 1, row: 1, press: true });
  });

  it('parses a motion event (button=32)', () => {
    const ev = parseSgrMouseSequence('\x1b[<32;7;2M');
    expect(ev).toEqual({ button: 32, col: 7, row: 2, press: true });
  });

  it('parses a wheel-up event (button=64)', () => {
    const ev = parseSgrMouseSequence('\x1b[<64;1;1M');
    expect(ev).toEqual({ button: 64, col: 1, row: 1, press: true });
  });

  it('parses columns > 223 (SGR extended range)', () => {
    const ev = parseSgrMouseSequence('\x1b[<0;300;1M');
    expect(ev?.col).toBe(300);
  });

  it('returns null for non-SGR sequences', () => {
    expect(parseSgrMouseSequence('\x1b[A')).toBeNull();         // arrow up
    expect(parseSgrMouseSequence('\x1b[200~')).toBeNull();      // bracketed paste
    expect(parseSgrMouseSequence('abc')).toBeNull();
    expect(parseSgrMouseSequence('')).toBeNull();
  });

  it('returns null for X10 mouse sequences (no < prefix)', () => {
    // X10 format: ESC[MXY (3 raw bytes for button/col/row, no < marker)
    expect(parseSgrMouseSequence('\x1b[M \x25\x25')).toBeNull();
  });
});

describe('isSgrMouseSequence', () => {
  it('returns true for press events', () => {
    expect(isSgrMouseSequence('\x1b[<0;5;3M')).toBe(true);
  });

  it('returns true for release events', () => {
    expect(isSgrMouseSequence('\x1b[<0;5;3m')).toBe(true);
  });

  it('returns false for non-mouse sequences', () => {
    expect(isSgrMouseSequence('\x1b[A')).toBe(false);
    expect(isSgrMouseSequence('')).toBe(false);
    expect(isSgrMouseSequence('hello')).toBe(false);
  });
});

describe('isLeftButtonPress', () => {
  it('returns true for a plain left-button press (button=0)', () => {
    expect(isLeftButtonPress({ button: SGR_LEFT_BUTTON, col: 1, row: 1, press: true })).toBe(true);
  });

  it('returns false for a left-button RELEASE', () => {
    expect(isLeftButtonPress({ button: 0, col: 1, row: 1, press: false })).toBe(false);
  });

  it('returns false for right-button press (button=2)', () => {
    expect(isLeftButtonPress({ button: 2, col: 1, row: 1, press: true })).toBe(false);
  });

  it('returns false for middle-button press (button=1)', () => {
    expect(isLeftButtonPress({ button: 1, col: 1, row: 1, press: true })).toBe(false);
  });

  it('returns false for motion event (button=32 — bit 6 set)', () => {
    expect(isLeftButtonPress({ button: 32, col: 1, row: 1, press: true })).toBe(false);
  });

  it('returns false for wheel event (button=64 — bit 7 set)', () => {
    expect(isLeftButtonPress({ button: 64, col: 1, row: 1, press: true })).toBe(false);
  });

  it('returns true for shift+left (button=4) — modifier bits do not block left-button', () => {
    // Shift is bit 2 (value 4). Low 2 bits are still 0b00 = left button.
    // Shift-click should still position the cursor (modifier does not block).
    expect(isLeftButtonPress({ button: 4, col: 1, row: 1, press: true })).toBe(true);
  });

  it('returns true for ctrl+left (button=16) — modifier bits do not block left-button', () => {
    expect(isLeftButtonPress({ button: 16, col: 1, row: 1, press: true })).toBe(true);
  });
});
