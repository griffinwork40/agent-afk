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

import { displayWidth, nextGraphemeIndex, stripAnsi, truncateDisplayWidth } from './display.js';
import { formatDropdownRow, formatHintRow } from './input/dropdown.js';
import { stripGhostControlChars } from './input/suggest.js';
import { visualCursorPos, visualRowCount } from './input/echo.js';
import { palette } from './palette.js';
import { MAX_DROPDOWN_ROWS } from './terminal-compositor.autocomplete.js';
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
 * Render the persistent input line: prompt + colorized buffer + inverse-video
 * caret + optional dim inline ghost suffix + optional `[queued]` marker.
 */
export function renderInputLine(self: RenderHost): string {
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
  const rawBefore = self.input.buffer.slice(0, self.input.cursor);
  const cursorEnd = nextGraphemeIndex(self.input.buffer, self.input.cursor);
  const atEnd = self.input.cursor >= self.input.buffer.length;
  // At end-of-buffer show a thin ▏ bar (U+258F, LEFT ONE EIGHTH BLOCK) so
  // the idle cursor reads as a modern line caret rather than a filled block.
  // Mid-buffer the character under the cursor is kept and inverse-video is
  // applied so the active position stays legible during editing.
  const cursorText = atEnd
    ? '▏'
    : self.input.buffer.slice(self.input.cursor, cursorEnd);
  const rawAfter =
    self.input.cursor < self.input.buffer.length
      ? self.input.buffer.slice(cursorEnd)
      : '';
  // Apply the caller-supplied formatter (typically `colorizeInputBuffer`
  // closed over the slash registry) to each segment independently. The
  // caret character is rendered RAW so it stays a single visual
  // cell — passing it through a colorizer would compose ANSI codes on top
  // of the caret SGR and complicate grapheme-width math.
  const shellMode = self.input.buffer.startsWith('!');
  const before = shellMode
    ? palette.shell(rawBefore)
    : (self.formatInputBuffer?.(rawBefore) ?? rawBefore);
  const after = shellMode
    ? palette.shell(rawAfter)
    : (self.formatInputBuffer?.(rawAfter) ?? rawAfter);
  // Caret is always painted (in its visible phase). `repaint()` already gates
  // on `armed`, so this code only runs while we hold raw mode; there is no path
  // where rendering the caret "leaks" a phantom cursor after disarm — every
  // async repaint source (keypress, resize, spinner, caret-blink) is
  // unsubscribed/stopped before `logUpdate.done()` in `disarm()`.
  //
  // Blink: in the OFF phase paint a blank cell (end-of-buffer) or the
  // un-inverted char under the cursor (mid-buffer) so the caret pulses on/off
  // like a terminal cursor. BOTH phases occupy the SAME single cell, so the
  // ghost-suffix budget below (which reserves +1 for the caret cell) is
  // unaffected by the phase. `caretVisible` absent (minimal mock host) ⇒ solid.
  const caretShown = self.caretVisible !== false;
  let caret: string;
  if (caretShown) {
    caret = atEnd ? palette.caret(cursorText) : palette.caret.inverse(cursorText);
  } else if (atEnd) {
    caret = ' ';
  } else {
    caret = self.formatInputBuffer?.(cursorText) ?? cursorText;
  }
  // Ghost text: render a dim inline completion AFTER the caret, only when:
  //   1. cursor is at end-of-buffer (no rawAfter)
  //   2. there is an active ghost that strictly extends the current buffer
  //   3. the dropdown is NOT open (dropdown is its own suggestion UI; ghost defers to it)
  //   4. no [queued] suffix is active (ghost would visually conflict with the suffix)
  //
  // Invariant: the ghost is appended AFTER the caret cell — never interleaved.
  // Truncate to `cols - promptWidth - bufferWidth - 1` so the input line
  // never wraps (wrapping would corrupt DECSTBM scroll-region math).
  const cols = self.stdout.columns ?? 80;
  const ac = self.autocompleteState;
  let ghostSuffix = '';
  const shellGhost = shellModeGhost(self.input.buffer);
  const ghost = self.activeGhost;
  // Invariant: an EMPTY buffer is a legitimate ghost state — that is the
  // empty-prompt suggestion (see cli/input/suggest-prompt), the one source
  // allowed to propose a whole next action rather than complete a prefix. The
  // remaining conditions still hold at length 0: the cursor is trivially at
  // end-of-buffer and every string `startsWith('')`, so the prefix-extension
  // guarantee that makes Tab/Right-arrow acceptance safe is unchanged.
  if (
    !suffix &&
    self.input.cursor === self.input.buffer.length &&
    !ac?.dropdownOpen &&
    (shellGhost !== null || (
      ghost !== null &&
      ghost.startsWith(self.input.buffer) &&
      ghost.length > self.input.buffer.length
    ))
  ) {
    // Defense-in-depth: strip terminal control sequences / control chars from
    // the ghost suffix before rendering. Tier-2 (LLM) text is already
    // sanitized at the suggestion engine, but a Tier-1 candidate (e.g. a
    // multi-line history entry) could still carry an embedded newline that
    // would break the single-line input render and corrupt the DECSTBM
    // scroll-region accounting (see the truncation note below).
    const remainder = shellGhost ?? stripGhostControlChars(ghost!.slice(self.input.buffer.length));
    // Compute available columns: total cols minus what the prompt + buffer
    // already consume. Measure with grapheme/column-aware displayWidth — NOT
    // String.length (UTF-16 code units) — so CJK (2 cells / 1 unit) and emoji
    // (2 cells / surrogate pair) are budgeted by the cells they occupy.
    const marginWidth = contentMargin(cols).length;
    const promptWidth = displayWidth(stripAnsi(self.promptTextFn(self.input.buffer)));
    const bufferWidth = displayWidth(stripAnsi(rawBefore)) + 1; // +1 for caret cell
    // Subtract the centering margin from the budget so the ghost suffix
    // does not push the input line past the terminal edge and cause wrapping.
    const budget = Math.max(0, cols - marginWidth - promptWidth - bufferWidth - 1);
    // truncateDisplayWidth truncates on grapheme boundaries (never splits a
    // surrogate pair) and counts display columns, so the input line never
    // wraps — wrapping would corrupt the DECSTBM scroll-region math. Empty
    // ellipsis: a ghost is a silent hint, not a labelled truncation.
    const truncated = truncateDisplayWidth(remainder, budget, '');
    if (truncated.length > 0) {
      ghostSuffix = shellGhost !== null ? palette.meta(truncated) : palette.dim(truncated);
    }
  }
  // Contract: each physical row of the rendered input MUST fit within
  // stdout.columns so CupFrameRenderer never hard-wraps continuation rows to
  // column 0 (which would corrupt DECSTBM scroll-region accounting, issue #2167).
  //
  // Multiline path (fix for issue #6065): when the buffer is long enough to
  // wrap, renderInputArea() produces multiple physical rows joined by '\n'.
  // Short single-line buffers take the existing clipInputViewport path and
  // produce byte-identical output to the pre-fix behaviour.
  const margin = contentMargin(cols);
  const promptText = self.promptTextFn(self.input.buffer);
  const promptWidth = displayWidth(stripAnsi(promptText));
  const availableWidth = Math.max(0, cols - margin.length - promptWidth);
  const rows = self.stdout.rows ?? 24;
  const inputArea = renderInputArea(
    rawBefore, before, caret, rawAfter, after, ghostSuffix, suffix,
    shellMode, self.formatInputBuffer, availableWidth,
    self.input.buffer, self.input.cursor, promptWidth, cols, rows,
  );
  // The prompt is only prepended to the FIRST physical row; continuation rows
  // are indented to the prompt width with spaces so the buffer text aligns
  // cleanly under the first row's content.
  const promptIndent = ' '.repeat(promptWidth);
  const physicalRows = inputArea.split('\n');
  const assembled = physicalRows
    .map((row, i) => margin + (i === 0 ? promptText : promptIndent) + row)
    .join('\n');
  return assembled;
}

