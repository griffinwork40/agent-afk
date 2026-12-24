# click-to-position (#6064) — Goibniu Live Spec

```yaml
spec_format: live-spec v0.2.0
title: Click-to-position cursor in the REPL input line
slug: click-to-position-goibniu
issue: "#6064"
status: review
surface_type: tui
operator_facing: true
complexity: standard
author: Goibniu (Dragonlight craftsman agent)
date: 2026-12-23
companion_spec: specs/click-to-position-afk-live-spec.md
depends_on_spec: none (independent of #6065; #6065 extends the hit test to multi-row — see multiline-input-goibniu-live-spec.md TM-006)
```

## Description

A left click on a cell of the live input line moves the editing cursor to the grapheme
under that cell. Mouse reporting uses DEC private modes 1000 (button press/release)
and 1006 (SGR extended coordinates). The terminal is put in that mode when the
compositor arms and taken out of it whenever the compositor stops owning the TTY.

### Craftsman findings (verified against the code, 2026-12-23)

1. **Node readline does NOT deliver an SGR mouse report as one keypress.** Verified empirically
   on Node v24.14.1 with `emitKeypressEvents(stream, { escapeCodeTimeout: 50 })` (the same call
   `emitKeypressEventsImmediateEscape` makes, `src/cli/input/emit-keypress.ts:45-47`). Writing
   `\x1b[<0;10;5M` produced eight keypress events:
   `{seq:'\x1b[<', name:undefined}`, `'0'`, `';'`, `'1'`, `'0'`, `';'`, `'5'`, `{seq:'M', name:'m'}`.
   The same split happened when the report arrived as two chunks 5 ms apart (`'\x1b['` + `'<2;100;40M'`).
   Readline still emitted `'\x1b[<'` as **one** event because the fragment arrived inside the 50 ms window.
   So a `sequence === '\x1b[<…M'` branch inside `handleKeypress` would never fire. The digits and
   `M` would also go into the buffer as printable text.
2. **A `prependListener('data')` interceptor cannot remove the bytes before readline reads them.**
   Node calls every `data` listener with the same chunk. The CPR interceptor
   (`terminal-compositor.lifecycle.cpr.ts:537-546`) only *sees* the bytes first. It still depends on
   a keypress-level guard to drop the decoded events (`dispatchKey`, `terminal-compositor.input-dispatch.ts:227`).
   Real byte filtering would mean detaching readline's private `data` listener and re-dispatching
   filtered chunks to it. That couples us to readline internals: `emitKeypressEvents` keeps a
   per-stream symbol and one decoder for the stream's lifetime.
   **Decision:** decode at the keypress layer with a small deterministic state machine
   (`MouseAssembler`). It starts on the `'\x1b[<'` keypress, swallows the `[0-9;]` keypresses that follow,
   and ends on `M`/`m`. Readline emits these events synchronously and in byte order, so assembly is exact.
   Users cannot type `'\x1b[<'` (only the terminal sends it), so ordinary keystrokes are never captured.
3. **Mode 1000 takes the mouse wheel away from terminal scrollback.** With mouse reporting on, xterm, iTerm2,
   Kitty, WezTerm and GNOME Terminal send wheel motion to the app as buttons 64/65. They stop scrolling
   the scrollback. AFK renders in the normal screen buffer and relies on native scrollback for history.
   AFK cannot re-implement that scrollback.
   **Decision:** the feature is **opt-in** through `AFK_MOUSE_CLICK=1` and **off by default**. This differs from the
   AFK-native spec, which defaulted it on. Wheel reports are swallowed as no-ops.
4. **Mode toggling belongs in `terminal-compositor.lifecycle.mode.ts`**, next to bracketed paste
   (`:49-72`). It is not reader state. Every path that gives up the TTY must disable it: `disarm`
   (`lifecycle.ts:641`) and `suspendInput` (`lifecycle.ts:234`). `resumeInput` re-enables it (`lifecycle.ts:266`).
5. **The prompt column offset depends on the horizontal scroll window.** `clipInputViewport`
   (`terminal-compositor.render.ts:199-249`) scrolls left when `beforeWidth + 1 + suffixWidth > availableWidth`.
   It then shows `'…' + rightmost(rawBefore)` (`render.ts:237-246`). The hit test must replay that exact decision.
   We do not touch `render.ts`: #6065 rewrites it. Parity is enforced by a round-trip property test against
   the real `renderInputLine` output.

## 1. behavioral_contract

### 1.1 Inputs / outputs

```json
{
  "inputs": [
    {"name": "keypress stream", "type": "Array<{char: string | undefined, key: KeyInfo}>", "constraints": "emitted by readline emitKeypressEvents on the compositor's stdin; an SGR report arrives as '\\x1b[<' then one event per [0-9;] byte then 'M' | 'm'", "source": "terminal (DEC 1000 + 1006 reporting)"},
    {"name": "AFK_MOUSE_CLICK", "type": "string | undefined", "constraints": "isExplicitlyEnabled() truthy ('1','true','yes','on') enables; anything else disables", "source": "env (src/config/env.display.ts registry)"},
    {"name": "frame geometry", "type": "{ lastMeasuredFrameBottom: number; cols: number; promptText: string; margin: string; pendingCount: number }", "constraints": "lastMeasuredFrameBottom is the 1-based row of the input line (last frame line, frame.ts:239); 0 = never painted", "source": "TerminalCompositor state"}
  ],
  "outputs": [
    {"name": "InputCoreState", "type": "{ buffer: string; cursor: number }", "guarantees": "buffer byte-identical to before the click; cursor is a grapheme-cluster boundary in [0, buffer.length]"},
    {"name": "terminal mode writes", "type": "string", "guarantees": "exactly '\\x1b[?1000h\\x1b[?1006h' on enable and '\\x1b[?1000l\\x1b[?1006l' on disable; never written when AFK_MOUSE_CLICK is off"}
  ]
}
```

### 1.2 Operations

| ID | Operation | Preconditions | Postconditions | Side effects |
|----|-----------|---------------|----------------|--------------|
| BC-OP-001 | `parseSgrMouse(seq)` | none (total function) | returns `SgrMouseEvent` iff `seq` matches `/^\x1b\[<(\d{1,4});(\d{1,5});(\d{1,5})([Mm])$/` and X ≥ 1 and Y ≥ 1; else `null` | none |
| BC-OP-002 | `feedMouseKeypress(state, key, now)` | `state` produced by `MOUSE_IDLE` or a prior call | (a) `'\x1b[<'` in idle → collecting, consumed; (b) `[0-9;]` while collecting → body appended, consumed; (c) `M`/`m` while collecting → idle, consumed, `event = parseSgrMouse('\x1b[<'+body+seq)`; (d) any other key while collecting → idle, **not consumed**; (e) collecting and `now - startedAt > MOUSE_ASSEMBLY_TIMEOUT_MS` → treated as idle before applying (a)–(d); (f) body longer than 24 chars → idle, consumed, event null | none (pure) |
| BC-OP-003 | `inputLineGeometry(host)` | `host.stdout.columns` may be undefined (defaults 80) | `leadCols = margin.length + displayWidth(stripAnsi(promptTextFn(buffer)))`; `availableWidth = max(0, cols - leadCols)`; `suffixWidth` = display width of the `[queued]`/`[N queued]` suffix incl. its 2 leading spaces, 0 when none | none (pure) |
| BC-OP-004 | `hitTestInputColumn(geom, col0)` | `col0` is 0-based terminal column | returns a grapheme boundary; replays `clipInputViewport`'s branch: **full** (`beforeW + 1 + suffixW <= availableWidth`): graphemes laid out from index 0 at `leadCols`; **scrolled**: `'…'` (1 col) at `leadCols`, then graphemes `[firstVisible, cursor)`, then the caret cell. Column → index of the grapheme whose cell span contains it; ellipsis cell → `firstVisible`; columns left of `leadCols` → first visible index (0 in full mode); columns right of rendered text → `buffer.length` in full mode, `cursor` in scrolled mode | none (pure) |
| BC-OP-005 | `handleMouseKeypress(host, key, now)` | called first in `dispatchKey` after the CPR guard | returns `true` iff the assembler consumed the key; on a completed **plain left press** (`button 0`, press, no modifier/motion/wheel bits) whose row equals `host.lastMeasuredFrameBottom` and while `armed && inputMode !== 'picker' && mouse enabled`, calls `host.applyEdit(moveCursorTo(input, idx))` exactly once | at most one `applyEdit` → repaint |
| BC-OP-006 | `enableMouseReporting(self)` / `disableMouseReporting(self)` | `self.stdout.isTTY` | enable writes `MOUSE_ENABLE` once and installs a one-shot `process` `'exit'` hook that writes `MOUSE_DISABLE`; disable writes `MOUSE_DISABLE` only if currently enabled and removes the hook; both are idempotent and swallow write errors | stdout writes, process listener |
| BC-OP-007 | `moveCursorTo(state, index)` | none | returns `state` (same reference) when the snapped index equals `state.cursor`; else `{ buffer: state.buffer, cursor: snapped }` where `snapped` is the largest grapheme boundary ≤ clamp(index) | none (pure) |

