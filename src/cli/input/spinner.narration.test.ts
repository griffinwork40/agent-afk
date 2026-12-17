import { describe, expect, it } from 'vitest';
import { SpinnerController, clampNarration } from './spinner.js';
import { displayWidth, stripAnsi } from '../display.js';
import { SPINNER_VERBS } from '../constants.js';

function render(opts: { workVerb?: () => string | undefined; narration?: () => string | undefined }, cols?: number): string {
  const c = new SpinnerController({ captureMode: false, onTick: () => {}, ...opts });
  c.set({ enabled: true });
  const row = c.renderSpinnerRow(cols);
  c.dispose();
  return stripAnsi(row ?? '');
}

describe('SpinnerController narration slot', () => {
  it('narration beats the tool verb', () => {
    const row = render({ workVerb: () => 'Reading', narration: () => 'Tracing the retry layer' });
    expect(row).toContain('Tracing the retry layer');
    expect(row).not.toContain('Reading');
    expect(row).not.toContain('...');
  });

  it('falls back to the tool verb when narration is undefined', () => {
    expect(render({ workVerb: () => 'Reading', narration: () => undefined })).toContain('Reading...');
  });

  it('falls back to a flavour verb with no verb and no narration', () => {
    const row = render({ narration: () => '' });
    expect(SPINNER_VERBS.some((v) => row.includes(`${v}...`))).toBe(true);
  });

  it('a throwing narration callback does not break rendering', () => {
    const row = render({ workVerb: () => 'Reading', narration: () => { throw new Error('x'); } });
    expect(row).toContain('Reading...');
  });

  it('clamps narration to the available width with an ellipsis', () => {
    const long = 'Investigating '.repeat(10).trim();
    const row = render({ narration: () => long }, 30);
    expect(displayWidth(row)).toBeLessThanOrEqual(30);
    expect(row.endsWith('…')).toBe(true);
  });

  it('clampNarration respects display width for wide glyphs', () => {
    const out = clampNarration('漢字漢字漢字漢字', 7);
    expect(displayWidth(out)).toBeLessThanOrEqual(7);
    expect(out.endsWith('…')).toBe(true);
    expect(clampNarration('short', 0)).toBe('…');
  });

  it('falls back to the verb row when the row is too narrow for a meaningful label (A5)', () => {
    const row = render({ workVerb: () => 'Reading', narration: () => 'Tracing the retry layer' }, 12);
    expect(row).toContain('Reading...');
    expect(row).not.toContain('…');
  });
});