/**
 * Count the number of physical rows renderInputLine() will produce for the
 * current host state. Used by computeViewportLayout() to reserve the correct
 * number of rows in the frame budget BEFORE the input is rendered.
 *
 * Returns 1 for any single-line buffer (the common path). Returns > 1 only
 * when the buffer wraps across multiple physical terminal rows, capped at
 * MAX_INPUT_ROWS to protect the footer region on short terminals.
 */
export function renderInputLineRowCount(self: RenderHost): number {
  const cols = self.stdout.columns ?? 80;
  const rows = self.stdout.rows ?? 24;
  const margin = contentMargin(cols);
  const promptWidth = displayWidth(stripAnsi(self.promptTextFn(self.input.buffer)));
  const availableWidth = Math.max(0, cols - margin.length - promptWidth);
  const rawCount = inputAreaRowCount(self.input.buffer, promptWidth, availableWidth, cols);
  return Math.min(rawCount, maxInputRows(rows));
}

/**
 * Maximum fraction of the terminal height the input area may occupy.
 * Protects the footer / overlay region on short terminals.
 * A very long paste on a 24-row terminal gets at most 8 input rows.
 */
function maxInputRows(terminalRows: number): number {
  return Math.max(1, Math.floor(terminalRows / 3));
}

/**
 * Count the physical rows the input buffer will occupy at `availableWidth`
 * columns. Returns 1 for any single-line buffer that fits on one row.
 *
 * Uses `visualRowCount` from echo.ts which accounts for explicit `\n` splits,
 * soft-wrap at the column boundary, and wide characters (CJK / emoji).
 */