### 1.3 Invariants (property-tested with fast-check)

- **BC-INV-001 Buffer immutability.** For any `buffer`, `cursor`, and click, the buffer after the click equals the buffer before it.
- **BC-INV-002 Boundary safety.** `hitTestInputColumn` and `moveCursorTo` always return an index in `graphemeOffsets(buffer)`. They never split a surrogate pair, ZWJ sequence, or combining mark.
- **BC-INV-003 Render round-trip.** For any host state rendered with `renderInputLine`, and every grapheme `g` visible in `stripAnsi(line)` at column `c`, `hitTestInputColumn(inputLineGeometry(host), c) === start(g)`.
- **BC-INV-004 Monotonicity.** For a fixed geometry, `col0 ↦ hitTestInputColumn(geom, col0)` is non-decreasing.
- **BC-INV-005 No leaked bytes.** For any well-formed SGR report split into readline's keypress events and interleaved with idle key events, no byte of the report reaches `handlePrintable` or `handlePickerKey`.
- **BC-INV-006 Pass-through.** Any keypress sequence that contains no `'\x1b[<'` event gets `consumed === false` on every event. Ordinary typing is never affected.
- **BC-INV-007 Mode pairing.** Across any interleaving of arm/suspend/resume/disarm, the count of `MOUSE_ENABLE` writes minus `MOUSE_DISABLE` writes is always 0 or 1. It is 0 after disarm and 0 after process exit.
- **BC-INV-008 Off means inert.** With `AFK_MOUSE_CLICK` unset, no mode bytes are written and dispatch is byte-identical to today (the assembler still swallows stray reports, which is strictly safer).

### 1.4 Edge cases

