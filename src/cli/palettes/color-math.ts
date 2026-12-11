/**
 * Colour maths for designing and checking palette tones.
 *
 * Pure functions, no dependencies. Used by the palette invariant tests
 * (`palette.design.test.ts`), the swatch script
 * (`scripts/palette-preview.ts`), and `./ansi256.ts`, which matches tones
 * to the 256-colour palette when a theme is built for such a terminal.
 *
 * Three measurements, each answering one design question:
 *   - `apcaContrast`  — can this text be read on that background?
 *   - `deltaE`        — can these two tones be told apart?
 *   - `simulateCvd`   — can they still be told apart with red-green
 *                       colour blindness?
 *
 * Plus `toOklch` / `fromOklch`, the space the tones are specified in.
 * OKLCH is used because equal steps in its L, C and h read as roughly equal
 * steps to the eye, which is not true of hex, RGB or HSL.
 */

export type Hex = `#${string}`;

export interface Oklch {
  /** Perceived lightness, 0 (black) to 1 (white). */
  l: number;
  /** Chroma (colourfulness), 0 for grey, about 0.3 for the most vivid sRGB tones. */
  c: number;
  /** Hue angle in degrees, 0 to 360. */
  h: number;
}

type Rgb = readonly [number, number, number];

/** Parse `#RRGGBB` into 0..255 channels. Throws on anything else. */
export function parseHex(hex: string): Rgb {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Not a #RRGGBB colour: ${hex}`);
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

function toHex(rgb: Rgb): Hex {
  const part = (v: number): string =>
    Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();
  return `#${part(rgb[0])}${part(rgb[1])}${part(rgb[2])}`;
}

function srgbToLinear(v: number): number {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
  return v * 255;
}

function linearRgb(hex: string): Rgb {
  const [r, g, b] = parseHex(hex);
  return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
}

type Lab = readonly [number, number, number];

function linearToOklab([r, g, b]: Rgb): Lab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToLinear([L, a, b]: Lab): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** Convert a hex colour to OKLab `[L, a, b]`. Distances in this space track what the eye sees. */
export function toOklab(hex: string): readonly [number, number, number] {
  return linearToOklab(linearRgb(hex));
}

/** Convert a hex colour to OKLCH. */
export function toOklch(hex: string): Oklch {
  const [l, a, b] = linearToOklab(linearRgb(hex));
  const h = (Math.atan2(b, a) * 180) / Math.PI;
  return { l, c: Math.hypot(a, b), h: h < 0 ? h + 360 : h };
}

/** True when an OKLCH colour lands inside sRGB (no channel clipped). */
export function inGamut({ l, c, h }: Oklch): boolean {
  const rad = (h * Math.PI) / 180;
  const rgb = oklabToLinear([l, c * Math.cos(rad), c * Math.sin(rad)]);
  return rgb.every((v) => v >= -0.0005 && v <= 1.0005);
}

/**
 * Convert OKLCH to hex. Out-of-gamut colours are clipped per channel, which
 * shifts hue; check `inGamut` first when the exact hue matters.
 */
export function fromOklch({ l, c, h }: Oklch): Hex {
  const rad = (h * Math.PI) / 180;
  const [r, g, b] = oklabToLinear([l, c * Math.cos(rad), c * Math.sin(rad)]);
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  return toHex([linearToSrgb(clamp(r)), linearToSrgb(clamp(g)), linearToSrgb(clamp(b))]);
}

/**
 * Perceptual distance between two colours: Euclidean distance in OKLab,
 * scaled by 100. About 2 is a just-noticeable difference side by side;
 * tones that must be told apart at a glance, in small text, want 10 or more.
 */
export function deltaE(a: string, b: string): number {
  const [l1, a1, b1] = linearToOklab(linearRgb(a));
  const [l2, a2, b2] = linearToOklab(linearRgb(b));
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2) * 100;
}

/** WCAG 2 contrast ratio, 1 to 21. Kept for comparison with other tools. */
export function wcagContrast(a: string, b: string): number {
  const lum = (hex: string): number => {
    const [r, g, bl] = linearRgb(hex);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * APCA lightness contrast (the APCA-W3 0.1.9 constants) of `text` on
 * `background`, returned as an absolute Lc value from 0 to about 108.
 *
 * Rough reading for terminal-sized monospace text: 75 is comfortable body
 * text, 60 is fine for content, 45 is the floor for anything meant to be
 * read, 30 is the floor for text that is deliberately recessive.
 */
export function apcaContrast(text: string, background: string): number {
  const y = (hex: string): number => {
    const [r, g, b] = parseHex(hex);
    const lum =
      0.2126729 * (r / 255) ** 2.4 + 0.7151522 * (g / 255) ** 2.4 + 0.072175 * (b / 255) ** 2.4;
    return lum > 0.022 ? lum : lum + (0.022 - lum) ** 1.414;
  };
  const yText = y(text);
  const yBg = y(background);
  if (Math.abs(yBg - yText) < 0.0005) return 0;
  if (yBg > yText) {
    const sapc = (yBg ** 0.56 - yText ** 0.57) * 1.14;
    return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
  }
  const sapc = (yBg ** 0.65 - yText ** 0.62) * 1.14;
  return sapc > -0.1 ? 0 : -(sapc + 0.027) * 100;
}

export type CvdKind = 'protan' | 'deutan';

// Viénot, Brettel & Mollon (1999) dichromat projections, applied in linear RGB.
const CVD_MATRIX: Record<CvdKind, readonly [Rgb, Rgb, Rgb]> = {
  protan: [
    [0.11238, 0.88762, 0],
    [0.11238, 0.88762, 0],
    [0.00401, -0.00401, 1],
  ],
  deutan: [
    [0.29275, 0.70725, 0],
    [0.29275, 0.70725, 0],
    [-0.02234, 0.02234, 1],
  ],
};

/** Simulate how a colour appears with red-green colour blindness. */
export function simulateCvd(hex: string, kind: CvdKind): Hex {
  const rgb = linearRgb(hex);
  const out = CVD_MATRIX[kind].map((row) => row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]);
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  return toHex([
    linearToSrgb(clamp(out[0]!)),
    linearToSrgb(clamp(out[1]!)),
    linearToSrgb(clamp(out[2]!)),
  ]);
}
