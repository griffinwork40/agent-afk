/**
 * Frame renderers — input line, autocomplete dropdown rows, and hint row —
 * extracted from terminal-compositor.ts. Follows the free-functions-on-host
 * pattern used by src/cli/_lib/stream-renderer-* and the sibling paste/
 * autocomplete modules: TerminalCompositor owns the state; these functions
 * read the narrow {@link RenderHost} slice it passes as `self` and return
 * frame strings. They are pure string-producers — they never mutate compositor
 * state (the caller, `repaint`, owns frame assembly). No behavior change —
 * bodies are moves with `this.` rewritten to `self.`.
 */

import { displayWidth, stripAnsi, truncateDisplayWidth } from './display.js';
import { formatDropdownRow, formatHintRow } from './input/dropdown.js';
import { stripGhostControlChars } from './input/suggest.js';
import { palette } from './palette.js';
import { MAX_DROPDOWN_ROWS } from './terminal-compositor.autocomplete.js';
import {
  inputRowCap,
  inputWindowStart,
  layoutInput,
  paintInputRows,
  type InputLayout,
} from './terminal-compositor.input-layout.js';
import { contentBand, contentMargin } from './render/measure.js';
import type { InputCoreState } from './input-core.js';
import type { AutocompleteState } from './input/autocomplete-state.js';
import type { SubmissionPayload } from './terminal-compositor.types.js';

/**
 * Narrowest TerminalCompositor state slice the frame renderers read. Every
 * field is `readonly`: these functions never mutate compositor state, so a
 * mutable host (the class) satisfies the interface while the contract
 * documents the no-write guarantee.
 */
export interface RenderHost {
  readonly queued: boolean;
  /** Pending submission FIFO — its length drives the `[N queued]` suffix. */
  readonly pendingSubmissions: readonly SubmissionPayload[];
  readonly input: InputCoreState;
  /**
   * Caret blink phase: `false` paints a blanked caret (the off-phase of a
   * pulsing terminal cursor). Absent on minimal mock hosts ⇒ treated as
   * visible, so a host that doesn't model blinking renders a solid caret.
   */
  readonly caretVisible?: boolean;
  readonly activeGhost: string | null;
  readonly autocompleteState?: AutocompleteState;
  readonly formatInputBuffer?: (segment: string) => string;
  readonly promptTextFn: (buffer: string) => string;
  readonly stdout: NodeJS.WriteStream;
}

/**
 * Render the persistent input area: prompt + colorized buffer + inverse-video
 * caret + optional dim inline ghost suffix + optional `[queued]` marker, as
 * '\n'-joined rows that each fit `stdout.columns`. A buffer that fits one row
 * yields one row; longer ones wrap under the prompt (see
 * terminal-compositor.input-layout.ts) and, past `maxRows`, scroll to keep the
 * caret visible.
 */
export function renderInputLine(
  self: RenderHost,
  maxRows = inputRowCap(self.stdout.rows ?? 24),
): string {
  const { buffer, cursor } = self.input;
  const cols = self.stdout.columns ?? 80;
  const margin = contentMargin(cols);
  const promptText = self.promptTextFn(buffer);
  const promptWidth = displayWidth(stripAnsi(promptText));
  const startCol = margin.length + promptWidth;
  const width = Math.max(1, cols - startCol);
  const layout = layoutInput(buffer, cursor, startCol, width);
  // `[queued]` / `[N queued]` suffix while messages are queued mid-stream.
  // Without it, pressing Enter is visually a no-op — the input clears with no
  // signal that the message was committed to the send queue. The dim grey
  // keeps it low-salience so it doesn't compete with the streaming overlay
  // above. Singular `[queued]` for one (preserves the long-standing label);
  // `[N queued]` once additional messages stack up.
  const pendingCount = self.pendingSubmissions.length;
  const suffix =
    pendingCount > 0
      ? '  ' + palette.dim(pendingCount === 1 ? '[queued]' : `[${pendingCount} queued]`)
      : '';
  // Apply the caller-supplied formatter (typically `colorizeInputBuffer`
  // closed over the slash registry) to the text on each side of the caret.
  // The caret character is rendered RAW: passing it through a colorizer would
  // compose ANSI codes on top of the caret SGR.
  const shellMode = buffer.startsWith('!');
  const format = (text: string): string => self.formatInputBuffer?.(text) ?? text;
  const inputRows = paintInputRows(
    buffer, layout, shellMode ? (text) => palette.shell(text) : format, renderCaret(self, layout, format),
  );
  inputRows[layout.caret.row] += renderGhost(self, width - layout.caret.col - 2, suffix !== '');

  // The suffix follows the last visible row, or takes a row of its own when
  // that one is full, so no text is hidden to make room for it.
  let size = Math.min(maxRows, inputRows.length);
  let first = inputWindowStart(inputRows.length, layout.caret.row, size);
  let visible = inputRows.slice(first, first + size);
  if (suffix) {
    const lastWidth = layout.rows[first + size - 1]?.width ?? 0;
    if (lastWidth + displayWidth(stripAnsi(suffix)) <= width) {
      visible[size - 1] += suffix;
    } else if (maxRows > 1) {
      size = Math.min(maxRows - 1, size);
      first = inputWindowStart(inputRows.length, layout.caret.row, size);
      visible = [...inputRows.slice(first, first + size), truncateDisplayWidth(suffix, width)];
    }
  }
  const indent = ' '.repeat(promptWidth);
  return visible.map((row, i) => margin + (i === 0 ? promptText : indent) + row).join('\n');
}