| ID | Scenario | Expected behavior |
|----|----------|-------------------|
| BC-EDGE-001 | Click on the prompt glyph or margin (`col0 < leadCols`) | Cursor goes to the first visible index (0 when not scrolled) |
| BC-EDGE-002 | Click right of the end of the text, or on the ghost suffix / `[queued]` suffix | Cursor goes to `buffer.length` (full mode). Ghost text is **not** accepted |
| BC-EDGE-003 | Click on the right half of a wide (CJK/emoji) grapheme | Cursor goes to that grapheme's start (cell-span containment, not nearest edge) |
| BC-EDGE-004 | Click on the `…` cell in scrolled mode | Cursor goes to `firstVisible` (the leftmost revealed grapheme) |
| BC-EDGE-005 | Click on any row other than the input row (overlay, dropdown, hint, committed band) | Consumed; no state change. Dropdown-row click selection is out of scope |
| BC-EDGE-006 | Release (`m`), right/middle button, button with Shift/Meta/Ctrl bits (4/8/16), motion bit (32), wheel (64/65) | Consumed; no state change |
| BC-EDGE-007 | Empty buffer | Cursor stays 0; `applyEdit` not called (same reference → `applyEdit` returns false) |
| BC-EDGE-008 | Picker mode active | Report consumed by the assembler before `handlePickerKey`; no picker key reaches it |
| BC-EDGE-009 | `lastMeasuredFrameBottom === 0` (never painted) or `bandGeometryStale` after SIGWINCH | Consumed; ignored |
| BC-EDGE-010 | Report split across `data` chunks inside readline's 50 ms window | Assembled identically (readline still emits `'\x1b[<'` as one event) |
| BC-EDGE-011 | Report fragment orphaned (ESC flushed alone after > 50 ms → `escape` keypress, then `[`, `<`, digits…) | Not assembled. **Error state ES-001** |
| BC-EDGE-012 | Coordinates > 223 cols/rows | Supported (SGR 1006 encodes decimal) |
| BC-EDGE-013 | Paste in progress (`self.pasting`) | Assembler still runs first. Terminals do not send mouse reports inside a bracketed paste, so a `'\x1b[<'` here is a real report |
| BC-EDGE-014 | `inputMode` idle vs streaming | Both supported. The input line is live in both |

### 1.5 Error states

| ID | Trigger | Behavior | Severity | Recovery |
|----|---------|----------|----------|----------|
| ES-001 | Report prefix lost (lone `\x1b` flushed as `escape` by the 50 ms timeout over a slow SSH link) | The `escape` keypress fires its normal handler. The remaining `[<0;10;5M` bytes arrive as printables and are inserted | degraded | Documented limitation. The same failure exists today for fragmented arrow keys. Feature is opt-in. Users on high-latency links leave `AFK_MOUSE_CLICK` off |
| ES-002 | Assembler stuck in `collecting` (terminal died mid-report) | Next key after `MOUSE_ASSEMBLY_TIMEOUT_MS` (100 ms) is treated as idle; any non-`[0-9;Mm]` key aborts immediately and is not consumed | recoverable | automatic |
| ES-003 | `stdout.write(MOUSE_DISABLE)` throws (stdout closed) | Swallowed (mirrors `disableBracketedPasteAndScrollKey`) | degraded | the process `'exit'` hook retries once |
| ES-004 | Process killed by SIGKILL with mouse mode on | Terminal left in mouse mode (prints `^[[<0;…M` on click in the shell) | degraded | Unavoidable. `reset` / `tput reset` restores it. Same exposure as bracketed paste today |

### 1.6 Signatures (TypeScript)

```ts
// src/cli/input/mouse.ts — new standalone module (pure + one tiny I/O pair)

export const MOUSE_ENABLE = '\x1b[?1000h\x1b[?1006h' as const;
export const MOUSE_DISABLE = '\x1b[?1000l\x1b[?1006l' as const;
export const SGR_MOUSE_PREFIX = '\x1b[<' as const;
export const MOUSE_ASSEMBLY_TIMEOUT_MS = 100;
export const MOUSE_MAX_BODY_LEN = 24;

export interface SgrMouseEvent {
  /** Raw Cb field (button + modifier/motion/wheel bit flags). */
  readonly code: number;
  /** Low two bits of code, wheel/extra bits masked: 0 left, 1 middle, 2 right, 3 none. */
  readonly button: 0 | 1 | 2 | 3;
  readonly shift: boolean;   // code & 4
  readonly meta: boolean;    // code & 8
  readonly ctrl: boolean;    // code & 16
  readonly motion: boolean;  // code & 32
  readonly wheel: boolean;   // code & 64
  /** 'M' → true, 'm' → false. */
  readonly press: boolean;
  /** 0-based terminal column (X - 1). */
  readonly col: number;
  /** 1-based terminal row (Y) — same coordinate space as CUP / lastMeasuredFrameBottom. */
  readonly row: number;
}

export type MouseAssemblerState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'collecting'; readonly body: string; readonly startedAt: number };

export const MOUSE_IDLE: MouseAssemblerState;

export interface MouseFeedResult {
  readonly state: MouseAssemblerState;
  /** True when the keypress belongs to a mouse report and must not be dispatched further. */
  readonly consumed: boolean;
  /** Set only on the terminating 'M'/'m' of a well-formed report. */
  readonly event: SgrMouseEvent | null;
}

export function parseSgrMouse(seq: string): SgrMouseEvent | null;
export function feedMouseKeypress(
  state: MouseAssemblerState,
  key: { readonly sequence?: string },
  now: number,
): MouseFeedResult;
export function isPlainLeftPress(e: SgrMouseEvent): boolean;

export interface InputLineGeometry {
  readonly buffer: string;
  readonly cursor: number;
  /** margin.length + display width of the stripped prompt. */
  readonly leadCols: number;
  /** max(0, cols - leadCols) — identical to render.ts:173. */
  readonly availableWidth: number;
  /** Display width of the queued suffix incl. its two leading spaces; 0 when none. */
  readonly suffixWidth: number;
}

export function hitTestInputColumn(geom: InputLineGeometry, col0: number): number;
export function moveCursorTo(state: InputCoreState, index: number): InputCoreState;
export function isMouseClickEnabled(raw: string | undefined): boolean;

/** Idempotent mode switch with a process-exit safety net (BC-OP-006, BC-INV-007). */
export interface MouseReportingSwitch {
  readonly enabled: boolean;
  /** No-op when already enabled. Writes MOUSE_ENABLE, then registers a one-shot 'exit' hook. */
  enable(): void;
  /** No-op when not enabled. Removes the 'exit' hook, then writes MOUSE_DISABLE (write errors swallowed). */
  disable(): void;
}
export function createMouseReportingSwitch(
  write: (s: string) => void,
  proc?: Pick<NodeJS.Process, 'once' | 'removeListener'>,
): MouseReportingSwitch;
```

**`hitTestInputColumn` algorithm (normative, mirrors `clipInputViewport` render.ts:211-248):**

```
rawBefore   = buffer.slice(0, cursor)
beforeW     = displayWidth(rawBefore)
scrolled    = beforeW + 1 + suffixWidth > availableWidth          // render.ts:236-237
c           = max(0, floor(col0)) - leadCols                       // NaN → 0
if not scrolled:
    // the before|caret|after layout matches the raw buffer layout cell for cell
    // (mid-buffer caret = the char under the cursor; at end, ▏ follows the text)
    if c < 0: return 0
    walk graphemes g_i of buffer with running width w_i (start column of g_i)
    return start(g_i) for the first i where w_i <= c < w_i + width(g_i)
    otherwise return buffer.length
else:
    budget      = max(0, availableWidth - 1 - suffixWidth)          // render.ts:238
    shown       = suffixDisplayWidth(rawBefore, budget, '…')        // render.ts:241
    if shown == '': firstVisible = cursor; textStart = 0
    else:           firstVisible = cursor - (shown.length - 1); textStart = 1   // '…' is 1 code unit, 1 cell
    if c < textStart: return firstVisible                           // margin, prompt, or the '…' cell
    walk graphemes of buffer.slice(firstVisible, cursor) from column textStart
    return firstVisible + start(g) of the grapheme containing c
    otherwise return cursor                                         // caret cell and anything right of it
```

| Function | Returns | Throws |
|----------|---------|--------|
| `parseSgrMouse` | `SgrMouseEvent \| null` — null on any malformed input, X or Y = 0, or Cb > 255 | never |
| `feedMouseKeypress` | `MouseFeedResult` — new state object; input state never mutated | never |
| `hitTestInputColumn` | grapheme boundary in `[0, buffer.length]` | never (negative / NaN `col0` → treated as 0) |
| `moveCursorTo` | same reference when unchanged | never (NaN → 0, out of range → clamped) |
| `isMouseClickEnabled` | `isExplicitlyEnabled(raw)` from `src/config/env-helpers.ts` | never |

```ts
// src/cli/terminal-compositor.mouse.ts — new host-bound adapter (the only file that touches compositor state)

import type { MouseAssemblerState } from './input/mouse.js';
import type { InputCoreState } from './input-core.js';

// Geometry/mouse fields are OPTIONAL so the many existing KeyDispatchHost test
// doubles keep type-checking unchanged. Absent ⇒ documented safe default:
// mouseClickEnabled → false, mouseAssembler → MOUSE_IDLE (written back on first
// feed), lastMeasuredFrameBottom → 0 (click ignored), bandGeometryStale → false,
// stdout.columns → 80, promptTextFn → '' .
export interface MouseDispatchHost {
  readonly armed: boolean;
  readonly inputMode: 'idle' | 'streaming' | 'picker';
  readonly input: InputCoreState;
  readonly pendingSubmissions: readonly unknown[];
  applyEdit(next: InputCoreState): boolean;
  readonly promptTextFn?: (buffer: string) => string;
  readonly stdout?: NodeJS.WriteStream;
  /** Row of the input line (last frame row) from the last repaint; 0 = never painted. */
  readonly lastMeasuredFrameBottom?: number;
  /** True after SIGWINCH until the band re-pins — row numbers are pre-resize. */
  readonly bandGeometryStale?: boolean;
  readonly mouseClickEnabled?: boolean;
  mouseAssembler?: MouseAssemblerState;
}

/** Derive the hit-test geometry from the same inputs renderInputLine uses (render.ts:171-173, 57-61). */
export function inputLineGeometry(self: MouseDispatchHost): InputLineGeometry;

/**
 * Feed one keypress to the assembler. Returns true when consumed (caller must `return`).
 * On a completed plain left press on the input row, moves the cursor via applyEdit.
 * `now` is injectable for deterministic tests; defaults to Date.now().
 */
export function handleMouseKeypress(
  self: MouseDispatchHost,
  key: { readonly sequence?: string },
  now?: number,
): boolean;

// src/cli/terminal-compositor.lifecycle.mode.ts — two new exports beside bracketed paste
export function enableMouseReporting(self: LifecycleHost): void;
export function disableMouseReporting(self: LifecycleHost): void;
```

---

## 2. constitution_refs

```json
[
  {"type": "architecture", "ref": "src/cli/terminal-compositor.frame.ts:142-187", "constraint": "Free-functions-on-host pattern. New compositor logic goes in a sibling module that takes a narrow `Host` interface. Do not add methods to the class body"},
  {"type": "architecture", "ref": "src/cli/input/reader.state.ts:10-13", "constraint": "No closure over `let` bindings. Assembler state lives on the host (`mouseAssembler`) and is threaded explicitly"},
  {"type": "architecture", "ref": "src/cli/terminal-compositor.lifecycle.mode.ts:1-11", "constraint": "Every DEC private mode enabled in arm() has its matching disable in the same module, written before exitRawMode() (drain ordering, lifecycle.ts:633-641)"},
  {"type": "architecture", "ref": "src/cli/input-core.ts:1-7", "constraint": "Cursor indexes are UTF-16 offsets snapped to grapheme-cluster boundaries"},
  {"type": "coding_standard", "ref": "src/cli/terminal-compositor.input-dispatch.ts:229-237", "constraint": "Key dispatch is an ordered chain of guard clauses; ORDER IS THE CONTRACT. The mouse guard sits after the CPR guard and BEFORE handlePickerKey"},
  {"type": "coding_standard", "ref": "src/cli/input/emit-keypress.ts:5-47", "constraint": "Do not change LONE_ESC_TIMEOUT_MS (50) or bypass emitKeypressEventsImmediateEscape. The mouse decoder works with readline's existing decode, not around it"},
  {"type": "coding_standard", "ref": "src/config/env.display.ts", "constraint": "Every new env var is registered in its env registry with description/type/default/category. Read through `env`, never raw process.env in feature code"},
  {"type": "compatibility", "ref": "src/cli/input-box.ts:42-56", "constraint": "Non-TTY and AFK_PLAIN_OUTPUT surfaces never enable mouse reporting"},
  {"type": "compatibility", "ref": "finding #3 (this spec)", "constraint": "Native terminal scrollback (mouse wheel) must keep working by default, so the feature is opt-in"},
  {"type": "performance", "ref": "src/cli/terminal-compositor.input-dispatch.ts:188-213", "constraint": "The guard costs O(1) per keypress when idle (one string compare). The hit test is O(buffer length), once per click"},
  {"type": "coding_standard", "ref": "package.json (vitest ^5)", "constraint": "Tests use vitest. Property tests use fast-check, added as a devDependency (not yet present: `ls node_modules/fast-check` → absent)"}
]
```

## 3. design_contract

```json
{
  "visual_language": {
    "palette": "unchanged. The caret moves; there is no new glyph or color",
    "typography": "terminal monospace; display widths via string-width (displayWidth)",
    "spacing_system": "terminal cells; AFK_CENTER_CONTENT margin honored via contentBand(cols).margin"
  },
  "surfaces": [
    {
      "name": "compositor input line",
      "type": "tui_screen",
      "description": "Bottom-pinned prompt row (last frameLines entry). A left click on any cell of this row moves the caret (▏ at end, inverse-video mid-buffer) to the clicked grapheme on the next repaint",
      "layout": {"structure": "margin + prompt + [… scroll marker] + before + caret + after + ghost + [queued] suffix", "key_hints": "none added; discoverability via `/help` env docs and AFK_MOUSE_CLICK description"}
    }
  ],
  "interaction_model": {
    "navigation": "click = jump caret; keyboard navigation unchanged",
    "selection": "Mouse text selection is the terminal's: hold Shift (xterm/GNOME/Kitty/WezTerm) or Option/Fn (iTerm2/Terminal.app) to bypass app mouse reporting",
    "feedback": "caret repaints at the clicked position within one frame (applyEdit → scheduleRepaint)",
    "empty_states": "empty buffer: click is a no-op, caret stays at column 0 of the buffer",
    "loading_states": "n/a; clicks work while streaming"
  },
  "accessibility": {
    "keyboard_only": "100% of functionality stays reachable by keyboard; mouse is additive",
    "default_off": "users who rely on wheel scrollback or terminal selection see no change unless they opt in",
    "screen_reader": "no change; the terminal cursor and caret semantics are unchanged"
  }
}
```

## 4. user_stories

```json
[
  {
    "id": "US-001",
    "role": "operator",
    "action": "click inside a long prompt I am editing to put the caret where my eyes already are",
    "outcome": "I fix a typo in the middle of a 200-character instruction without twenty presses of ← or a word-jump guessing game",
    "narrative_arc": {
      "setup": "The operator has typed a long instruction to the agent. The line has scrolled left behind a '…' marker",
      "rising_action": "They notice a wrong path in the middle and reach for the mouse, the way they would in any editor",
      "climax": "One click moves the caret onto the wrong character. The line re-renders around it",
      "resolution": "They fix the path and press Enter. Their hands never left the flow of thought"
    },
    "five_whys": [
      {"question": "Why click instead of using the arrow keys?", "answer": "Because the error is visible but far from the caret, and keyboard travel time grows with distance"},
      {"question": "Why does travel time matter for a one-off edit?", "answer": "Because prompts to the agent are long, and editing them is the main loop of a session, not a one-off"},
      {"question": "Why is the editing loop costly?", "answer": "Because each micro-friction (counting characters, overshooting with Alt+→) pulls attention off the problem I am explaining to the agent"},
      {"question": "Why does attention matter more than the seconds?", "answer": "Because the operator works in long single-focus sessions where a context switch can end the session's productive window"},
      {"question": "Why is that the root?", "answer": "Because AFK exists to protect operator flow; the input line is the one surface the operator touches on every turn"}
    ],
    "root_motivation": "The input line must let the operator act on what they see, with zero translation from 'there' to keystrokes",
    "edge_cases_as_complications": [
      {"complication": "They click on the '…' marker hoping to scroll left", "resolution": "Caret lands on the leftmost visible grapheme. The next repaint scrolls naturally as they keep moving left (BC-EDGE-004)"},
      {"complication": "They click past the end of the text onto the ghost suggestion", "resolution": "Caret goes to end of buffer; the ghost is NOT accepted, so a click never changes text (BC-INV-001, BC-EDGE-002)"},
      {"complication": "They click on a CJK character's right half", "resolution": "Caret lands on that character's start (BC-EDGE-003)"},
      {"complication": "They want to select and copy agent output with the mouse", "resolution": "Shift-drag (Option-drag on iTerm2) still does native selection; documented in the env var description"}
    ],
    "error_states_as_failure_endings": [
      {"failure": "Over a laggy SSH link, a click types '[<0;14;40M' into the prompt", "ending": "The operator sees garbage and deletes it", "recovery_path": "Leave AFK_MOUSE_CLICK unset on high-latency links (ES-001); the feature is opt-in so nobody hits this by default"},
      {"failure": "AFK crashes hard and the shell prints escape codes on every click", "ending": "Operator runs `reset`", "recovery_path": "process 'exit' hook covers every non-SIGKILL exit (ES-004)"}
    ],
    "acceptance_criteria_refs": ["BC-OP-004", "BC-OP-005", "BC-INV-001", "BC-INV-002", "BC-INV-003"]
  },
  {
    "id": "US-002",
    "role": "operator",
    "action": "keep scrolling my terminal history with the mouse wheel exactly as I do today",
    "outcome": "the new feature never takes away the scrollback I rely on to read earlier agent output",
    "narrative_arc": {
      "setup": "A long agent turn has pushed the previous tool output into scrollback",
      "rising_action": "The operator wheels up to re-read it",
      "climax": "With AFK_MOUSE_CLICK unset, the terminal scrolls natively, as before",
      "resolution": "They decide whether to opt in to click-to-position, knowing the trade-off"
    },
    "five_whys": [
      {"question": "Why must the wheel keep working?", "answer": "Because scrollback is how I re-read what the agent did"},
      {"question": "Why not re-implement scrolling inside AFK?", "answer": "Because AFK renders in the normal screen buffer; history lives in the terminal, not in AFK"},
      {"question": "Why not use the alternate screen then?", "answer": "Because that would remove the transcript from scrollback when AFK exits"},
      {"question": "Why does the transcript surviving exit matter?", "answer": "Because the operator audits agent work after the fact"},
      {"question": "Why is that root?", "answer": "Because trust in an autonomous agent comes from an auditable record that no UI feature may silently degrade"}
    ],
    "root_motivation": "No input convenience may cost the operator their auditable scrollback without explicit consent",
    "edge_cases_as_complications": [
      {"complication": "Opted in and wheels anyway", "resolution": "Wheel reports are swallowed silently (BC-EDGE-006); no garbage, no cursor jump"}
    ],
    "error_states_as_failure_endings": [
      {"failure": "Mouse mode leaks after AFK hands the TTY to $EDITOR or an elicitation readline", "ending": "Prevented: suspendInput disables mouse mode before setRawMode(false)", "recovery_path": "resumeInput re-enables (BC-INV-007)"}
    ],
    "acceptance_criteria_refs": ["BC-INV-007", "BC-INV-008", "BC-OP-006"]
  }
]
```

## 5. task_map

Test files are written FIRST in each task (Stage 1). Property tests use `fc.assert(fc.property(...), { numRuns: 500 })`.
Grapheme arbitraries must include ASCII, CJK (`'漢'`), emoji with surrogate pairs (`'😀'`), ZWJ families (`'👨‍👩‍👧'`),
flags (`'🇨🇴'`), and combining marks (`'e\u0301'`). These are the classes the `input-core.parity.test.ts` matrix already covers.

```json
[
  {
    "id": "TM-001", "order": 1, "depends_on": [],
    "title": "add fast-check devDependency",
    "description": "Run `npm i -D fast-check@^4` (updates package.json + lockfile together; not a hand graft)",
    "build_target_type": "graft", "build_phase": "graft",
    "acceptance_criteria": [
      {"criterion": "`import fc from 'fast-check'` resolves under vitest", "verification_method": "unit_test", "behavioral_contract_ref": null}
    ],
    "estimated_complexity": "trivial", "target_files": ["package.json", "package-lock.json"], "notes": "Not present today (node_modules/fast-check absent)"
  },
  {
    "id": "TM-002", "order": 2, "depends_on": ["TM-001"],
    "title": "SGR parse + keypress assembler (pure)",
    "description": "parseSgrMouse, feedMouseKeypress, isPlainLeftPress, moveCursorTo, isMouseClickEnabled, constants",
    "build_target_type": "standalone_module", "build_phase": "test",
    "acceptance_criteria": [
      {"criterion": "parseSgrMouse('\\x1b[<0;10;5M') → {button:0,press:true,col:9,row:5,shift:false,meta:false,ctrl:false,motion:false,wheel:false}", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-001"},
      {"criterion": "parseSgrMouse returns null for X=0, Y=0, Cb>255, missing field, trailing bytes, legacy X10 '\\x1b[M…'", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-001"},
      {"criterion": "PROPERTY: ∀ cb∈[0,255], x,y∈[1,99999], final∈{M,m}: parseSgrMouse(fmt(cb,x,y,final)) round-trips code/col+1/row/press", "verification_method": "property_test", "behavioral_contract_ref": "BC-OP-001"},
      {"criterion": "PROPERTY (BC-INV-005): ∀ report r, ∀ key-stream s of idle keys: splitting r the way readline does ('\\x1b[<', then each byte) and interleaving it at any position in s → every report event consumed, exactly one event emitted equal to parseSgrMouse(r), every s-event's consumed === false", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-005"},
      {"criterion": "PROPERTY (BC-INV-006): ∀ key streams without '\\x1b[<' → consumed false everywhere, state stays MOUSE_IDLE", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-006"},
      {"criterion": "collecting + non-[0-9;Mm] key → idle, consumed false; collecting + now-startedAt > 100 → treated as idle; body > 24 chars → idle, consumed true, event null", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-002"},
      {"criterion": "PROPERTY (BC-INV-002): ∀ buffer (grapheme arbitrary), ∀ integer i ∈ [-5, len+5] ∪ {NaN}: moveCursorTo(seed, i).cursor ∈ graphemeOffsets(buffer) and buffer unchanged; unchanged cursor ⇒ same reference", "verification_method": "property_test", "behavioral_contract_ref": "BC-OP-007"},
      {"criterion": "isPlainLeftPress false for button≠0, release, any of shift/meta/ctrl/motion/wheel", "verification_method": "unit_test", "behavioral_contract_ref": "BC-EDGE-006"},
      {"criterion": "isMouseClickEnabled: '1','true','yes','on' → true; undefined,'','0','false' → false", "verification_method": "unit_test", "behavioral_contract_ref": "BC-INV-008"}
    ],
    "estimated_complexity": "standard",
    "target_files": ["src/cli/input/mouse.ts", "src/cli/input/mouse.test.ts", "src/cli/input/mouse.property.test.ts"],
    "notes": "Assembler fixture must be captured from REAL readline: feed bytes into a PassThrough wrapped with emitKeypressEventsImmediateEscape and record events. Do not hand-write the split. That keeps the test honest if Node's decoder changes"
  },
  {
    "id": "TM-003", "order": 3, "depends_on": ["TM-002"],
    "title": "input-line hit test (pure) + render round-trip",
    "description": "hitTestInputColumn per the normative algorithm in §1.6",
    "build_target_type": "standalone_module", "build_phase": "test",
    "acceptance_criteria": [
      {"criterion": "PROPERTY (BC-INV-003): ∀ buffer, cursor boundary, cols∈[20,200], promptWidth∈[0,6], pendingCount∈{0,1,3}: render via renderInputLine(makeInputHost(...)), locate every visible grapheme's column in stripAnsi(line) (excluding prompt, '…', caret-at-end bar, ghost, suffix), assert hitTestInputColumn(geom, col) === its buffer start index; run with AFK_CENTER_CONTENT unset AND '1'", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-003"},
      {"criterion": "PROPERTY (BC-INV-004): hit test non-decreasing in col0 for fixed geometry", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-004"},
      {"criterion": "PROPERTY (BC-INV-002): result ∈ graphemeOffsets(buffer) for all col0 ∈ [-3, cols+3]", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-002"},
      {"criterion": "examples: prompt '> ' buffer 'hello' col0=4 → 2; col0=0 → 0; col0=50 → 5; '漢字' col0=3 (right half of 漢) → 0; scrolled 60×'r' cursor=60 cols=40 click on '…' → firstVisible", "verification_method": "unit_test", "behavioral_contract_ref": "BC-EDGE-001..004"}
    ],
    "estimated_complexity": "standard",
    "target_files": ["src/cli/input/mouse.ts", "src/cli/input/mouse.hit-test.property.test.ts"],
    "notes": "The round-trip test imports renderInputLine. If #6065 lands first, the property runs against layoutInputRows row 0 and TM-006 of the multiline spec extends it"
  },
  {
    "id": "TM-004", "order": 4, "depends_on": ["TM-002"],
    "title": "mouse reporting switch",
    "description": "createMouseReportingSwitch with injected write + process",
    "build_target_type": "standalone_module", "build_phase": "test",
    "acceptance_criteria": [
      {"criterion": "PROPERTY (BC-INV-007): ∀ op sequence over {enable,disable}: enableWrites - disableWrites ∈ {0,1} after every op and equals Number(sw.enabled); exit-hook registered iff enabled", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-007"},
      {"criterion": "emitting 'exit' on the fake process while enabled writes MOUSE_DISABLE exactly once", "verification_method": "unit_test", "behavioral_contract_ref": "ES-004"},
      {"criterion": "a throwing write on disable leaves enabled=false and does not throw", "verification_method": "unit_test", "behavioral_contract_ref": "ES-003"}
    ],
    "estimated_complexity": "trivial",
    "target_files": ["src/cli/input/mouse.ts", "src/cli/input/mouse.switch.test.ts"], "notes": null
  },
  {
    "id": "TM-005", "order": 5, "depends_on": ["TM-003"],
    "title": "compositor mouse adapter (host-bound)",
    "description": "inputLineGeometry + handleMouseKeypress in src/cli/terminal-compositor.mouse.ts, tested with a plain-object MouseDispatchHost double",
    "build_target_type": "standalone_module", "build_phase": "test",
    "acceptance_criteria": [
      {"criterion": "click '\\x1b[<0;5;24M' (fed as the real readline split) on a host with lastMeasuredFrameBottom=24, prompt '> ', buffer 'hello', cursor 5, mouseClickEnabled=true → applyEdit called once with {buffer:'hello', cursor:2}", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-005"},
      {"criterion": "same click with row 23 / release 'm' / button 2 / wheel 64 / shift bit / inputMode 'picker' / armed false / mouseClickEnabled false|undefined / lastMeasuredFrameBottom 0 / bandGeometryStale true → every event consumed, applyEdit never called", "verification_method": "unit_test", "behavioral_contract_ref": "BC-EDGE-005..009"},
      {"criterion": "PROPERTY (BC-INV-001): ∀ host state, ∀ report → host.input.buffer after === before (applyEdit spy records only cursor changes)", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-001"},
      {"criterion": "inputLineGeometry suffixWidth equals displayWidth(stripAnsi(suffix)) of renderInputLine's suffix for pendingCount ∈ {0,1,2,10}", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-003"},
      {"criterion": "host without mouseAssembler field → handleMouseKeypress writes MOUSE_IDLE-derived state back and works", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-002"}
    ],
    "estimated_complexity": "standard",
    "target_files": ["src/cli/terminal-compositor.mouse.ts", "src/cli/terminal-compositor.mouse.test.ts"], "notes": null
  },
  {
    "id": "TM-006", "order": 6, "depends_on": ["TM-004", "TM-005"],
    "title": "wire mouse into dispatch, lifecycle, class fields, env registry",
    "description": "Apply GP-001..GP-011",
    "build_target_type": "graft", "build_phase": "graft",
    "acceptance_criteria": [
      {"criterion": "with AFK_MOUSE_CLICK=1, arm() output contains MOUSE_ENABLE after '\\x1b[?2004h'; disarm() output contains MOUSE_DISABLE before raw mode is restored (fake stdin.setRawMode spy order)", "verification_method": "integration_test", "behavioral_contract_ref": "BC-OP-006"},
      {"criterion": "suspendInput() writes MOUSE_DISABLE before setRawMode(false); resumeInput() writes MOUSE_ENABLE after setRawMode(true)", "verification_method": "integration_test", "behavioral_contract_ref": "BC-INV-007"},
      {"criterion": "AFK_MOUSE_CLICK unset → arm/suspend/resume/disarm outputs contain neither '?1000' nor '?1006' (extend terminal-compositor.lifecycle.test.ts:120 pairing check)", "verification_method": "integration_test", "behavioral_contract_ref": "BC-INV-008"},
      {"criterion": "armed compositor: stdin.emit of real readline-decoded click bytes moves the cursor and repaints; the buffer contains no digits/';'/'M'", "verification_method": "integration_test", "behavioral_contract_ref": "BC-INV-005"},
      {"criterion": "picker active: click bytes never reach pickerController.onKey", "verification_method": "integration_test", "behavioral_contract_ref": "BC-EDGE-008"},
      {"criterion": "full `npm test` green; `tsc --noEmit` clean (existing KeyDispatchHost/LifecycleHost doubles compile unchanged)", "verification_method": "integration_test", "behavioral_contract_ref": null}
    ],
    "estimated_complexity": "standard",
    "target_files": ["src/cli/terminal-compositor.input-dispatch.ts", "src/cli/terminal-compositor.lifecycle.ts", "src/cli/terminal-compositor.lifecycle.mode.ts", "src/cli/terminal-compositor.ts", "src/config/env.display.ts"],
    "graft_points_ref": "GP-001..GP-011",
    "notes": "Out of scope: reader.ts fallback path (the reader never enables reporting, so it never gets reports while AFK holds the TTY); clicking dropdown rows; multi-row hit test (multiline spec TM-006)"
  }
]
```

## 6. discovery_provenance

```json
{
  "method": "codebase_read + empirical probe (no operator interview available to this subagent; operator intent taken from issue #6064 brief)",
  "sessions": [
    {"session_id": "goibniu-6064-a (chain_f938ae4bcbfc85c41e4ac27b, run 1)", "date": "2026-12-23", "duration_minutes": 30,
     "summary": "read reader.keypress.ts, emit-keypress.ts, reader.state.ts, types.ts, render.ts:1-290, lifecycle.mode.ts, lifecycle.ts arm/disarm/suspend/resume, input-dispatch.ts dispatch chain, lifecycle.cpr.ts interception",
     "topics_covered": ["keypress decode path", "existing DEC mode pairing", "prompt column math", "CPR interception precedent"],
     "prompts_used": ["Walk me through what happens when the terminal sends \\x1b[<0;10;5M", "And then what? (which handler sees each byte)", "What if the report is fragmented?", "What happens to the wheel?"],
     "open_questions_remaining": ["whether operator wants default-on (spec chooses opt-in; see requirements_provenance D-002)"]}
  ],
  "research_notes": [
    {"topic": "readline SGR decode", "findings": "Node v24.14.1 emitKeypressEvents emits '\\x1b[<' as one event (name undefined) then one keypress per byte; 'M' arrives with name 'm'. Fragmented chunks inside the 50ms window decode identically", "decision": "keypress-level assembler (MouseAssembler), not a sequence match"},
    {"topic": "byte-level interception", "findings": "prependListener('data') only observes bytes; readline's listener still receives the full chunk (lifecycle.cpr.ts:537-546 needs a keypress guard as backup for the same reason)", "decision": "rejected as primary mechanism"},
    {"topic": "DEC modes", "findings": "1000 = press/release, no motion; 1002/1003 add drag/any-motion spam; 1006 = SGR decimal coords, no 223-col cap, distinct M/m for press/release", "decision": "1000 + 1006 only"},
    {"topic": "scrollback cost", "findings": "with 1000 enabled, wheel events go to the application in mainstream terminals; AFK uses the normal screen buffer", "decision": "opt-in env AFK_MOUSE_CLICK"},
    {"topic": "column mapping", "findings": "render.ts:171-178 builds margin + prompt + clipInputViewport(...); clip scrolls left with '…' when beforeW + 1 + suffixW > availableWidth", "decision": "pure replay of that branch + round-trip property test against real renderer"}
  ],
  "ideal_state": "The operator clicks where they look; the caret is there on the next frame; nothing else about their terminal changes",
  "what_happens_when_scenarios": [
    {"scenario": "click mid-buffer", "current_behavior": "terminal ignores it (no reporting) — or, if a user enabled reporting externally, digits are typed into the buffer", "desired_behavior": "caret jumps to clicked grapheme"},
    {"scenario": "wheel scroll", "current_behavior": "native scrollback", "desired_behavior": "native scrollback (feature off) / silently ignored (feature on)"},
    {"scenario": "AFK opens $EDITOR (Ctrl+G) or an elicitation readline", "current_behavior": "suspendInput drops raw mode", "desired_behavior": "also drops mouse mode, so the child app gets a clean terminal"}
  ],
  "five_whys_traces": [
    {"root_question": "Why click to position?", "chain": ["the error is visible far from the caret", "prompts are long and edited every turn", "micro-friction pulls attention off the problem", "flow windows are fragile", "AFK exists to protect operator flow"], "root_motivation": "act on what you see with zero translation"},
    {"root_question": "Why must the wheel keep working?", "chain": ["scrollback is how I re-read agent work", "AFK cannot own history in the normal buffer", "alt-screen would erase the transcript", "post-hoc audit needs the transcript", "trust in an autonomous agent rests on an auditable record"], "root_motivation": "no convenience may silently cost auditability"}
  ]
}
```

## 7. requirements_provenance

```json
{
  "formalization_sessions": [
    {"session_id": "goibniu-6064-b (chain_f938ae4bcbfc85c41e4ac27b, run 3)", "date": "2026-12-23", "duration_minutes": 25,
     "summary": "formalized discovery into contract, signatures, property invariants, graft points; reconciled with specs/click-to-position-afk-live-spec.md",
     "outputs_produced": ["behavioral_contract (BC-OP-001..007, BC-INV-001..008)", "user_stories US-001..002", "module_boundary (2 modules)", "graft_points GP-001..GP-012"],
     "decisions_made": [
       {"id": "D-001", "question": "where to decode SGR reports", "decision": "keypress-level MouseAssembler fed from dispatchKey", "rationale": "readline splits reports into per-byte keypresses (verified); prependListener cannot remove bytes from readline's chunk; the AFK-native spec's 'raw stdin interceptor' needs readline-internal re-dispatch. The assembler gives the same guarantee (BC-INV-005) with no dependency on Node internals"},
       {"id": "D-002", "question": "default on or off", "decision": "OFF; opt-in AFK_MOUSE_CLICK=1 (diverges from AFK-native spec)", "rationale": "mode 1000 takes wheel scrollback away from the operator (US-002 root motivation: auditability)"},
       {"id": "D-003", "question": "modes", "decision": "1000 + 1006 only", "rationale": "no motion spam (1002/1003); SGR has no 223-col limit and distinguishes release"},
       {"id": "D-004", "question": "mode toggle home", "decision": "terminal-compositor.lifecycle.mode.ts beside bracketed paste; disable before exitRawMode; also on suspend/resume", "rationale": "existing pairing discipline (mode.ts:1-11); reader.state.ts holds per-read buffer state, not TTY modes"},
       {"id": "D-005", "question": "what a click on ghost text does", "decision": "moves caret to end; never accepts ghost", "rationale": "BC-INV-001: a click never changes buffer text"},
       {"id": "D-006", "question": "how to keep hit test and renderer in sync", "decision": "pure replay + round-trip property test against real renderInputLine (BC-INV-003)", "rationale": "render.ts is being rewritten by #6065; a test-level coupling breaks loudly instead of drifting silently"}
     ]}
  ],
  "completeness_assessment": {
    "score": 0.92,
    "gaps": [
      {"area": "multi-row input hit test", "severity": "low", "note": "covered by multiline-input-goibniu-live-spec.md TM-006 (hitTestInputRows)"},
      {"area": "fragmented-ESC over slow links (ES-001)", "severity": "low", "note": "inherent to readline 50ms ESC timeout; opt-in mitigates"},
      {"area": "dropdown-row click selection", "severity": "low", "note": "explicitly out of scope"}
    ],
    "checklist_results": {"operations_complete": true, "edge_cases_explored": true, "error_states_mapped": true, "empty_states_defined": true, "invariants_stated": true, "five_whys_traced": true, "signatures_defined": true, "module_boundary_complete": true, "graft_points_identified": true}
  },
  "ambiguities_resolved": [
    {"item": "issue brief says 'parse in emit-keypress.ts'", "operator_response": "n/a (no operator in session)", "resolution": "emit-keypress.ts stays untouched; it owns the decoder timeout only. Parsing lives in the new input/mouse.ts, which keeps emit-keypress a single-concern module", "affects": ["module_boundary"]},
    {"item": "column X vs prompt width", "operator_response": "n/a", "resolution": "col0 = X-1; subtract margin + prompt width; replay clip scroll window (§1.6 algorithm)", "affects": ["BC-OP-004"]}
  ],
  "traceability": {
    "discovery_to_requirements": [
      {"discovery_item": "research_notes[readline SGR decode]", "maps_to": "BC-OP-002, BC-INV-005, BC-INV-006", "justification": "assembler exists only because of the observed split"},
      {"discovery_item": "five_whys_traces[1].root_motivation", "maps_to": "BC-INV-008, D-002", "justification": "auditable scrollback ⇒ opt-in"},
      {"discovery_item": "five_whys_traces[0].root_motivation", "maps_to": "BC-INV-003", "justification": "'act on what you see' ⇒ the clicked glyph is exactly the one the caret lands on"}
    ]
  }
}
```

## 9. module_boundary

```json
{
  "module_name": "src/cli/input/mouse.ts",
  "exports": [
    {"name": "MOUSE_ENABLE", "signature": "export const MOUSE_ENABLE = '\\x1b[?1000h\\x1b[?1006h' as const", "returns": "string literal", "description": "enable press/release + SGR coords", "preconditions": [], "postconditions": ["exact bytes"]},
    {"name": "MOUSE_DISABLE", "signature": "export const MOUSE_DISABLE = '\\x1b[?1000l\\x1b[?1006l' as const", "returns": "string literal", "description": "disable both modes", "preconditions": [], "postconditions": ["exact bytes"]},
    {"name": "SGR_MOUSE_PREFIX / MOUSE_ASSEMBLY_TIMEOUT_MS / MOUSE_MAX_BODY_LEN / MOUSE_IDLE", "signature": "export const SGR_MOUSE_PREFIX = '\\x1b[<'; export const MOUSE_ASSEMBLY_TIMEOUT_MS = 100; export const MOUSE_MAX_BODY_LEN = 24; export const MOUSE_IDLE: MouseAssemblerState = Object.freeze({ phase: 'idle' })", "returns": "constants", "description": "assembler tuning", "preconditions": [], "postconditions": ["MOUSE_IDLE frozen"]},
    {"name": "parseSgrMouse", "signature": "export function parseSgrMouse(seq: string): SgrMouseEvent | null", "returns": "event with 0-based col, 1-based row; null when malformed", "description": "parse one complete SGR report", "preconditions": [], "postconditions": ["total", "never throws"]},
    {"name": "feedMouseKeypress", "signature": "export function feedMouseKeypress(state: MouseAssemblerState, key: { readonly sequence?: string }, now: number): MouseFeedResult", "returns": "MouseFeedResult", "description": "pure keypress-level state machine (BC-OP-002)", "preconditions": [], "postconditions": ["input state not mutated", "BC-INV-005", "BC-INV-006"]},
    {"name": "isPlainLeftPress", "signature": "export function isPlainLeftPress(e: SgrMouseEvent): boolean", "returns": "button 0 && press && !shift && !meta && !ctrl && !motion && !wheel", "description": "click filter", "preconditions": [], "postconditions": []},
    {"name": "hitTestInputColumn", "signature": "export function hitTestInputColumn(geom: InputLineGeometry, col0: number): number", "returns": "grapheme boundary in [0, buffer.length]", "description": "column → index, replaying clipInputViewport", "preconditions": ["geom.cursor is a grapheme boundary"], "postconditions": ["BC-INV-002", "BC-INV-003", "BC-INV-004"]},
    {"name": "moveCursorTo", "signature": "export function moveCursorTo(state: InputCoreState, index: number): InputCoreState", "returns": "same reference if unchanged", "description": "clamp + snap down to grapheme boundary", "preconditions": [], "postconditions": ["buffer unchanged", "cursor ∈ graphemeOffsets"]},
    {"name": "isMouseClickEnabled", "signature": "export function isMouseClickEnabled(raw: string | undefined): boolean", "returns": "isExplicitlyEnabled(raw ?? '')", "description": "env gate", "preconditions": [], "postconditions": ["undefined → false"]},
    {"name": "createMouseReportingSwitch", "signature": "export function createMouseReportingSwitch(write: (s: string) => void, proc: Pick<NodeJS.Process, 'once' | 'removeListener'> = process): MouseReportingSwitch", "returns": "idempotent switch", "description": "mode writes + exit safety net", "preconditions": [], "postconditions": ["BC-INV-007"]}
  ],
  "types_defined": [
    {"name": "SgrMouseEvent", "kind": "interface (readonly)", "fields": [{"name": "code", "type": "number"}, {"name": "button", "type": "0|1|2|3"}, {"name": "shift|meta|ctrl|motion|wheel", "type": "boolean"}, {"name": "press", "type": "boolean"}, {"name": "col", "type": "number", "semantics": "0-based"}, {"name": "row", "type": "number", "semantics": "1-based"}]},
    {"name": "MouseAssemblerState", "kind": "discriminated union", "fields": [{"name": "phase", "type": "'idle' | 'collecting'"}, {"name": "body", "type": "string", "semantics": "collecting only"}, {"name": "startedAt", "type": "number", "semantics": "collecting only, epoch ms"}]},
    {"name": "MouseFeedResult", "kind": "interface (readonly)", "fields": [{"name": "state", "type": "MouseAssemblerState"}, {"name": "consumed", "type": "boolean"}, {"name": "event", "type": "SgrMouseEvent | null"}]},
    {"name": "InputLineGeometry", "kind": "interface (readonly)", "fields": [{"name": "buffer", "type": "string"}, {"name": "cursor", "type": "number"}, {"name": "leadCols", "type": "number"}, {"name": "availableWidth", "type": "number"}, {"name": "suffixWidth", "type": "number"}]},
    {"name": "MouseReportingSwitch", "kind": "interface", "fields": [{"name": "enabled", "type": "readonly boolean"}, {"name": "enable", "type": "() => void"}, {"name": "disable", "type": "() => void"}]}
  ],
  "dependencies": ["../display.js: displayWidth, splitGraphemes, suffixDisplayWidth", "../input-core.js: type InputCoreState", "../../config/env-helpers.js: isExplicitlyEnabled"],
  "host_imports_required": [
    "import { createMouseReportingSwitch } from './input/mouse.js';  // lifecycle.mode.ts",
    "import { isMouseClickEnabled, MOUSE_IDLE, type MouseAssemblerState, type MouseReportingSwitch } from './input/mouse.js';  // terminal-compositor.ts",
    "import { handleMouseKeypress } from './terminal-compositor.mouse.js';  // input-dispatch.ts"
  ],
  "second_module": {
    "module_name": "src/cli/terminal-compositor.mouse.ts",
    "exports": [
      {"name": "inputLineGeometry", "signature": "export function inputLineGeometry(self: MouseDispatchHost): InputLineGeometry", "returns": "geometry identical to render.ts:171-173 + suffix width", "preconditions": [], "postconditions": ["leadCols = contentBand(cols).margin.length + displayWidth(stripAnsi(prompt))"]},
      {"name": "handleMouseKeypress", "signature": "export function handleMouseKeypress(self: MouseDispatchHost, key: { readonly sequence?: string }, now: number = Date.now()): boolean", "returns": "consumed", "preconditions": ["called before handlePickerKey"], "postconditions": ["≤ 1 applyEdit per report", "BC-INV-001"]}
    ],
    "types_defined": [{"name": "MouseDispatchHost", "kind": "interface", "fields": "see §1.6"}],
    "dependencies": ["./input/mouse.js", "./render/measure.js: contentBand", "./display.js: displayWidth, stripAnsi"]
  }
}
```

## 10. graft_points

Every anchor was checked with `grep -n` on 2026-12-23 at HEAD `a6169358f` and is unique in its file.

```json
[
  {"id": "GP-001", "host_file": "src/cli/terminal-compositor.input-dispatch.ts", "location": "imports", "anchor_text": "import { CPR_REPLY_RE } from './terminal-compositor.lifecycle.cpr.js';", "action": "add_after", "content": "import { handleMouseKeypress } from './terminal-compositor.mouse.js';", "description": "import the mouse adapter", "test_coverage_exists": true},
  {"id": "GP-002", "host_file": "src/cli/terminal-compositor.input-dispatch.ts", "location": "call_site", "anchor_text": "  if (CPR_REPLY_RE.test(key?.sequence ?? '')) return;", "action": "add_after", "content": "\n  // Mouse (#6064): readline splits an SGR report into per-byte keypresses;\n  // the assembler swallows every piece (even when the feature is off) and\n  // moves the caret on a plain left click on the input row. MUST precede\n  // handlePickerKey and handlePrintable so no report byte leaks into either.\n  if (handleMouseKeypress(self, key)) return;", "description": "first guard after CPR in the ordered dispatch chain (input-dispatch.ts:227)", "test_coverage_exists": true},
  {"id": "GP-003", "host_file": "src/cli/terminal-compositor.lifecycle.mode.ts", "location": "imports", "anchor_text": "import type { LifecycleHost } from './terminal-compositor.lifecycle.js';", "action": "add_after", "content": "import { createMouseReportingSwitch } from './input/mouse.js';", "description": "switch factory", "test_coverage_exists": true},
  {"id": "GP-004", "host_file": "src/cli/terminal-compositor.lifecycle.mode.ts", "location": "call_site", "anchor_text": "    self.stdout.write('\\x1b[?2004l\\x1b[?1011l');\n  } catch {\n    /* stdout closed — best-effort */\n  }\n}", "action": "add_after", "content": "\n/**\n * Enable SGR mouse click reporting (#6064) when AFK_MOUSE_CLICK is on.\n * Paired with disableMouseReporting on every TTY hand-off (disarm, suspend).\n */\nexport function enableMouseReporting(self: LifecycleHost): void {\n  if (!self.mouseClickEnabled) return;\n  self.mouseReporting ??= createMouseReportingSwitch((s) => { self.stdout.write(s); });\n  try { self.mouseReporting.enable(); } catch { /* stdout closed — best-effort */ }\n}\n\n/** Disable mouse reporting. Must run BEFORE exitRawMode (drain ordering). */\nexport function disableMouseReporting(self: LifecycleHost): void {\n  self.mouseReporting?.disable();\n}", "description": "mode toggles live beside bracketed paste (D-004)", "test_coverage_exists": false},
  {"id": "GP-005", "host_file": "src/cli/terminal-compositor.lifecycle.ts", "location": "imports", "anchor_text": "import { enterRawMode, exitRawMode, enableBracketedPasteAndScrollKey, disableBracketedPasteAndScrollKey } from './terminal-compositor.lifecycle.mode.js';", "action": "replace", "content": "import { enterRawMode, exitRawMode, enableBracketedPasteAndScrollKey, disableBracketedPasteAndScrollKey, enableMouseReporting, disableMouseReporting } from './terminal-compositor.lifecycle.mode.js';\nimport type { MouseReportingSwitch } from './input/mouse.js';", "description": "import toggles + switch type", "test_coverage_exists": true},
  {"id": "GP-006", "host_file": "src/cli/terminal-compositor.lifecycle.ts", "location": "type_annotation", "anchor_text": "  handleKeypress: ((char: string | undefined, key: KeyInfo) => void) | null;", "action": "add_after", "content": "  /** #6064: AFK_MOUSE_CLICK gate, resolved once at construction. Optional for test doubles. */\n  readonly mouseClickEnabled?: boolean;\n  /** #6064: lazily-created idempotent DEC 1000/1006 switch. */\n  mouseReporting?: MouseReportingSwitch | null;", "description": "LifecycleHost fields (optional ⇒ existing doubles compile)", "test_coverage_exists": true},
  {"id": "GP-007", "host_file": "src/cli/terminal-compositor.lifecycle.ts", "location": "call_site", "anchor_text": "  enableBracketedPasteAndScrollKey(self);\n  self.stdin.resume();", "action": "replace", "content": "  enableBracketedPasteAndScrollKey(self);\n  enableMouseReporting(self);\n  self.stdin.resume();", "description": "arm() enables reporting", "test_coverage_exists": true},
  {"id": "GP-008", "host_file": "src/cli/terminal-compositor.lifecycle.ts", "location": "call_site", "anchor_text": "    disableBracketedPasteAndScrollKey(self);\n    exitRawMode(self);", "action": "replace", "content": "    disableMouseReporting(self);\n    disableBracketedPasteAndScrollKey(self);\n    exitRawMode(self);", "description": "disarm() disables before raw-mode restore", "test_coverage_exists": true},
  {"id": "GP-009", "host_file": "src/cli/terminal-compositor.lifecycle.ts", "location": "call_site", "anchor_text": "  try { self.stdin.setRawMode(false); } catch { /* noop */ }", "action": "add_before", "content": "  disableMouseReporting(self);", "description": "suspendInput() hands a clean TTY to $EDITOR / elicitation readline", "test_coverage_exists": true},
  {"id": "GP-010", "host_file": "src/cli/terminal-compositor.lifecycle.ts", "location": "call_site", "anchor_text": "  try { self.stdin.setRawMode(true); } catch { /* noop */ }", "action": "add_after", "content": "  enableMouseReporting(self);", "description": "resumeInput() re-enables", "test_coverage_exists": true},
  {"id": "GP-011", "host_file": "src/cli/terminal-compositor.ts", "location": "imports", "anchor_text": "import { env } from '../config/env.js';", "action": "add_after", "content": "import { isMouseClickEnabled, MOUSE_IDLE, type MouseAssemblerState, type MouseReportingSwitch } from './input/mouse.js';", "description": "class field initializers", "test_coverage_exists": true},
  {"id": "GP-012", "host_file": "src/cli/terminal-compositor.ts", "location": "registration", "anchor_text": "  handleKeypress: ((char: string | undefined, key: KeyInfo) => void) | null = null;", "action": "add_after", "content": "  /** #6064 click-to-position — see src/cli/terminal-compositor.mouse.ts. @internal */\n  readonly mouseClickEnabled = isMouseClickEnabled(env.AFK_MOUSE_CLICK);\n  /** @internal */\n  mouseAssembler: MouseAssemblerState = MOUSE_IDLE;\n  /** @internal */\n  mouseReporting: MouseReportingSwitch | null = null;", "description": "state on the class (no-closure invariant)", "test_coverage_exists": true},
  {"id": "GP-013", "host_file": "src/config/env.display.ts", "location": "config", "anchor_text": "] as const satisfies readonly EnvVarMeta[];", "action": "add_before", "content": "  {\n    name: 'AFK_MOUSE_CLICK',\n    description:\n      'Opt-in: set to 1 to move the input cursor with a left mouse click (DEC 1000+1006 SGR ' +\n      'reporting). While enabled the terminal sends mouse-wheel events to AFK instead of ' +\n      'scrolling its scrollback, and plain drag-select needs Shift (Option on iTerm2). ' +\n      'Default off.',\n    type: 'boolean',\n    required: false,\n    default: '',\n    example: '1',\n    category: 'display',\n  },", "description": "register the env var; makes env.AFK_MOUSE_CLICK typed", "test_coverage_exists": false}
]
```

## 11. call_graph

```json
{
  "called_by": [
    {"function": "dispatchKey", "file": "src/cli/terminal-compositor.input-dispatch.ts", "line": 228, "context": "handleMouseKeypress: first guard after the CPR guard (GP-002); every keypress on the armed compositor"},
    {"function": "arm", "file": "src/cli/terminal-compositor.lifecycle.ts", "line": 372, "context": "enableMouseReporting after bracketed paste (GP-007)"},
    {"function": "disarm", "file": "src/cli/terminal-compositor.lifecycle.ts", "line": 641, "context": "disableMouseReporting before exitRawMode (GP-008)"},
    {"function": "suspendInput", "file": "src/cli/terminal-compositor.lifecycle.ts", "line": 234, "context": "disableMouseReporting before setRawMode(false) (GP-009)"},
    {"function": "resumeInput", "file": "src/cli/terminal-compositor.lifecycle.ts", "line": 266, "context": "enableMouseReporting after setRawMode(true) (GP-010)"},
    {"function": "TerminalCompositor field initializers", "file": "src/cli/terminal-compositor.ts", "line": 389, "context": "isMouseClickEnabled(env.AFK_MOUSE_CLICK), MOUSE_IDLE (GP-012)"}
  ],
  "calls": [
    {"function": "displayWidth, splitGraphemes, suffixDisplayWidth, stripAnsi", "module": "src/cli/display.ts", "context": "cell widths + the exact scroll window clipInputViewport uses"},
    {"function": "contentBand", "module": "src/cli/render/measure.ts", "context": "AFK_CENTER_CONTENT margin in leadCols"},
    {"function": "isExplicitlyEnabled", "module": "src/config/env-helpers.ts", "context": "env gate"},
    {"function": "KeyDispatchHost.applyEdit", "module": "src/cli/terminal-compositor.input-dispatch.ts", "context": "single cursor-move edit → autocomplete/ghost refresh + scheduleRepaint"},
    {"function": "process.once('exit') / removeListener", "module": "node:process", "context": "safety-net MOUSE_DISABLE"}
  ],
  "dependency_direction": "internal",
  "notes": "input/mouse.ts is a leaf (no compositor imports). terminal-compositor.mouse.ts depends on it and on the RenderHost-compatible fields only. reader.ts (non-compositor fallback) never enables reporting and is untouched. The multiline spec (#6065) adds hitTestInputRows beside hitTestInputColumn and swaps the call in handleMouseKeypress"
}
```
