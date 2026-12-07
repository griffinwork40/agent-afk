/**
 * Design invariants for the palette tone tables (`src/cli/palettes/`).
 *
 * `palette.test.ts` checks that roles exist and are callable. This file
 * checks that the colours themselves hold up: every tone is fully specified,
 * text can be read on the backgrounds a theme targets, the signal colours
 * can be told apart (including with red-green colour blindness), and the
 * dark neutrals form the ladder `palettes/dark.ts` says they do.
 *
 * Where an existing tone falls short, it is named in a `known*` list below
 * rather than exempted silently. Those lists are compared for equality, so
 * retuning a tone past its floor fails the test until the name is removed:
 * the lists can only shrink.
 */

import { describe, it, expect } from 'vitest';
import { darkTones, type ThemeTones } from './palettes/dark.js';
import { lightTones } from './palettes/light.js';
import { umberTones } from './palettes/umber.js';
import type { Hex, Tone } from './palettes/tones.js';
import {
  apcaContrast,
  deltaE,
  fromOklch,
  simulateCvd,
  toOklch,
  wcagContrast,
} from './palettes/color-math.js';

type Role = keyof ThemeTones;
const ROLES = Object.keys(darkTones) as Role[];

/** Pure style modifiers: no colour by design. */
const MODIFIER_ROLES: readonly Role[] = ['label', 'dim', 'bold', 'italic', 'dimCompleted'];
/** Tree guide lines (`│`). Drawn, not read, so the text floor does not apply. */
const GUIDE_LINE_ROLES: readonly Role[] = ['spineTone0', 'spineTone1', 'spineTone2'];
/** Deliberately quiet text. Held to a floor 10 Lc under ordinary text. */
const RECESSIVE_ROLES: readonly Role[] = ['meta', 'diffHunk'];
const RECESSIVE_ALLOWANCE = 10;

interface Surface {
  readonly bg: Hex;
  /** Minimum APCA Lc for ordinary text on this background. */
  readonly floor: number;
}

interface ThemeSpec {
  readonly tones: ThemeTones;
  readonly surfaces: readonly Surface[];
  /** Text roles currently under the floor on at least one surface. May only shrink. */
  readonly knownUnderFloor: readonly Role[];
  /**
   * Smallest allowed distance between any two of success / error / warning
   * with red-green colour blindness simulated. A regression guard pinned
   * just under each theme's measured value, not a claim that the value is
   * good: 6 is about three just-noticeable differences.
   */
  readonly signalCvdFloor: number;
}

const THEMES: Record<string, ThemeSpec> = {
  dark: {
    tones: darkTones,
    surfaces: [
      // Common dark backgrounds: pure black, GitHub dark, Goblin Portal's Umber, VS Code.
      { bg: '#000000', floor: 45 },
      { bg: '#0D1117', floor: 45 },
      { bg: '#19120D', floor: 45 },
      { bg: '#1E1E1E', floor: 45 },
      // The light end of "dark": Solarized dark, One Dark, Nord. Light text
      // loses about 6 Lc here, so the floor relaxes by 5.
      { bg: '#002B36', floor: 40 },
      { bg: '#282C34', floor: 40 },
      { bg: '#2E3440', floor: 40 },
    ],
    knownUnderFloor: ['fileRef', 'plan', 'thinking'],
    signalCvdFloor: 6,
  },
  light: {
    tones: lightTones,
    surfaces: [
      { bg: '#FFFFFF', floor: 45 },
      { bg: '#FAFAFA', floor: 45 },
      { bg: '#FDF6E3', floor: 45 }, // Solarized light
      { bg: '#EFF1F5', floor: 45 }, // Catppuccin Latte
    ],
    knownUnderFloor: [],
    // Light success and error share a lightness (0.52 vs 0.54), so they sit
    // close together here. Raise this when the light theme is retuned.
    signalCvdFloor: 4,
  },
  umber: {
    tones: umberTones,
    surfaces: [{ bg: '#19120D', floor: 45 }],
    knownUnderFloor: [],
    signalCvdFloor: 8,
  },
};

const lightness = (hex: Hex): number => toOklch(hex).l;

describe('colour maths reference values', () => {
  it('matches published APCA, WCAG and OKLCH figures', () => {
    expect(apcaContrast('#FFFFFF', '#000000')).toBeCloseTo(107.9, 1);
    expect(apcaContrast('#000000', '#FFFFFF')).toBeCloseTo(106.0, 1);
    expect(apcaContrast('#888888', '#FFFFFF')).toBeCloseTo(63.1, 1);
    expect(wcagContrast('#FFFFFF', '#000000')).toBeCloseTo(21, 5);
    const red = toOklch('#FF0000');
    expect(red.l).toBeCloseTo(0.628, 3);
    expect(red.c).toBeCloseTo(0.258, 3);
    expect(red.h).toBeCloseTo(29.2, 1);
  });

  it('round-trips hex through OKLCH', () => {
    for (const hex of ['#E67E4C', '#5B8FA8', '#19120D', '#FFFFFF'] as const) {
      expect(fromOklch(toOklch(hex))).toBe(hex);
    }
  });

  it('collapses pure red and pure green toward one hue under deuteranopia', () => {
    expect(deltaE('#FF0000', '#00FF00')).toBeGreaterThan(50);
    const red = toOklch(simulateCvd('#FF0000', 'deutan'));
    const green = toOklch(simulateCvd('#00FF00', 'deutan'));
    expect(Math.abs(red.h - green.h)).toBeLessThan(5);
  });
});

