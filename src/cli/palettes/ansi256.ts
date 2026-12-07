/**
 * Map a designed colour onto the fixed 256-colour terminal palette.
 *
 * Terminals limited to 256 colours (macOS Terminal.app before Tahoe, many
 * SSH and multiplexer setups) cannot show an arbitrary `#RRGGBB`. Chalk's
 * built-in conversion rounds each channel to the nearest sixth, which tints
 * near-greys (a slate grey lands on pale cyan) and can reorder lightness.
 * This picks the entry that looks closest instead, by OKLab distance.
 *
 * Only indices 16 to 255 are candidates: the 6x6x6 colour cube and the
 * 24-step grey ramp, whose values are fixed. Indices 0 to 15 are whatever
 * the user's terminal theme assigns, so they are never a faithful match.
 */

import { toOklab, type Hex } from './color-math.js';

type Lab = readonly [number, number, number];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function paletteRgb(index: number): readonly [number, number, number] {
  if (index >= 232) {
    const grey = 8 + (index - 232) * 10;
    return [grey, grey, grey];
  }
  const cube = index - 16;
  return [
    CUBE_LEVELS[Math.floor(cube / 36)]!,
    CUBE_LEVELS[Math.floor(cube / 6) % 6]!,
    CUBE_LEVELS[cube % 6]!,
  ];
}

/** The `#RRGGBB` a 256-colour terminal shows for a fixed palette index (16 to 255). */
export function ansi256ToHex(index: number): Hex {
  if (!Number.isInteger(index) || index < 16 || index > 255) {
    throw new Error(`Not a fixed 256-colour index (16-255): ${index}`);
  }
  const part = (v: number): string => v.toString(16).padStart(2, '0').toUpperCase();
  const [r, g, b] = paletteRgb(index);
  return `#${part(r)}${part(g)}${part(b)}`;
}

let candidates: readonly Lab[] | undefined;
const cache = new Map<string, number>();

/** The fixed 256-colour index (16 to 255) that looks closest to `hex`. */
export function nearestAnsi256(hex: Hex): number {
  const known = cache.get(hex);
  if (known !== undefined) return known;
  candidates ??= Array.from({ length: 240 }, (_, i) => toOklab(ansi256ToHex(i + 16)));
  const target = toOklab(hex);
  let best = 16;
  let bestDistance = Infinity;
  candidates.forEach((lab, i) => {
    const distance = Math.hypot(lab[0] - target[0], lab[1] - target[1], lab[2] - target[2]);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i + 16;
    }
  });
  cache.set(hex, best);
  return best;
}
