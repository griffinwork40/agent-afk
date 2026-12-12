/**
 * How tones are rendered at each terminal colour depth (`buildTheme`).
 *
 * A designed `#RRGGBB` only looks as designed on a truecolor terminal. These
 * tests pin what happens below that: 256-colour terminals get the
 * closest-looking fixed palette entry, and 16-colour terminals keep the
 * exact slots the dark theme has always used.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import chalk from 'chalk';
import { buildTheme, type ColorDepth, type ThemePalette } from './palette.js';
import { darkTones, type ThemeTones } from './palettes/dark.js';
import { lightTones } from './palettes/light.js';
import { umberTones } from './palettes/umber.js';
import { ansi256ToHex, nearestAnsi256 } from './palettes/ansi256.js';
import { deltaE, toOklch } from './palettes/color-math.js';

let savedLevel: typeof chalk.level;
beforeEach(() => { savedLevel = chalk.level; });
afterEach(() => { chalk.level = savedLevel; });

/**
 * Build a theme as if chalk had detected `depth` at startup. Chalk fixes a
 * style's colour space when the style is created, so the level has to be
 * set before building, not just before rendering.
 */
function themeAt(tones: ThemeTones, depth: ColorDepth): ThemePalette {
  chalk.level = depth;
  return buildTheme(tones, depth);
}

/** The escape sequence a style emits before its text. */
const opening = (style: (text: string) => string): string => style('|').split('|')[0]!;

describe('nearestAnsi256', () => {
  it('maps a fixed palette colour to itself', () => {
    for (const index of [16, 21, 102, 196, 231, 232, 244, 255]) {
      expect(nearestAnsi256(ansi256ToHex(index))).toBe(index);
    }
  });

  it('only ever picks from the fixed range, never a terminal-defined slot', () => {
    for (const tones of [darkTones, lightTones, umberTones]) {
      for (const tone of Object.values<ThemeTones[keyof ThemeTones]>(tones)) {
        for (const hex of [tone.fg, tone.bg]) {
          if (hex === undefined) continue;
          const index = nearestAnsi256(hex);
          expect(index).toBeGreaterThanOrEqual(16);
          expect(index).toBeLessThanOrEqual(255);
        }
      }
    }
  });

  it('sends a tinted near-grey to a grey, not to a tinted cube colour', () => {
    // Per-channel rounding sends this slate to #87AFAF, a pale teal 11 units away.
    const matched = ansi256ToHex(nearestAnsi256('#7F8790'));
    expect(toOklch(matched).c).toBeLessThan(0.005);
    expect(deltaE('#7F8790', matched)).toBeLessThan(3);
  });

  it('rejects indices outside the fixed range', () => {
    expect(() => ansi256ToHex(7)).toThrow(/16-255/);
    expect(() => ansi256ToHex(256)).toThrow(/16-255/);
  });
});

describe('truecolor (depth 3)', () => {
  it('emits the exact designed colour', () => {
    const dark = themeAt(darkTones, 3);
    expect(opening(dark.meta)).toBe('\x1b[38;2;127;135;144m');
    expect(opening(dark.error)).toBe('\x1b[38;2;255;99;98m');
    expect(opening(dark.heading)).toBe('\x1b[1m\x1b[38;2;228;236;247m');
  });
});

describe('256 colours (depth 2)', () => {
  it('emits the closest-looking palette entry for foreground and background', () => {
    const dark = themeAt(darkTones, 2);
    expect(opening(dark.meta)).toBe(`\x1b[38;5;${nearestAnsi256('#7F8790')}m`);
    expect(opening(dark.toolVerbDanger)).toBe(
      `\x1b[1m\x1b[38;5;${nearestAnsi256('#160D07')}m\x1b[48;5;${nearestAnsi256('#E8913A')}m`,
    );
  });

  it('keeps the dark neutral ladder untinted and in order', () => {
    const ladder = ['heading', 'toolVerb', 'chrome', 'toolArg', 'meta', 'spineTone0', 'spineTone1', 'spineTone2'] as const;
    const shown = ladder.map((role) => toOklch(ansi256ToHex(nearestAnsi256(darkTones[role].fg))));
    for (let i = 0; i < shown.length; i++) {
      expect(shown[i]!.c, ladder[i]).toBeLessThan(0.005);
      if (i > 0) expect(shown[i]!.l, ladder[i]).toBeLessThan(shown[i - 1]!.l);
    }
  });

  it('stays close to the designed tone for every colour in every theme', () => {
    for (const tones of [darkTones, lightTones, umberTones]) {
      for (const tone of Object.values<ThemeTones[keyof ThemeTones]>(tones)) {
        if (tone.fg === undefined) continue;
        expect(deltaE(tone.fg, ansi256ToHex(nearestAnsi256(tone.fg))), tone.fg).toBeLessThan(8);
      }
    }
  });
});

describe('16 colours (depth 0 and 1)', () => {
  // The slots these dark roles used before they had designed colours.
  // On a 16-colour terminal nothing about them may change.
  const DARK_SLOTS: readonly (readonly [keyof ThemeTones, string])[] = [
    ['user', '\x1b[36m'],
    ['toolArg', '\x1b[2m\x1b[37m'],
    ['toolVerb', '\x1b[37m'],
    ['success', '\x1b[32m'],
    ['error', '\x1b[31m'],
    ['warning', '\x1b[33m'],
    ['meta', '\x1b[90m'],
    ['heading', '\x1b[1m\x1b[37m'],
    ['diffAdd', '\x1b[32m'],
    ['diffRemove', '\x1b[31m'],
    ['diffHunk', '\x1b[90m'],
  ];

  it.each(DARK_SLOTS)('dark %s keeps its terminal slot', (role, expected) => {
    expect(opening(themeAt(darkTones, 1)[role])).toBe(expected);
  });

  it('keeps the danger chip ink in its slot and background rounded (black on dark, white on light)', () => {
    // Full opening: bold + fg slot + chalk-rounded bg (bgHex('#E8913A') → \x1b[103m bright-yellow,
    // bgHex('#B85C10') → \x1b[41m red at depth 1).
    expect(opening(themeAt(darkTones, 1).toolVerbDanger)).toBe('\x1b[1m\x1b[30m\x1b[103m');
    expect(opening(themeAt(lightTones, 1).toolVerbDanger)).toBe('\x1b[1m\x1b[37m\x1b[41m');
  });

  it('uses the slot when styles are built before colour is detected (depth 0)', () => {
    // Under NO_COLOR, CI or a pipe, chalk starts at level 0. If colour is
    // enabled afterwards, styles built at 0 must still come out sensible.
    const dark = buildTheme(darkTones, 0);
    chalk.level = 1;
    expect(opening(dark.success)).toBe('\x1b[32m');
  });

  it('applies ansi16.bg slot when a tone provides one (ANSI16_BG path)', () => {
    // No production tone currently wires ansi16.bg — the branch in toStyle is
    // infrastructure for a future chip. This test exercises it via a synthetic
    // tone so the path stays covered and any future breakage is caught.
    // bgCyan = \x1b[46m; fg white = \x1b[37m.
    const syntheticTones: ThemeTones = {
      ...darkTones,
      meta: {
        fg: '#7F8790',
        bg: '#008080',
        ansi16: { fg: 'white', bg: 'bgCyan' },
      },
    };
    const theme = themeAt(syntheticTones, 1);
    // Expected: fg slot (\x1b[37m) then bg slot (\x1b[46m) — no dim or bold on this tone.
    expect(opening(theme.meta)).toBe('\x1b[37m\x1b[46m');
  });
});
