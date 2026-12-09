/**
 * Shared raw-stdin single-select picker for pre-compositor startup pickers.
 *
 * Runs BEFORE `bootstrapSession` and before the TerminalCompositor is armed,
 * so it owns raw stdin directly for the brief duration of the pick, then
 * restores cooked mode before returning. The compositor is never touched.
 *
 * Both `startup-session-picker.ts` and `startup-project-picker.ts` delegate
 * to `runRawPicker` here rather than duplicating the ANSI/keypress machinery.
 */

import * as readline from 'node:readline';

// ---------------------------------------------------------------------------
// ANSI helpers (avoid importing chalk here — keep this module slim)
// ---------------------------------------------------------------------------

const ESC = '\x1b';
const CURSOR_UP = (n: number): string => `${ESC}[${n}A`;
const ERASE_LINE = `${ESC}[2K\r`;
const CURSOR_HIDE = `${ESC}[?25l`;
const CURSOR_SHOW = `${ESC}[?25h`;
const BOLD = (s: string): string => `${ESC}[1m${s}${ESC}[0m`;
const DIM = (s: string): string => `${ESC}[2m${s}${ESC}[0m`;
const BRAND = (s: string): string => `${ESC}[36m${s}${ESC}[0m`; // cyan

const GLYPH_CURSOR = '▸';
const GLYPH_GUTTER = ' ';

// ---------------------------------------------------------------------------
// Internal state & rendering
// ---------------------------------------------------------------------------

interface PickerState {
  cursor: number;
  options: string[];
  renderedLines: number;
}

/** Render the picker to stdout, erasing the previous frame first. */
function render(state: PickerState, header: readonly string[], footerHint: string): void {
  const lines: string[] = [];
  for (const h of header) lines.push(h);
  for (let i = 0; i < state.options.length; i++) {
    const isCursor = i === state.cursor;
    const glyph = isCursor ? BRAND(GLYPH_CURSOR) : GLYPH_GUTTER;
    // Last option is the sentinel — always dim.
    const isSentinel = i === state.options.length - 1;
    const label = isSentinel
      ? DIM(state.options[i] ?? '')
      : isCursor
        ? BOLD(state.options[i] ?? '')
        : DIM(state.options[i] ?? '');
    lines.push(`  ${glyph} ${label}`);
  }
  lines.push(DIM(`  ${footerHint}`));

  // Erase previous frame (cursor is at end of last render's last line).
  if (state.renderedLines > 0) {
    process.stdout.write(CURSOR_UP(state.renderedLines));
    for (let i = 0; i < state.renderedLines; i++) {
      process.stdout.write(ERASE_LINE);
      if (i < state.renderedLines - 1) process.stdout.write('\n');
    }
    if (state.renderedLines > 1) {
      process.stdout.write(CURSOR_UP(state.renderedLines - 1));
    }
  }

  process.stdout.write(lines.join('\n') + '\n');
  state.renderedLines = lines.length;
}

/** Erase the picker frame and restore cursor to start of first line. */
function erase(renderedLines: number): void {
  if (renderedLines <= 0) return;
  process.stdout.write(CURSOR_UP(renderedLines));
  for (let i = 0; i < renderedLines; i++) {
    process.stdout.write(ERASE_LINE);
    if (i < renderedLines - 1) process.stdout.write('\n');
  }
  if (renderedLines > 1) process.stdout.write(CURSOR_UP(renderedLines - 1));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface RawPickerOptions {
  /** Header lines rendered above the option list. */
  header: readonly string[];
  /** Selectable labels (excluding the sentinel). */
  options: string[];
  /** Label for the final sentinel row, e.g. "Start a new session". */
  sentinelLabel: string;
  /** Footer hint, e.g. "↑/↓ navigate · enter select · esc start new". */
  footerHint: string;
  /** AbortSignal — when aborted the sentinel index is returned. */
  signal: AbortSignal;
}

/**
 * Run a raw-stdin single-select picker.
 *
 * Returns the 0-based index into `options` that was selected, or
 * `options.length` (the sentinel row) on Esc / Ctrl+C / abort.
 */
export async function runRawPicker(opts: RawPickerOptions): Promise<number> {
  const allOptions = [...opts.options, `+ ${opts.sentinelLabel}`];
  const sentinelIdx = allOptions.length - 1;

  const state: PickerState = {
    cursor: 0,
    options: allOptions,
    renderedLines: 0,
  };

  process.stdout.write(CURSOR_HIDE);
  render(state, opts.header, opts.footerHint);

  return new Promise<number>((resolve) => {
    if (opts.signal.aborted) {
      erase(state.renderedLines);
      process.stdout.write(CURSOR_SHOW);
      resolve(sentinelIdx);
      return;
    }

    try { process.stdin.setRawMode?.(true); } catch { /* non-TTY guard */ }
    readline.emitKeypressEvents(process.stdin);
    process.stdin.resume();

    let resolved = false;

    const finish = (idx: number): void => {
      if (resolved) return;
      resolved = true;
      try { process.stdin.setRawMode?.(false); } catch { /* ok */ }
      process.stdin.pause();
      process.stdin.removeListener('keypress', onKey);
      opts.signal.removeEventListener('abort', onAbort);
      erase(state.renderedLines);
      process.stdout.write(CURSOR_SHOW);
      resolve(idx);
    };

    const onAbort = (): void => finish(sentinelIdx);
    opts.signal.addEventListener('abort', onAbort, { once: true });

    const onKey = (
      _char: string | undefined,
      key: { name?: string; ctrl?: boolean; sequence?: string } | undefined,
    ): void => {
      try {
        if (!key) return;
        if (key.ctrl && (key.name === 'c' || key.name === 'd')) {
          finish(sentinelIdx);
          return;
        }
        if (key.name === 'escape') {
          finish(sentinelIdx);
          return;
        }
        if (key.name === 'return') {
          finish(state.cursor);
          return;
        }
        if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
          state.cursor = state.cursor === 0 ? sentinelIdx : state.cursor - 1;
          render(state, opts.header, opts.footerHint);
          return;
        }
        if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
          state.cursor = state.cursor === sentinelIdx ? 0 : state.cursor + 1;
          render(state, opts.header, opts.footerHint);
          return;
        }
      } catch (err) {
        finish(sentinelIdx);
        throw err;
      }
    };

    process.stdin.on('keypress', onKey);
  });
}
