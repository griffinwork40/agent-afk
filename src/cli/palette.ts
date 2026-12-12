/**
 * Semantic color palette for the interactive CLI.
 *
 * Centralizes all chalk calls behind named roles so that tone adjustments
 * happen in one place instead of scattered across interactive.ts / render.ts
 * / formatter.ts. Downstream modules import `palette.user`, `palette.tool`,
 * etc. — never raw chalk.
 *
 * Philosophy: four color families, each tuned for a specific visual role.
 *   - Brand tones carry identity (banner, prompt, top-level headings).
 *   - User tones mark what the user said or is about to say. Cyan is
 *     reserved for user identity ONLY — never for chrome or structure.
 *   - Tool tones mark agent activity (tool calls, results, file refs).
 *   - Meta tones carry low-priority information (stats, dim hints,
 *     structural scaffolding like diff hunk headers).
 *
 * Info sky blue is reserved for the ambient-notice channel ONLY (ℹ
 * messages, status cards, daemon banners). It is NOT a generic "secondary
 * blue" — anything that wants a second blue should use `fileRef`
 * (steel-blue) instead.
 *
 * ## Output quality principles
 *
 * Every user-facing surface routes through this palette. These principles
 * govern how:
 *   - Errors guide, not just report. Every error should answer: what
 *     happened, why, and what the user should do next.
 *   - State changes are narrated. Success, failure, and side effects
 *     are always confirmed — silent success is a bug.
 *   - Consistency is a contract. The same palette roles, emoji markers,
 *     and output patterns apply across CLI, Telegram, and daemon.
 *   - Fast to first signal. Long operations show a progress indicator
 *     within 100ms — never leave the user wondering if it is running.
 *
 * ## Theming (dark / light / umber)
 *
 * `palette` is a LIVE view over the active theme. Three themes are
 * defined — `darkPalette` (the canonical tones), `lightPalette` (the same
 * roles retuned for light-background terminals), and `umberPalette` (the
 * same roles mapped onto the Umber terminal's measured warm palette).
 * `applyTheme()` in `./theme.ts` rewrites `palette`'s members in place, so
 * the ~100 modules that already `import { palette }` pick up the new tones
 * on their next render with zero code changes.
 *
 * The tones themselves are plain data in `./palettes/{dark,light,umber}.ts`:
 * one `Tone` per role, colours as `#RRGGBB` only. This module turns each
 * table into chalk styles and owns the live view. A new theme is a new
 * table there plus one `buildTheme()` line here. Role documentation lives
 * on the dark table, and `palette.design.test.ts` checks the colours
 * (contrast, separation, colour-blind safety).
 *
 * Invariant: `palette` keeps the SAME object identity across a theme swap —
 * only its member chalk instances change. Consumers therefore MUST access
 * `palette.<role>` at render time (call site) and MUST NOT capture a member
 * into a module-level const at import time, or they will freeze to whatever
 * theme was active at module load. The sole historical exception was
 * `syntax-theme.ts`, which was made lazy (`buildSyntaxTheme()`) for exactly
 * this reason.
 *
 * Invariant: every theme is built from the shared default `chalk` export
 * (never `new Chalk({ level })`), so `chalk.level = 0` (NO_COLOR / CI /
 * non-TTY, set in `color-config.ts`) strips color from every theme's
 * instances too — a level of 0 short-circuits to the bare string at CALL
 * time, whatever level the builder was created at.
 *
 * Invariant: `configureColor()` may only ever LOWER `chalk.level` (to 0), and
 * must never raise it. Unlike the level-0 strip, the color-SPACE choice is
 * resolved when `chalk.hex()` is CALLED — i.e. at this module's evaluation —
 * so a builder created while chalk auto-detected level 1 emits the 16-color
 * approximation forever, even if `chalk.level` is set to 3 afterwards. That
 * silently collapses distinct theme hexes onto the same escape (umber's
 * `#D7AA32` warning and dark's `chalk.yellow` both become `ESC[33m`), making
 * two themes look identical. Raising the level therefore requires setting
 * `FORCE_COLOR` in the environment BEFORE chalk is imported — which is
 * exactly why `configureColor()` returns early when it sees `FORCE_COLOR`
 * rather than translating it into a `chalk.level` assignment.
 */

import chalk, { type ChalkInstance } from 'chalk';
import { darkTones, type ThemeTones } from './palettes/dark.js';
import { lightTones } from './palettes/light.js';
import { umberTones } from './palettes/umber.js';
import type { Tone, Ansi16Slot, Ansi16BgSlot } from './palettes/tones.js';
import { nearestAnsi256 } from './palettes/ansi256.js';