/**
 * The caret cell(s). At end-of-buffer a thin ▏ bar (U+258F, LEFT ONE EIGHTH
 * BLOCK) so the idle cursor reads as a modern line caret rather than a filled
 * block; mid-buffer the character under the cursor in inverse video, so the
 * active position stays legible during editing. A newline or zero-width
 * character has nothing to invert and shows a blank cell.
 *
 * `repaint()` gates on `armed`, so this only runs while we hold raw mode; there
 * is no path where the caret "leaks" a phantom cursor after disarm — every
 * async repaint source (keypress, resize, spinner, caret-blink) is
 * unsubscribed/stopped before `logUpdate.done()` in `disarm()`.
 *
 * Blink: the OFF phase paints a blank cell (end-of-buffer) or the un-inverted
 * character, the same width as the ON phase, so the layout is unaffected by
 * the phase. `caretVisible` absent (minimal mock host) ⇒ solid.
 */
function renderCaret(self: RenderHost, layout: InputLayout, format: (text: string) => string): string {
  const shown = self.caretVisible !== false;
  const { start, end, width } = layout.caret;
  if (start === end) return shown ? palette.caret('▏') : ' ';
  const covered = self.input.buffer.slice(start, end);
  const text = covered === '\t' || covered.endsWith('\n') || displayWidth(covered) === 0
    ? ' '.repeat(width)
    : covered;
  return shown ? palette.caret.inverse(text) : format(text);
}

/**
 * Ghost text: a dim inline completion AFTER the caret, truncated to `budget`
 * cells so it never adds a row. Rendered only when:
 *   1. cursor is at end-of-buffer
 *   2. there is an active ghost that strictly extends the current buffer
 *   3. the dropdown is NOT open (dropdown is its own suggestion UI; ghost defers to it)
 *   4. no [queued] suffix is active (ghost would visually conflict with the suffix)
 *
 * Invariant: an EMPTY buffer is a legitimate ghost state — that is the
 * empty-prompt suggestion (see cli/input/suggest-prompt), the one source
 * allowed to propose a whole next action rather than complete a prefix. The
 * remaining conditions still hold at length 0: the cursor is trivially at
 * end-of-buffer and every string `startsWith('')`, so the prefix-extension
 * guarantee that makes Tab/Right-arrow acceptance safe is unchanged.
 */
function renderGhost(self: RenderHost, budget: number, queued: boolean): string {
  const { buffer, cursor } = self.input;
  if (queued || cursor !== buffer.length || self.autocompleteState?.dropdownOpen) return '';
  const shellGhost = shellModeGhost(buffer);
  const ghost = self.activeGhost;
  const extendsBuffer = ghost !== null && ghost.startsWith(buffer) && ghost.length > buffer.length;
  if (shellGhost === null && !extendsBuffer) return '';
  // Defense-in-depth: strip terminal control sequences / control chars. Tier-2
  // (LLM) text is already sanitized at the suggestion engine, but a Tier-1
  // candidate (e.g. a multi-line history entry) could still carry an embedded
  // newline, which would add a row the layout does not know about.
  const remainder = shellGhost ?? stripGhostControlChars(ghost!.slice(buffer.length));
  // Empty ellipsis: a ghost is a silent hint, not a labelled truncation.
  const truncated = truncateDisplayWidth(remainder, budget, '');
  if (truncated.length === 0) return '';
  return shellGhost !== null ? palette.meta(truncated) : palette.dim(truncated);
}

/** Fixed, non-accepting shell-mode hint rendered in the ghost-text lane. */
function shellModeGhost(buffer: string): string | null {
  if (buffer === '!') return 'command';
  if (!buffer.startsWith('!')) return null;
  if (buffer.startsWith('!&')) {
    return '  (shell: background)';
  }
  return '  (shell)';
}

/**
 * Render dropdown rows for the shared autocomplete state inside the
 * compositor frame. Returns an array of formatted strings (one per visible
 * candidate row) — caller pushes them into the `frameLines` array before
 * handing off to `logUpdate`.
 *
 * Rendering inside the frame keeps `log-update` in sole control of the
 * bottom region of stdout — no sibling writes that would corrupt its
 * line-tracking.
 *
 * Invariant: the returned rows are ordered so the row at the LAST index
 * corresponds to the candidate at `viewportStart` (the lowest visible
 * candidate index, typically the selected one in a fresh open). When
 * pushed into a frame whose last line is the input row, this places the
 * highest-priority match closest to the input — the cursor is touching
 * the most likely completion. Higher candidate indices ascend visually
 * away from the input. See `repaint()` for the frame ordering rationale
 * (input pinned at `rows-1`, dropdown grows upward).
 */