function inputAreaRowCount(
  buffer: string,
  promptWidth: number,
  availableWidth: number,
  cols: number,
): number {
  if (availableWidth <= 0) return 1;
  // visualRowCount returns rows BEYOND the first row (0 = single-line).
  // The column budget for the first row is `availableWidth` (after the prompt);
  // subsequent rows span the full `cols` — but visualRowCount uses the full
  // terminal width for CONTINUATION rows (not availableWidth), so we pass `cols`
  // and `promptWidth` exactly as the repaint layer does.
  return 1 + visualRowCount(buffer, promptWidth, cols);
}

/**
 * Render the input buffer area as one or more physical rows joined by '\n'.
 *
 * Contract:
 *   - Each row MUST fit within `availableWidth` display columns so
 *     CupFrameRenderer never hard-wraps continuation rows to column 0
 *     (which would corrupt DECSTBM scroll-region accounting, issue #2167).
 *   - The caret MUST remain visible: when the cap is hit the visible window
 *     scrolls to keep the cursor row on screen.
 *   - Short single-line buffers (total ≤ availableWidth) are byte-identical
 *     to the pre-fix clipInputViewport result.
 *   - Ghost and suffix appear only on the cursor row; continuation rows
 *     carry no ghost so the line never exceeds availableWidth.
 *   - Returns ONLY the buffer portion (no margin, no prompt); caller prepends
 *     those with appropriate indentation for continuation rows.
 *
 * Invariant: every '\n'-split row satisfies
 *   displayWidth(stripAnsi(row)) ≤ max(1, availableWidth).
 */
