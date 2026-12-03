/**
 * Invariant: afk must emit DECSC/DECRC (`ESC 7` / `ESC 8`) to save and
 * restore the cursor, never the SCO pair `CSI s` / `CSI u`.
 *
 * External constraint (Apple Terminal): Terminal.app does not restore the
 * cursor on `CSI u` after `CSI r` homes it, so StatusLine.stop() stranded the
 * cursor at row 1 and the shell prompt erased the screen on exit.
 *
 * This is deliberately narrow: one known-unsupported sequence in non-test
 * source, not a generic escape-literal lint (docs/tui-invariants.md explains
 * why that would be wrong). Parsers of observed output still accept `CSI s` /
 * `CSI u` (terminal-compositor.lifecycle.observer-csi.test.ts); they match on
 * byte codes, not on these literals, so the scan does not touch them.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURSOR_SAVE, CURSOR_RESTORE } from './cup-frame-renderer.escapes.js';

const SRC_ROOT = fileURLToPath(new URL('..', import.meta.url));

// `\x1b[s` / `\x1b[u` (or the \u001b / \033 spellings) written as a string
// literal: the escape is followed by a closing quote or by another escape.
const SCO_LITERAL_RE = /\\(?:x1[bB]|u001[bB]|033)\[[su](?=['"`\\])/;

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('cursor save/restore form', () => {
  it('pins the shared constants to DECSC / DECRC', () => {
    expect(CURSOR_SAVE).toBe('\x1b7');
    expect(CURSOR_RESTORE).toBe('\x1b8');
  });

  it('no non-test source under src/ emits the SCO CSI s / CSI u literal', () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles(SRC_ROOT)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (SCO_LITERAL_RE.test(line)) {
          offenders.push(`${relative(SRC_ROOT, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('the guard pattern catches the spellings it is meant to catch', () => {
    expect(SCO_LITERAL_RE.test(String.raw`write('\x1b[s')`)).toBe(true);
    expect(SCO_LITERAL_RE.test(String.raw`'\x1b[s' + erase + '\x1b[u'`)).toBe(true);
    expect(SCO_LITERAL_RE.test('`' + String.raw`\x1b[s\x1b[r\x1b[u` + '`')).toBe(true);
    expect(SCO_LITERAL_RE.test(String.raw`"\u001b[u"`)).toBe(true);
    expect(SCO_LITERAL_RE.test(String.raw`write('\x1b[2K')`)).toBe(false);
    expect(SCO_LITERAL_RE.test('// CSI s — save cursor')).toBe(false);
  });
});
