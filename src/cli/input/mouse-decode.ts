/**
 * SGR mouse sequence decoder for the REPL input reader.
 *
 * The SGR extended mouse protocol (enabled by `\x1b[?1000h\x1b[?1006h`) encodes
 * mouse events as:
 *
 *   `\x1b[<Cb;Cx;CyM`  — button press (final byte `M`)
 *   `\x1b[<Cb;Cx;Cym`  — button release (final byte `m`)
 *
 * where `Cb` is the button+modifier bitmask (0 = left button press), `Cx` is
 * the 1-based terminal column, and `Cy` is the 1-based terminal row.
 *
 * We only care about left-button press events (button byte `0`) for
 * click-to-position; all other events are parsed but ignored by the caller.
 *
 * **Why a separate module**: the decoder is pure and has no I/O, so it can be
 * unit-tested in isolation without a TTY. The raw-mode module and the keypress
 * dispatcher import only what they need — keeping the coupling explicit and the
 * 350-line ceiling unbreached on the larger files.
 *
 * **Modifier tradeoff**: when mouse reporting is active, the terminal intercepts
 * mouse events and stops forwarding them to the native selection layer — so
 * native text selection and scroll wheel may not work as expected. Holding
 * **Shift** (or **Option** on some macOS terminals) usually bypasses the mouse
 * protocol and restores native selection. This is an unavoidable tradeoff of
 * any in-process mouse reporting and is why this feature is opt-in (off by
 * default via `interactive.mouseNav`).
 */

/** SGR mouse sequence pattern: `ESC[<Cb;Cx;CyM` or `ESC[<Cb;Cx;Cym` */
const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;

/** Decoded SGR mouse event. */
export interface MouseEvent {
  /** Raw button+modifier bitmask from the SGR sequence. */
  button: number;
  /** 1-based terminal column where the event occurred. */
  col: number;
  /** 1-based terminal row where the event occurred. */
  row: number;
  /** `true` for press (`M`), `false` for release (`m`). */
  press: boolean;
}

/**
 * Attempt to parse `sequence` as an SGR mouse event.
 * Returns `null` when the sequence does not match the SGR mouse pattern.
 *
 * Call this in the keypress handler BEFORE other sequence checks so that
 * mouse sequences never fall through to the printable-character path.
 */
export function parseSgrMouseSequence(sequence: string): MouseEvent | null {
  const m = SGR_MOUSE_RE.exec(sequence);
  if (!m) return null;
  return {
    button: parseInt(m[1]!, 10),
    col: parseInt(m[2]!, 10),
    row: parseInt(m[3]!, 10),
    press: m[4] === 'M',
  };
}

/**
 * Returns `true` when `sequence` matches the SGR mouse pattern (press or
 * release), regardless of button. Use this as a cheap guard to drop any
 * mouse sequence that is not a left-button press without fully parsing it.
 */
export function isSgrMouseSequence(sequence: string): boolean {
  return SGR_MOUSE_RE.test(sequence);
}

/** Button bitmask value for a plain left-button press (no modifiers). */
export const SGR_LEFT_BUTTON = 0;

/**
 * Returns `true` when `ev` is a plain left-button press event. The button
 * byte encodes modifiers in bits 2–5 (shift=4, meta=8, ctrl=16); we test
 * only the low 2 bits so shift-click is still classified as a left-button
 * press. Bit 6 (32) marks motion events — we exclude those so drags do not
 * move the cursor.
 */
export function isLeftButtonPress(ev: MouseEvent): boolean {
  // Bit 6 (value 32) = motion; bit 7 (value 64) = wheel. Exclude both.
  const isMotionOrWheel = (ev.button & 0b1100000) !== 0;
  const isLeftButton = (ev.button & 0b11) === 0;
  return ev.press && isLeftButton && !isMotionOrWheel;
}