export function renderDropdownRows(self: RenderHost): string[] {
  const ac = self.autocompleteState;
  if (!ac?.dropdownOpen) return [];
  const cols = self.stdout.columns || 80;
  if (cols <= 40) return [];
  // Band width (=== cols when centering is off) so `margin + row` fits.
  const maxWidth = Math.min(contentBand(cols).width - 4, 60);
  const visibleCount = Math.min(
    ac.candidates.length - ac.viewportStart,
    MAX_DROPDOWN_ROWS,
  );
  // Build the visible rows in candidate-index order first, then reverse
  // before returning so the lowest-index (selected-by-default) candidate
  // ends up at the BOTTOM of the rendered block (closest to the input
  // line). Reversing the array is simpler than iterating backwards
  // because the soft-wrap blank-line placeholders must accompany each
  // candidate row as a contiguous group — reversing after building
  // preserves that grouping naturally.
  // Content centering (AFK_CENTER_CONTENT): prepend left margin so the
  // dropdown floats at the same horizontal position as the input line.
  // The dropdown is rendered as frame text starting at column 0 (not
  // cursor-relative), so it needs the same margin the input line gets.
  // Margin from the compositor's own stdout width (never process.stdout), so a
  // mock or secondary stream sees the same band as the rows it is painted on.
  const pad = contentBand(cols).margin;
  const rows: string[] = [];
  for (let i = 0; i < visibleCount; i++) {
    const idx = ac.viewportStart + i;
    const candidate = ac.candidates[idx];
    if (!candidate) continue;
    const rowStr = formatDropdownRow(candidate, idx === ac.selectedIndex, maxWidth, ac.trigger?.kind);
    // Count soft-wraps so the frame height stays accurate.
    // Use displayWidth (not .length) so CJK/emoji candidate rows measure
    // display columns, matching the `cols` variable (also display columns).
    // UTF-16 .length under-counts wide chars and produces ghost/clip artifacts.
    // Invariant: the margin is painted as literal spaces, so the physical
    // height is ceil((margin + width) / cols) — see contentBand().
    const rowWidth = pad.length + displayWidth(stripAnsi(rowStr));
    const softWraps = Math.max(0, Math.ceil(rowWidth / cols) - 1);
    rows.push(pad + rowStr);
    // Push blank placeholders so log-update's line count stays correct
    // on narrow terminals where a single candidate row wraps.
    for (let w = 0; w < softWraps; w++) rows.push('');
  }
  return rows.reverse();
}

/**
 * Render the `↳ <when-to-use>` tooltip row for the currently-selected
 * dropdown candidate. Returns null when the dropdown is closed or the
 * terminal is too narrow; returns an empty string (a reserved blank
 * row) when the selected candidate has no `hint`.
 *
 * In the bottom-pinned frame layout the hint sits BETWEEN the dropdown
 * block and the input row (`dropdown rows → hint → input`), so the
 * tooltip for the selected (bottom-most) dropdown row appears directly
 * below it and directly above the input — the same visual relationship
 * the legacy `reader.ts` rendered when the dropdown lived below the
 * input.
 *
 * Invariant (frame-height stability): when the dropdown is open at all,
 * this function must return a non-null value so the frame's row count
 * stays constant as the user navigates ↑/↓. Many slash commands carry
 * no `hint` field (`/allow-dir`, `/bgsub`, `/keys`,
 * `/stats`, `/worktree`, all `/bgsub:*` variants, etc.), and an
 * earlier version returned null in that case "to avoid wasting a row."
 * The cost of that frugality was a frame that oscillated between N and
 * N+1 rows as the selection crossed hinted ↔ un-hinted boundaries:
 * log-update kept the input row pinned at `rows-1`, so the dropdown
 * above it visibly shifted up by one row each navigation step. The
 * wasted row is the cheaper trade.
 */
export function renderHintRow(self: RenderHost): string | null {
  const ac = self.autocompleteState;
  if (!ac?.dropdownOpen) return null;
  const cols = self.stdout.columns || 80;
  if (cols <= 40) return null;
  const selected = ac.candidates[ac.selectedIndex];
  if (!selected) return null;
  const hintWidth = Math.min(contentBand(cols).width - 4, 80);
  // Reserve the slot with an empty row when the candidate has no hint
  // — formatHintRow returns null there, and a null return from this
  // function would let the row collapse out of the frame.
  // Content centering: prepend left margin so the hint aligns with the
  // dropdown rows and input line.
  const hint = formatHintRow(selected.hint, hintWidth);
  return hint !== null ? contentBand(cols).margin + hint : '';
}