function renderInputArea(
  rawBefore: string,
  before: string,
  caret: string,
  rawAfter: string,
  after: string,
  ghostSuffix: string,
  suffix: string,
  shellMode: boolean,
  formatInputBuffer: ((s: string) => string) | undefined,
  availableWidth: number,
  buffer: string,
  cursorIdx: number,
  promptWidth: number,
  cols: number,
  terminalRows: number,
): string {
  // History: clipInputViewport (issue #2167, #2277) enforced single-line by
  // scrolling left when `before + caret` exceeded availableWidth. That kept the
  // cursor visible but hid the start of long or voice-dictated prompts.
  // Issue #6065 replaces the left-scroll with soft-wrap across physical rows.
  //
  // Single-line fast-path: when the whole assembled line fits in availableWidth,
  // return it unchanged — byte-identical to the old clipInputViewport result.
  const beforeWidth = displayWidth(rawBefore);
  const caretWidth = 1;
  const afterWidth = displayWidth(rawAfter);
  const suffixWidth = displayWidth(stripAnsi(suffix));
  const ghostWidth = displayWidth(stripAnsi(ghostSuffix));
  const total = beforeWidth + caretWidth + afterWidth + ghostWidth + suffixWidth;
  if (total <= availableWidth) {
    return before + caret + after + ghostSuffix + suffix;
  }

  // Multiline path: the buffer wraps. Build one physical row per visual line.
  //
  // Strategy: use visualCursorPos / visualRowCount (echo.ts) to map the buffer
  // into physical rows, then render each row independently within availableWidth.
  // The cursor row carries ghost + suffix; other rows carry no adornments.
  const totalRows = inputAreaRowCount(buffer, promptWidth, availableWidth, cols);
  const cap = maxInputRows(terminalRows);
  const { row: cursorRow } = visualCursorPos(buffer, cursorIdx, promptWidth, cols);

  // Vertical scroll: when the physical row count exceeds the cap, keep the
  // cursor row on screen by sliding a window of `cap` rows over the buffer.
  // Teardown (erase) happens before setup (paint) — existing frame-compositor
  // invariant; we only produce the visible rows here, not positioning escapes.
  const visibleRowCount = Math.min(totalRows, cap);
  let scrollOffset = 0;
  if (totalRows > cap) {
    // Clamp: cursor row must be in [scrollOffset, scrollOffset + cap).
    scrollOffset = Math.max(0, Math.min(cursorRow - Math.floor(cap / 2), totalRows - cap));
  }

  // Split the raw buffer into physical rows by splitting on '\n' first (explicit
  // newlines), then chunking each logical line into availableWidth-wide segments.
  // We measure with cols (not availableWidth) for continuation lines — that is
  // what the terminal wraps on — but we clip each segment to availableWidth to
  // prevent CupFrameRenderer from double-wrapping.
  //
  // Invariant: the rendered row list must have exactly `visibleRowCount` entries
  // after scroll-window slicing.
  const physicalRows = buildPhysicalRows(
    buffer, cursorIdx, caret,
    ghostSuffix, suffix, shellMode, formatInputBuffer,
    cols, availableWidth,
  );

  // Apply scroll window.
  const windowRows = physicalRows.slice(scrollOffset, scrollOffset + visibleRowCount);

  return windowRows.join('\n');
}

/**
 * Build the ordered list of physical display rows for the full buffer,
 * without scroll-window slicing. Each entry is a styled string whose
 * display width ≤ availableWidth. The cursor row carries ghost + suffix;
 * other rows are plain styled text.
 *
 * Invariant (ordering): teardown of any prior frame is the caller's
 * responsibility (the frame compositor erases before painting); this
 * function only produces content, never escape sequences.
 */