describe('tone shape', () => {
  it('cannot express a named terminal colour', () => {
    // @ts-expect-error `red` is not a `#RRGGBB` string, so this must not compile.
    const named: Tone = { fg: 'red' };
    expect(named.fg).not.toMatch(/^#[0-9A-F]{6}$/);
  });
});

describe.each(Object.entries(THEMES))('%s theme tones', (_name, spec) => {
  const { tones } = spec;

  it('specifies every colour as #RRGGBB and leaves only the modifier roles colourless', () => {
    const colourless: Role[] = [];
    for (const role of ROLES) {
      const tone = tones[role];
      for (const hex of [tone.fg, tone.bg]) {
        if (hex !== undefined) expect(hex, role).toMatch(/^#[0-9A-F]{6}$/);
      }
      if (tone.fg === undefined && tone.bg === undefined) colourless.push(role);
    }
    expect(colourless.sort()).toEqual([...MODIFIER_ROLES].sort());
  });

  it('keeps text readable on every background the theme targets', () => {
    const under = new Set<Role>();
    for (const role of ROLES) {
      const tone = tones[role];
      // Chips are measured against their own background below. A tone that
      // also carries `dim` has a brightness the terminal decides, so there is
      // nothing fixed to measure; the next test tracks those.
      if (tone.fg === undefined || tone.bg !== undefined || tone.dim) continue;
      if (GUIDE_LINE_ROLES.includes(role)) continue;
      const allowance = RECESSIVE_ROLES.includes(role) ? RECESSIVE_ALLOWANCE : 0;
      for (const { bg, floor } of spec.surfaces) {
        if (apcaContrast(tone.fg, bg) < floor - allowance) under.add(role);
      }
    }
    expect([...under].sort()).toEqual([...spec.knownUnderFloor].sort());
  });

  it('keeps chip text readable on its own background', () => {
    for (const role of ROLES) {
      const tone = tones[role];
      if (tone.fg === undefined || tone.bg === undefined) continue;
      expect(apcaContrast(tone.fg, tone.bg), role).toBeGreaterThanOrEqual(50);
    }
  });

  it('keeps the four signal colours apart', () => {
    const signals = [tones.success.fg!, tones.error.fg!, tones.warning.fg!, tones.info.fg!];
    for (let i = 0; i < signals.length; i++) {
      for (let j = i + 1; j < signals.length; j++) {
        expect(deltaE(signals[i]!, signals[j]!)).toBeGreaterThanOrEqual(14);
      }
    }
  });

  it('keeps success, error and warning apart with red-green colour blindness', () => {
    const trio = [tones.success.fg!, tones.error.fg!, tones.warning.fg!];
    let closest = Infinity;
    for (const kind of ['deutan', 'protan'] as const) {
      const seen = trio.map((hex) => simulateCvd(hex, kind));
      closest = Math.min(
        closest,
        deltaE(seen[0]!, seen[1]!),
        deltaE(seen[0]!, seen[2]!),
        deltaE(seen[1]!, seen[2]!),
      );
    }
    expect(closest).toBeGreaterThanOrEqual(spec.signalCvdFloor);
  });
});

describe('colours whose brightness the terminal still decides', () => {
  it('is limited to the known list', () => {
    // A foreground combined with `dim` is rendered at whatever faintness the
    // terminal applies. Dark and light have none; umber keeps one.
    const found: string[] = [];
    for (const [name, { tones }] of Object.entries(THEMES)) {
      for (const role of ROLES) {
        if (tones[role].fg !== undefined && tones[role].dim) found.push(`${name}.${role}`);
      }
    }
    expect(found).toEqual(['umber.toolArg']);
  });
});

describe('dark neutral ladder', () => {
  const LADDER: readonly Role[] = ['heading', 'toolVerb', 'chrome', 'toolArg', 'meta'];
  // Widened to the shared tone shape so roles can be looked up by name.
  const dark: ThemeTones = darkTones;

  it('steps down in even lightness increments of 0.08 on one slate hue', () => {
    const steps = LADDER.map((role) => toOklch(dark[role].fg!));
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i - 1]!.l - steps[i]!.l).toBeCloseTo(0.08, 2);
    }
    for (const step of steps) {
      expect(step.c).toBeLessThan(0.025);
      expect(Math.abs(step.h - 254)).toBeLessThan(5);
    }
  });

  it('continues downward through the spine tones without crossing', () => {
    const order: readonly Role[] = [...LADDER, 'spineTone0', 'spineTone1', 'spineTone2'];
    const ls = order.map((role) => lightness(dark[role].fg!));
    for (let i = 1; i < ls.length; i++) expect(ls[i]!).toBeLessThan(ls[i - 1]!);
  });

  it('orders the signals error, success, warning by lightness', () => {
    const error = lightness(darkTones.error.fg);
    const success = lightness(darkTones.success.fg);
    const warning = lightness(darkTones.warning.fg);
    expect(success - error).toBeGreaterThan(0.06);
    expect(warning - success).toBeGreaterThan(0.06);
  });
});
