#!/usr/bin/env tsx
/**
 * Render the palette tone tables as a standalone HTML page: a sample REPL
 * transcript and a swatch grid for each theme, on each background the theme
 * is checked against. For judging tones by eye before changing them.
 *
 *   pnpm palette:preview [out.html]
 *
 * Writes to the given path, or to `afk-palette-preview.html` in the OS temp
 * directory, and prints where it wrote.
 *
 * Limits: this is HTML, not a terminal. Text that the REPL leaves in the
 * terminal's own foreground is drawn in a fixed neutral, the `dim` modifier
 * is approximated with opacity, and per-tool category colours (which live
 * in `src/cli/tool-category.ts`) are not shown.
 */

import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { darkTones, type ThemeTones } from '../src/cli/palettes/dark.js';
import { lightTones } from '../src/cli/palettes/light.js';
import { umberTones } from '../src/cli/palettes/umber.js';
import type { Hex, Tone } from '../src/cli/palettes/tones.js';
import { apcaContrast } from '../src/cli/palettes/color-math.js';

export interface Panel {
  readonly title: string;
  readonly tones: ThemeTones;
  /** Terminal background. */
  readonly bg: Hex;
  /** Stand-in for the terminal's own foreground. */
  readonly fg: Hex;
}

type Role = keyof ThemeTones;

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function css(tone: Tone): string {
  const rules: string[] = [];
  if (tone.fg) rules.push(`color:${tone.fg}`);
  if (tone.bg) rules.push(`background:${tone.bg}`);
  if (tone.bold) rules.push('font-weight:700');
  if (tone.italic) rules.push('font-style:italic');
  if (tone.dim) rules.push('opacity:.55');
  return rules.join(';');
}

/** A transcript line: alternating role and text. `null` means terminal foreground. */
type Line = readonly (readonly [Role | null, string])[];

const TRANSCRIPT: readonly Line[] = [
  [['brand', '▲ afk'], ['meta', '  v7.4.0 · ~/code/app · main']],
  [],
  [['brand', '> '], ['user', 'why does the session test flake? see '], ['fileRef', '@src/agent/session.ts']],
  [['thinking', '  The failure only shows up in suite order, so start with shared state.']],
  [['chrome', '● Read'], ['toolArg', '(src/agent/session.ts)']],
  [['chrome', '▸ Bash'], ['toolArg', '('], ['toolVerb', 'pnpm'], ['toolArg', ' test src/agent/session.test.ts)']],
  [['spineTone0', '│ '], ['dimCompleted', '41 passed, 1 failed in 3.2s']],
  [['chrome', '▸ Bash'], ['toolArg', '('], ['toolVerbNetwork', 'gh'], ['toolArg', ' run view 5512) '], ['toolVerbDanger', ' rm '], ['toolArg', ' -rf dist']],
  [['spineTone0', '│ '], ['spineTone1', '│ '], ['spineTone2', '│ '], ['activeAgent', '◉ subagent'], ['toolArg', ' verifying the fix']],
  [['chrome', '✎ Edit'], ['toolArg', '(src/agent/session.ts)']],
  [['diffHunk', '  @@ -12,3 +12,3 @@']],
  [['diffRemove', '  - const settleMs = 100;']],
  [['diffAdd', '  + const settleMs = 250;']],
  [['success', '✓ 42 tests passed']],
  [['error', '✗ session.test.ts timed out after 5000ms']],
  [['warning', '⚠ retried once; the first run was slow']],
  [['info', 'ℹ daemon connected']],
  [],
  [['brand', '# Diagnosis']],
  [['heading', '## Cause']],
  [[null, 'The timer is shared across tests, so order decides who wins.']],
  [['brand', '  const'], [null, ' wait = '], ['tool', 'settle'], [null, '('], ['warning', '250'], [null, ', '], ['syntaxString', "'ms'"], [null, '); '], ['meta', '// was 100']],
  [],
  [['meta', '3.2s · 1.2k tokens · $0.04']],
  [['brand', 'opus'], ['meta', ' · '], ['unrestricted', '⚡ unrestricted'], ['meta', ' · '], ['plan', 'plan'], ['meta', ' · '], ['mint', '/mint'], ['meta', ' · '], ['shell', '!ls'], ['meta', ' · '], ['goblin', 'goblin'], ['meta', ' · '], ['caret', '▏']],
];

function renderTranscript(panel: Panel): string {
  return TRANSCRIPT.map((line) =>
    line
      .map(([role, text]) =>
        role === null
          ? escapeHtml(text)
          : `<span style="${css(panel.tones[role])}">${escapeHtml(text)}</span>`,
      )
      .join(''),
  ).join('\n');
}

function renderSwatches(panel: Panel): string {
  const cells: string[] = [];
  for (const role of Object.keys(panel.tones) as Role[]) {
    const tone = panel.tones[role];
    if (!tone.fg) continue;
    const contrast = Math.round(apcaContrast(tone.fg, tone.bg ?? panel.bg));
    cells.push(
      `<span class="sw"><i style="background:${tone.fg}"></i>` +
        `<span style="${css(tone)}">${role}</span> <b>${contrast}</b></span>`,
    );
  }
  return cells.join('');
}

export function renderPanel(panel: Panel): string {
  return (
    `<section><h2>${escapeHtml(panel.title)} <small>${panel.bg}</small></h2>` +
    `<div class="term" style="background:${panel.bg};color:${panel.fg}">` +
    `<pre>${renderTranscript(panel)}</pre>` +
    `<div class="swatches">${renderSwatches(panel)}</div></div></section>`
  );
}

export function renderPage(panels: readonly Panel[], columns = 2): string {
  return `<!doctype html><meta charset="utf-8"><title>afk palette preview</title><style>
body{margin:0;padding:20px;background:#3a3a3a;font:13px/1.5 -apple-system,system-ui,sans-serif;color:#eee}
main{display:grid;grid-template-columns:repeat(${columns},max-content);gap:20px}
h2{font-size:13px;margin:0 0 6px;font-weight:600}h2 small{font-weight:400;opacity:.7}
.term{padding:14px 16px;border-radius:8px;width:620px}
pre{margin:0;font:13px/1.5 "JetBrains Mono",Menlo,Monaco,monospace;white-space:pre}
.swatches{margin-top:14px;display:grid;grid-template-columns:repeat(3,1fr);gap:2px 10px;font:11px/1.5 "JetBrains Mono",Menlo,Monaco,monospace}
.sw{white-space:nowrap}.sw i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
.sw b{font-weight:400;opacity:.55}
</style><main>${panels.map(renderPanel).join('')}</main>`;
}

/** Each theme on the backgrounds `palette.design.test.ts` checks it against. */
export const DEFAULT_PANELS: readonly Panel[] = [
  { title: 'dark on black', tones: darkTones, bg: '#000000', fg: '#D0D0D0' },
  { title: 'dark on GitHub dark', tones: darkTones, bg: '#0D1117', fg: '#D0D0D0' },
  { title: 'dark on Solarized dark', tones: darkTones, bg: '#002B36', fg: '#D0D0D0' },
  { title: 'dark on Nord', tones: darkTones, bg: '#2E3440', fg: '#D8DEE9' },
  { title: 'umber', tones: umberTones, bg: '#19120D', fg: '#D3CDC5' },
  { title: 'light on white', tones: lightTones, bg: '#FFFFFF', fg: '#24292F' },
];

function main(): void {
  const out = process.argv[2] ?? path.join(os.tmpdir(), 'afk-palette-preview.html');
  writeFileSync(out, renderPage(DEFAULT_PANELS));
  console.log(`Wrote ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
