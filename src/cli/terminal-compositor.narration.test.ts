/**
 * The REPL loans its persistent TerminalCompositor (constructed with the
 * `narration` pull) to each turn's StreamRenderer, so the narration line must
 * be painted through the compositor's own frame, not just SpinnerController.
 */
import { describe, it, expect, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { TerminalCompositor } from './terminal-compositor.js';

type MockStdout = NodeJS.WriteStream & { isTTY: boolean; columns: number; rows: number };
type MockStdin = NodeJS.ReadStream & { isTTY: boolean; isRaw: boolean; setRawMode: ReturnType<typeof vi.fn> };
function makeStdout(cols: number, rows: number): MockStdout {
  const s = new PassThrough() as unknown as MockStdout;
  s.isTTY = true; s.columns = cols; s.rows = rows; return s;
}
function makeStdin(): MockStdin {
  const s = new PassThrough() as unknown as MockStdin;
  s.isTTY = true; s.isRaw = false; s.setRawMode = vi.fn((r: boolean) => { s.isRaw = r; return s; }); return s;
}

async function screen(narration: () => string | undefined): Promise<string[]> {
  const stdout = makeStdout(80, 24);
  const chunks: string[] = [];
  stdout.on('data', (x) => chunks.push(String(x)));
  const c = new TerminalCompositor({ stdout, stdin: makeStdin(), onCancel: vi.fn(), anchorRow: 1, narration });
  await c.arm();
  c.setSpinner({ enabled: true });
  (c as unknown as { repaint(): void }).repaint();
  const term = new HeadlessTerminal({ cols: 80, rows: 24, allowProposedApi: true, convertEol: true });
  await new Promise<void>((r) => term.write(chunks.join(''), r));
  const b = term.buffer.active;
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? '');
  c.setSpinner({ enabled: false });
  await c.disarm();
  return out;
}

describe('TerminalCompositor narration option', () => {
  it('paints the narration string in the spinner row of the composed frame', async () => {
    const lines = await screen(() => 'Tracing the retry layer');
    const row = lines.find((l) => l.includes('Tracing the retry layer'));
    expect(row, lines.join('\n')).toBeDefined();
    expect(row).not.toContain('...');
  });

  it('falls back to the verb row when the callback returns undefined', async () => {
    const lines = await screen(() => undefined);
    expect(lines.some((l) => l.includes('Tracing the retry layer'))).toBe(false);
    expect(lines.some((l) => /\.\.\./.test(l)), lines.join('\n')).toBe(true);
  });
});
