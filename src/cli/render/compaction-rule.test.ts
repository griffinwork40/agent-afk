import { afterEach, describe, expect, it, vi } from 'vitest';
import { displayWidth, stripAnsi } from '../display.js';
import { compactionRule, fitCompactionRule } from './compaction-rule.js';

const SUMMARY = ['Earlier turns summarized', '~31k tokens freed', '4 tool results cleared', '6s'];
const CLEARED = ['Cleared 12 old tool results', '~180 KB freed', '6s'];

describe('fitCompactionRule', () => {
  it.each<[number, string[], string]>([
    [120, SUMMARY, '  ─── Earlier turns summarized · ~31k tokens freed · 4 tool results cleared · 6s ───'],
    [80, SUMMARY, '  ─── Earlier turns summarized · ~31k tokens freed · 4 tool results cleared ───'],
    [60, SUMMARY, '  ─── Earlier turns summarized · ~31k tokens freed ───'],
    [40, SUMMARY, '  ─── Earlier turns summarized ───'],
    [24, SUMMARY, '  ─ Earlier turns su… ─'],
    [120, CLEARED, '  ─── Cleared 12 old tool results · ~180 KB freed · 6s ───'],
    [80, CLEARED, '  ─── Cleared 12 old tool results · ~180 KB freed · 6s ───'],
    [60, CLEARED, '  ─── Cleared 12 old tool results · ~180 KB freed · 6s ───'],
    [40, CLEARED, '  ─── Cleared 12 old tool results ───'],
    [24, CLEARED, '  ─ Cleared 12 old t… ─'],
  ])('fits %i columns', (width, segments, expected) => {
    // The terminal's last column stays free, so the budget is width - 1.
    const rule = fitCompactionRule(segments, width - 1);
    expect(rule).toBe(expected);
    expect(displayWidth(rule)).toBeLessThan(width);
  });

  it.each([[120], [80], [60], [40], [24]])('renders a lone first segment at %i columns', (width) => {
    for (const first of [SUMMARY[0]!, CLEARED[0]!]) {
      const rule = fitCompactionRule([first], width - 1);
      expect(rule).toMatch(/^ {2}─.*─$/);
      if (width >= 40) expect(rule).toBe(`  ─── ${first} ───`);
      expect(displayWidth(rule)).toBeLessThan(width);
    }
  });

  it('never exceeds any width, including absurd ones and wide glyphs', () => {
    for (let width = 1; width <= 130; width++) {
      for (const segments of [SUMMARY, CLEARED, ['要約しました要約しました要約', '自由']]) {
        expect(displayWidth(fitCompactionRule(segments, width))).toBeLessThanOrEqual(width);
      }
    }
  });
});

describe('compactionRule', () => {
  const columns = process.stdout.columns;
  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true });
  });

  it('fits the live terminal, and the content band when centered', () => {
    Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
    expect(stripAnsi(compactionRule(SUMMARY))).toBe('  ─── Earlier turns summarized · ~31k tokens freed ───');
    vi.stubEnv('AFK_CENTER_CONTENT', '1');
    vi.stubEnv('AFK_TEXT_MEASURE', '40');
    // Margin 10 is painted by the compositor; the rule itself stays inside the 40-column measure.
    expect(stripAnsi(compactionRule(SUMMARY))).toBe('  ─── Earlier turns summarized ───');
  });
});