function buildPhysicalRows(
  buffer: string,
  cursorIdx: number,
  caret: string,
  ghostSuffix: string,
  suffix: string,
  shellMode: boolean,
  formatInputBuffer: ((s: string) => string) | undefined,
  cols: number,
  availableWidth: number,
): string[] {
  // Contract: we build one styled row per physical terminal row the buffer
  // occupies. Physical rows arise from two sources:
  //   1. Explicit '\n' in the buffer (explicit newlines).
  //   2. Soft-wrap: a logical line wider than availableWidth (first row) or
  //      wider than cols (continuation rows) wraps onto the next physical row.
  //
  // We walk the buffer character-by-character, tracking which physical row
  // each character lands on. The cursor character receives the caret styling;
  // all other characters receive before/after styling (re-applied per row).
  // Ghost and suffix are appended only to the cursor row.
  //
  // Simplification: instead of re-deriving visual positions from scratch,
  // we use visualCursorPos to find the cursor's (row, col) and then split
  // the raw buffer into physical rows by measuring each segment with displayWidth.
  //
  // Each logical line (split on '\n') is chunked into runs of characters that
  // fit within the row width (availableWidth for row 0, cols for the rest).
  // The caret replaces the character at cursorIdx on its row.

  const logicalLines = buffer.split('\n');
  const rows: string[] = [];
  let bufIdx = 0; // running UTF-16 index into buffer
  let isFirstRow = true; // first physical row gets promptWidth as a left offset

  for (let li = 0; li < logicalLines.length; li++) {
    const line = logicalLines[li]!;

    // Chunk this logical line into physical rows.
    // Row 0 of the whole input is narrower by promptWidth (the prompt consumes
    // those columns); all other rows start at column 0.
    let charOff = 0; // character offset within `line`

    while (charOff <= line.length) {
      const rowWidth = isFirstRow ? availableWidth : cols;
      // Collect characters for this physical row until we'd exceed rowWidth.
      let rowRaw = '';
      let rowDisplayW = 0;
      let rowCharStart = charOff;

      while (charOff < line.length) {
        // Measure the next grapheme's display width before appending.
        // We approximate by looking at the next code point; for exact CJK/emoji
        // accounting we measure the full accumulated prefix width after each char.
        const ch = line[charOff]!;
        const chWidth = displayWidth(ch);
        if (rowDisplayW + chWidth > rowWidth && rowDisplayW > 0) break;
        rowRaw += ch;
        rowDisplayW += chWidth;
        charOff++;
      }

      const rowGlobalStart = bufIdx + rowCharStart;
      const rowGlobalEnd = bufIdx + charOff;

      // Determine if the cursor falls on this physical row.
      const cursorOnRow = cursorIdx >= rowGlobalStart && cursorIdx <= rowGlobalEnd;

      let rowStr: string;
      if (cursorOnRow) {
        // Split rowRaw at the cursor position within this row.
        const cursorInRow = cursorIdx - rowGlobalStart;
        const cursorInRowClamped = Math.min(cursorInRow, rowRaw.length);
        const rawRowBefore = rowRaw.slice(0, cursorInRowClamped);
        const atEnd = cursorIdx >= buffer.length;
        const cursorChar = atEnd ? '' : (buffer[cursorIdx] ?? '');
        const rawRowAfter = atEnd ? '' : rowRaw.slice(cursorInRowClamped + cursorChar.length);

        const styledBefore = shellMode
          ? palette.shell(rawRowBefore)
          : (formatInputBuffer?.(rawRowBefore) ?? rawRowBefore);
        const styledAfter = shellMode
          ? palette.shell(rawRowAfter)
          : (formatInputBuffer?.(rawRowAfter) ?? rawRowAfter);

        // Ghost + suffix only appear on the cursor row.
        // Clip to remaining width so this row never exceeds availableWidth.
        const usedWidth = displayWidth(rawRowBefore) + 1 + displayWidth(rawRowAfter);
        const suffixW = displayWidth(stripAnsi(suffix));
        const ghostBudget = Math.max(0, rowWidth - usedWidth - suffixW);
        const visibleGhost = displayWidth(stripAnsi(ghostSuffix)) <= ghostBudget
          ? ghostSuffix
          : '';
        rowStr = styledBefore + caret + styledAfter + visibleGhost + suffix;
      } else {
        // Non-cursor row: styled but no caret/ghost/suffix.
        rowStr = shellMode
          ? palette.shell(rowRaw)
          : (formatInputBuffer?.(rowRaw) ?? rowRaw);
      }

      rows.push(rowStr);
      isFirstRow = false;

      // If charOff reached the end of the logical line, move to the next.
      if (charOff >= line.length) break;
    }

    // Advance past this logical line + '\n' separator.
    bufIdx += line.length + (li < logicalLines.length - 1 ? 1 : 0);
  }

  // Guard: always return at least one row.
  if (rows.length === 0) rows.push(caret);
  return rows;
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