/**
 * Explicit map from each `Ansi16Slot` name to the chalk getter that applies
 * it as a foreground colour.  Replaces a dynamic string index on ChalkInstance
 * so the mapping is auditable and type-safe.
 */
const ANSI16_FG: Record<Ansi16Slot, (s: ChalkInstance) => ChalkInstance> = {
  black:       s => s.black,
  red:         s => s.red,
  green:       s => s.green,
  yellow:      s => s.yellow,
  cyan:        s => s.cyan,
  white:       s => s.white,
  blackBright: s => s.blackBright,
};

/**
 * Explicit map from each `Ansi16BgSlot` name to the chalk getter that applies
 * it as a background colour.
 *
 * No current tone populates `ansi16.bg`, so the `slot?.bg` branch in
 * `toStyle` below is unreachable in production. This map and that branch are
 * infrastructure for a future theme chip that needs an explicit 16-colour
 * background slot — see `Ansi16BgSlot` in `./palettes/tones.ts` for the
 * rationale and the `bgBlue` asymmetry note.
 */
const ANSI16_BG: Record<Ansi16BgSlot, (s: ChalkInstance) => ChalkInstance> = {
  bgBlack:         s => s.bgBlack,
  bgRed:           s => s.bgRed,
  bgGreen:         s => s.bgGreen,
  bgYellow:        s => s.bgYellow,
  bgCyan:          s => s.bgCyan,
  bgWhite:         s => s.bgWhite,
  bgBlackBright:   s => s.bgBlackBright,
  bgRedBright:     s => s.bgRedBright,
  bgGreenBright:   s => s.bgGreenBright,
  bgYellowBright:  s => s.bgYellowBright,
  bgBlueBright:    s => s.bgBlueBright,
  bgCyanBright:    s => s.bgCyanBright,
  bgWhiteBright:   s => s.bgWhiteBright,
};

/**
 * The styled role set every theme implements. Mapped over the dark tone
 * table, so each `palette.<role>` carries that role's doc comment.
 */
export type ThemePalette = { [K in keyof typeof darkTones]: ChalkInstance };

/** Chalk's colour levels: 0 or 1 is sixteen colours, 2 is 256, 3 is truecolor. */
export type ColorDepth = 0 | 1 | 2 | 3;

/**
 * Turn one tone into a chalk style for a terminal of the given colour depth.
 * Modifiers are applied before colours so the escape order stays
 * `bold/italic/dim, foreground, background`.
 *
 * Truecolor gets the exact hex. At 256 colours each colour becomes its
 * closest-looking fixed palette entry. At 16 colours a tone with an `ansi16`
 * slot uses that slot; the rest fall through to chalk's own rounding.
 */
function toStyle(tone: Tone, depth: ColorDepth): ChalkInstance {
  const slot = depth <= 1 ? tone.ansi16 : undefined;
  let style: ChalkInstance = chalk;
  if (tone.bold) style = style.bold;
  if (tone.italic) style = style.italic;
  if (tone.dim || slot?.dim) style = style.dim;
  if (slot) style = ANSI16_FG[slot.fg](style);
  else if (tone.fg) style = depth === 2 ? style.ansi256(nearestAnsi256(tone.fg)) : style.hex(tone.fg);
  if (slot?.bg) style = ANSI16_BG[slot.bg](style);
  else if (tone.bg) style = depth === 2 ? style.bgAnsi256(nearestAnsi256(tone.bg)) : style.bgHex(tone.bg);
  return style;
}

/**
 * Build the styled role set for a tone table. `depth` defaults to the colour
 * level chalk detected at startup, which is the level these styles are
 * frozen at (see the colour-space invariant in the module header).
 */
export function buildTheme(tones: ThemeTones, depth: ColorDepth = chalk.level): ThemePalette {
  const styled = Object.entries(tones).map(([role, tone]) => [role, toStyle(tone, depth)]);
  return Object.fromEntries(styled) as ThemePalette;
}

/** Canonical dark tones (named export for `theme.ts` + tests). */
export const darkPalette: ThemePalette = buildTheme(darkTones);
/** Light-background tones (named export for `theme.ts` + tests). */
export const lightPalette: ThemePalette = buildTheme(lightTones);
/** Umber-terminal tones (named export for `theme.ts` + tests). */
export const umberPalette: ThemePalette = buildTheme(umberTones);

/**
 * The live palette every consumer imports. Starts on the dark theme;
 * `applyTheme()` (./theme.ts) mutates these members in place on a swap.
 * Keeps a stable object identity — do NOT reassign it.
 */
export const palette: ThemePalette = { ...darkPalette };
