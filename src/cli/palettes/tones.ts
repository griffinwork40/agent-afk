/**
 * The shape of one palette tone.
 *
 * A tone is plain data: an optional foreground, an optional background, and
 * style flags. Colours are `#RRGGBB` strings and nothing else. A named
 * terminal colour (`red`, `white`, `blackBright`) cannot be written as a
 * tone's colour: those resolve to whatever the user's terminal theme assigns
 * to that slot, so a role built on one has no designed appearance. Keeping
 * tones as data also lets tests measure them (contrast, separation) without
 * parsing escape sequences.
 *
 * How a tone reaches the screen depends on what the terminal can show
 * (`buildTheme` in `../palette.ts`):
 *   - truecolor: the exact `#RRGGBB`.
 *   - 256 colours: the closest-looking fixed palette entry (`./ansi256.ts`).
 *   - 16 colours: the slot named in `ansi16` when given. Here the terminal's
 *     sixteen slots are all there is, so naming one IS the design decision;
 *     without it chalk picks a slot by rounding, which can land far off.
 */

import type { Hex } from './color-math.js';

export type { Hex };

/** The foreground terminal colour slots a tone may fall back to on a 16-colour terminal. */
export type Ansi16Slot = 'black' | 'red' | 'green' | 'yellow' | 'cyan' | 'white' | 'blackBright';

/**
 * The background terminal colour slots a tone may fall back to on a 16-colour
 * terminal. These match chalk's `bg*` getter names exactly.
 *
 * `bgBlue` is intentionally absent: the blue slot is overridden to wildly
 * different colours across popular terminal themes (Solarized, Nord, etc.),
 * making it unusable as a designed background chip. `bgBlueBright` is included
 * because it lands more consistently as a recognisable light-blue across those
 * same themes.
 *
 * Note: no current tone populates `ansi16.bg`. The field and this map are
 * infrastructure for a future theme chip whose 16-colour fallback needs an
 * explicit background slot. Until such a tone is added, the `slot?.bg` branch
 * in `toStyle` (palette.ts) is unreachable in production.
 */
export type Ansi16BgSlot =
  | 'bgBlack' | 'bgRed' | 'bgGreen' | 'bgYellow'
  | 'bgCyan' | 'bgWhite' | 'bgBlackBright'
  | 'bgRedBright' | 'bgGreenBright' | 'bgYellowBright' | 'bgBlueBright'
  | 'bgCyanBright' | 'bgWhiteBright';

export interface Tone {
  /** Foreground colour. Omitted for pure style modifiers (`dim`, `bold`, `italic`). */
  readonly fg?: Hex;
  /** Background colour, for chips. */
  readonly bg?: Hex;
  readonly bold?: true;
  readonly italic?: true;
  /**
   * The terminal's faint attribute (SGR 2). How faint is the terminal's
   * choice, so prefer a darker `fg` on the neutral ladder for anything new.
   */
  readonly dim?: true;
  /**
   * Foreground (and optional background) to use instead of `fg`/`bg` when the
   * terminal has only 16 colours.  `dim` here applies on that terminal only.
   *
   * `bg` is optional.  When omitted the tone's `bg` hex falls through to
   * chalk's own rounding — intentional for the current theme chips, where
   * chalk's rounding lands on the correct bright slot.  Add an explicit `bg`
   * slot here to override that rounding.
   */
  readonly ansi16?: { readonly fg: Ansi16Slot; readonly bg?: Ansi16BgSlot; readonly dim?: true };
}
