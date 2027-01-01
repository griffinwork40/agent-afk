/**
 * Contrast contract of the theme tokens, measured from globals.css itself:
 * text 4.5:1, field edges and the focus ring 3:1 (WCAG 2.2 AA). Tinted badges
 * draw a colour on a faint wash of itself, so the wash is mixed in first.
 */
/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';

const css = import.meta.glob<string>('./globals.css', { query: '?raw', import: 'default', eager: true })['./globals.css']!;
const a11y = import.meta.glob<string>('./styles/accessibility.css', { query: '?raw', import: 'default', eager: true })['./styles/accessibility.css']!;
const sources = import.meta.glob<string>('./**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });

type Rgb = [number, number, number];
type Tokens = Record<string, string>;
function block(sheet: string, selector: string, having: string): Tokens {
  for (let at = sheet.indexOf(`${selector} {`); at >= 0; at = sheet.indexOf(`${selector} {`, at + 1)) {
    const body = sheet.slice(at, sheet.indexOf('}', at));
    if (body.includes(having)) return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  }
  throw new Error(`no ${selector} block with ${having}`);
}
const themes = {
  light: { ...block(css, ':root', '--background'), ...block(a11y, ':root', '--ansi-red') },
  dark: { ...block(css, '.dark', '--background'), ...block(a11y, '.dark', '--ansi-red') },
  'dark by system': { ...block(css, ':root:not(.light)', '--background'), ...block(a11y, ':root:not(.light)', '--ansi-red') },
};

function rgb(value: string): Rgb {
  if (value.startsWith('#')) return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255) as Rgb;
  const [h, s, l] = value.split(/\s+/).map((v) => parseFloat(v)) as Rgb;
  const lum = l / 100, a = (s / 100) * Math.min(lum, 1 - lum);
  const f = (n: number) => { const k = (n + h / 30) % 12; return lum - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)];
}
function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(theme: Tokens, ink: string, surface: string, wash = 0): number {
  const colour = (name: string): Rgb => { const v = theme[name]; if (!v) throw new Error(`no token --${name}`); return rgb(v); };
  const front = colour(ink), base = colour(surface);
  const back = base.map((v, i) => front[i]! * wash + v * (1 - wash)) as Rgb;
  const [hi, lo] = [luminance(front), luminance(back)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ['background', 'card', 'popover', 'secondary', 'accent'];
/** [text, surfaces it is drawn on, strength of its own wash] */
const TEXT: [string, string[], number][] = [
  ['foreground', SURFACES, 0],
  ['muted-foreground', SURFACES, 0],
  ['accent-foreground', SURFACES, 0],
  ['primary-foreground', ['brand', 'primary'], 0],
  ['status-running', ['card'], 0.2],
  ['status-blocked', ['card', 'background'], 0.2],
  ['status-done', ['card', 'background', 'accent'], 0.15],
  ['status-failed', ['card', 'background'], 0.1],
  ...Object.keys(themes.light).filter((k) => k.startsWith('ansi-')).map((k): [string, string[], number] => [k, ['background', 'card'], 0]),
];
const EDGES: [string, string[]][] = [['input', ['background', 'card', 'popover']], ['ring', SURFACES]];

describe.each(Object.entries(themes))('%s theme', (_name, theme) => {
  it.each(TEXT.flatMap(([ink, on, wash]) => on.map((surface) => [ink, surface, wash] as const)))('%s on %s (wash %s) is readable', (ink, surface, wash) => {
    expect(contrast(theme, ink, surface, wash)).toBeGreaterThanOrEqual(4.5);
  });
  it.each(EDGES.flatMap(([edge, on]) => on.map((surface) => [edge, surface] as const)))('%s against %s is a visible edge', (edge, surface) => {
    expect(contrast(theme, edge, surface)).toBeGreaterThanOrEqual(3);
  });
});

it('the two dark blocks agree, and dark panels use the same values', () => {
  const plain = (t: Tokens) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.replace(/\s*\/\*.*/, '')]));
  expect(plain(themes['dark by system'])).toEqual(plain(themes.dark));
  const panel = block(a11y, '.on-dark', '--color-ring');
  for (const name of ['muted-foreground', 'input', 'ring']) expect(panel[`color-${name}`]).toBe(`hsl(${themes.dark[name as keyof typeof themes.dark]})`);
});

describe('components keep to rules the browser cannot enforce', () => {
  const files = Object.entries(sources).filter(([f]) => !/\.test\.|__test/.test(f));
  const offenders = (pattern: RegExp) => files.flatMap(([f, text]) => (text.match(pattern) ?? []).map((m) => `${f}: ${m}`));
  it('reads the components', () => expect(files.length).toBeGreaterThan(50));
  it('removes no focus ring', () => expect(offenders(/focus(?:-visible)?:outline-none/g)).toEqual([]));
  it('sizes text in rem, so a larger browser font size works', () => expect(offenders(/\btext-\[\d+(?:\.\d+)?px\]/g)).toEqual([]));
  // Left out: an aria-hidden separator dot and a decorative icon.
  it('fades no muted or orange text', () => expect(offenders(/\btext-(?:muted-foreground|brand|primary|status-\w+)\/[1-9]\d?(?!\d)/g)
    .filter((m) => !/session-meter\.tsx: text-muted-foreground\/40|thinking-panel\.tsx: text-brand\/60/.test(m))).toEqual([]));
});
