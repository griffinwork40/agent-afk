# multiline-input (#6065) — Goibniu Live Spec

```yaml
spec_format: live-spec v0.2.0
title: Multi-row input rendering in the compositor prompt
slug: multiline-input-goibniu
issue: "#6065"
status: review
surface_type: tui
operator_facing: true
complexity: complex
author: Goibniu (Dragonlight craftsman agent)
date: 2026-12-23
companion_spec: specs/multiline-input-afk-live-spec.md
related_spec: specs/click-to-position-goibniu-live-spec.md (TM-006 here extends its hit test)
```

## Description

Today `renderInputLine` (`src/cli/terminal-compositor.render.ts:50-179`) always returns ONE row.
`clipInputViewport` (`:199-249`) scrolls long buffers left behind a `…` marker, and a buffer that contains
`\n` (Shift+Enter soft newline, `input-dispatch.enter.ts:168`) renders on one physical line with the
newline embedded. This spec replaces that with a pre-wrapped **input block** of 1..`maxInputRows` rows.
Wrapping uses the same semantics as `echo.ts` (`visualRowCount`, `visualCursorPos`,
`buildVisualPositionMap`), so `InputCore.moveUpLine/moveDownLine` and the renderer cannot drift.

### Craftsman findings (verified against the code, 2026-12-23)

1. **Why one row today.** The contract at `render.ts:164-170` exists because `CupFrameRenderer` hard-wraps
   any logical line wider than `stdout.columns`, so logical rows ≠ physical rows. We keep that contract
   **per row**: every row we emit has `displayWidth ≤ bandWidth - 1`. The block is joined with `\n` into the
   single `inputLine` string, so logical == physical and `computeFramePosition`'s `measure()`
   (`frame.position.ts:78`) counts it correctly.
2. **The commit path already measures the frame.** `snapshotCommitGeometry` takes `prevTopRow` from
   `lastMeasuredFrameTop` (`commit-geometry.ts:113-118`), which `repaint` sets from the measured multi-row frame
   (`frame.ts:238`). The frame already changes height for the dropdown, so the normal path needs no change.
   This agrees with the AFK-native finding.
3. **Two collapsed-frame fallbacks still assume a one-row input.** The AFK-native spec missed these.
   `commit-geometry.ts:119` (`frameTop = … rows - 1 - extraRows`, reached when `prevTopRow ≤ 1`) and
   `commit-phase3-hold.ts:139` (`collapsedFrameTop = rows - 1 - extraRows`) both model the frame collapsed
   to just the input row. With an N-row input block, the collapsed frame's top is `rows - extraRows - N`.
   If it stays as is, `committedBandBottomRow` is set N-1 rows too low and lands inside the input block.
   `repositionCommittedBand` then re-pins against stale geometry. **Decision:** add one pure helper,
   `collapsedFrameTop(rows, extraRows, inputRows)`, and graft both sites to it. The value comes from a host field
   `lastInputRows` that `repaint` writes. This is the scroll-region accounting update that commit-geometry.ts needs.
4. **The viewport budget hard-codes `+ 1` for the input line** (`frame.layout.ts:247`). It needs an `inputRows`
   parameter so the overlay is trimmed by the extra rows and the frame never exceeds `rows - 1 - extraRows`.
5. **Compositor ↑/↓ never moves inside the draft.** `handleVerticalNav` (`input-dispatch.ts:518-614`) goes straight
   to history, whereas the fallback reader tries `InputCore.moveUpLine` first (`reader.keypress.nav.ts:48`).
   A multi-row block without row navigation would be a regression in feel, so the compositor gets the same
   move-first-then-history order. The width it uses is the same as the renderer's.
6. **The cursor is drawn, not placed.** The compositor paints a caret glyph (`▏` / inverse video) and
   never moves the terminal cursor inside the frame. "Cursor placement" here means choosing **which row**
   the caret sits on and keeping it inside the visible window. That is `visualCursorPos(...).row`.
7. **Last-column safety.** Wrap width = `bandWidth - 1`, never the final terminal column. This avoids the
   DECAWM deferred-wrap duplication documented at `echo.ts:94-105`.

## 1. behavioral_contract

### 1.1 Inputs / outputs

```json
{
  "inputs": [
    {"name": "input", "type": "InputCoreState", "constraints": "cursor is a grapheme boundary; buffer may contain '\\n' (Shift+Enter, paste)", "source": "TerminalCompositor.input"},
    {"name": "geometry", "type": "{ cols: number; rows: number; extraRows: number; margin: string; promptText: string }", "constraints": "cols/rows default 80/24", "source": "stdout + scrollRegion + contentBand + promptTextFn"},
    {"name": "decorations", "type": "{ ghost: string; suffix: string; caretVisible: boolean; shellMode: boolean; formatInputBuffer?: (s: string) => string }", "constraints": "ghost already control-stripped (render.ts:144)", "source": "RenderHost"}
  ],
  "outputs": [
    {"name": "inputLine", "type": "string", "guarantees": "1..maxInputRows rows joined by '\\n'; every row displayWidth(stripAnsi(row)) ≤ cols - 1; caret glyph appears exactly once, on the caret row"},
    {"name": "lastInputRows", "type": "number", "guarantees": "= inputLine.split('\\n').length after every non-picker repaint"}
  ]
}
```

### 1.2 Operations

| ID | Operation | Preconditions | Postconditions |
|----|-----------|---------------|----------------|
| BC-OP-001 | `layoutInputBlock(p)` | `p.wrapCols ≥ 2`, `p.maxRows ≥ 1` | rows wrap with `buildVisualPositionMap(buffer, promptWidth, wrapCols)` semantics: row 0 starts after the prompt, continuation rows at column 0, `\n` forces a new row. `totalRows = max(visualRowCount(...)+1, caretRow+1)`; the extra row covers the deferred-wrap caret. `caretRow = visualCursorPos(buffer, cursor, promptWidth, wrapCols).row`. The visible window is `maxRows` rows: `windowStart = clamp(caretRow - maxRows + 1, 0, max(0, totalRows - maxRows))`. Ghost renders only on the caret row and only if it fits in what is left of that row. The suffix is appended to the last row if it fits, otherwise it gets its own row (which counts toward `maxRows`) |
| BC-OP-002 | `renderInputLine(self)` (modified) | as today | **fast path**: buffer has no `\n` and `total ≤ availableWidth` → output byte-identical to today. **fallback**: `maxInputRowsFor(...) === 1` → today's `clipInputViewport` output. **otherwise**: `margin + layoutInputBlock(...).rows.join('\n' + margin)` (rows after the first carry the margin too) |
| BC-OP-003 | `maxInputRowsFor(rows, extraRows)` | none | `clamp(floor((rows - 1 - extraRows) / 3), 1, 8)` |
| BC-OP-004 | `computeViewportLayout(..., inputRows = 1)` | `inputRows ≥ 1` | `fixedRows` counts `inputRows` instead of `1`; with `inputRows = 1` the output is byte-identical to today |
| BC-OP-005 | `collapsedFrameTop(rows, extraRows, inputRows)` | none | `max(1, rows - extraRows - max(1, inputRows))`; equals today's `rows - 1 - extraRows` when `inputRows = 1` |
| BC-OP-006 | compositor ↑/↓ (modified `handleVerticalNav`) | dropdown closed | try `InputCore.moveUpLine/moveDownLine(input, wrapCols, promptWidth)` first; if `moved`, `applyEdit` and reset recall; otherwise use today's queue-pop / history behavior unchanged |

### 1.3 Invariants (fast-check, `numRuns: 500`, grapheme arbitrary incl. CJK/emoji/ZWJ/flags/combining/`\n`)

- **BC-INV-001 Width.** ∀ rows r in the output: `displayWidth(stripAnsi(r)) ≤ cols - 1`, so CupFrameRenderer never hard-wraps and physical rows = logical rows.
- **BC-INV-002 Height.** `1 ≤ rows.length ≤ maxInputRowsFor(rows, extraRows)`. The assembled frame satisfies `frameLines.length ≤ rows - 1 - extraRows`.
- **BC-INV-003 Caret visible.** The caret row is inside the window. Exactly one caret cell (`▏` or inverse video) is present.
- **BC-INV-004 Lossless when it fits.** If `totalRows ≤ maxRows` and there is no ghost or suffix, then concatenating the stripped rows (minus the prompt and caret-at-end bar), with `\n` restored at logical-line breaks, gives back `buffer`.
- **BC-INV-005 Nav/render agreement.** After ↑ (moved), `visualCursorPos(newBuffer, newCursor).row === oldCaretRow - 1`. The row the user sees the caret move to is the row the model reports.
- **BC-INV-006 Single-row regression lock.** For any buffer with no `\n` that fits in one row, the output equals the pre-change `renderInputLine` (golden snapshot copied into the test before the graft).
- **BC-INV-007 Commit lands once.** After a commit while `lastInputRows = N`, `committedBandBottomRow < frameTop` and the existing commit-geometry and scrollback-duplication suites stay green with N ∈ {1,3,8}.

### 1.4 Edge cases / error states

| ID | Scenario | Expected |
|----|----------|----------|
| BC-EDGE-001 | Buffer ends with `\n` | An empty last row holds the caret `▏` |
| BC-EDGE-002 | Caret exactly at the wrap boundary | Caret on the next row, column 0 (deferred-wrap row counted) |
| BC-EDGE-003 | Wide grapheme does not fit at the row end | It moves whole to the next row (string-width semantics of buildVisualPositionMap) |
| BC-EDGE-004 | 2000-line paste | Window of maxRows around the caret; O(n) layout (buildVisualPositionMap single pass) |
| BC-EDGE-005 | Terminal < 7 rows → maxRows 1 | Today's single-row clip |
| BC-EDGE-006 | Resize while multi-row | Next repaint re-lays out at the new width. SIGWINCH stale guards are unchanged |
| BC-EDGE-007 | Dropdown open with a multi-row block | The dropdown sits above the block (the block is still the last frame lines). The layout budget counts both |
| BC-EDGE-008 | Picker mode | Input block is not rendered. `lastInputRows` keeps its last value, and the picker frame is bottom-pinned |
| ES-001 | `prevTopRow ≤ 1` fallback with N-row block | `collapsedFrameTop` gives the correct top, so the band never overlaps the block |

### 1.5 Signatures (TypeScript)

```ts
// src/cli/terminal-compositor.input-block.ts — new pure module
export interface InputBlockParams {
  readonly buffer: string;
  readonly cursor: number;
  readonly promptText: string;          // styled; rendered at the start of row 0
  readonly promptWidth: number;         // displayWidth(stripAnsi(promptText))
  readonly wrapCols: number;            // contentBand(cols).width - 1  (last-column safety)
  readonly maxRows: number;
  readonly caretVisible: boolean;
  readonly shellMode: boolean;
  readonly ghost: string;               // raw, unstyled remainder ('' = none)
  readonly ghostStyle: (s: string) => string;
  readonly suffix: string;              // styled '  [queued]' or ''
  readonly formatInputBuffer?: (segment: string) => string;
}
export interface InputBlockLayout {
  readonly rows: readonly string[];          // unmargined, styled
  readonly rowStartIndex: readonly number[]; // buffer index of each visible row's first grapheme
  readonly windowStart: number;              // first visible visual row
  readonly totalRows: number;
  readonly caretRow: number;                 // absolute visual row (not window-relative)
}
export function layoutInputBlock(p: InputBlockParams): InputBlockLayout;
export function maxInputRowsFor(rows: number, extraRows: number): number;
export function collapsedFrameTop(rows: number, extraRows: number, inputRows: number): number;
/** Width/prompt metrics shared by renderer and ↑/↓ so they cannot drift (BC-INV-005). */
export function inputBlockMetrics(host: {
  readonly stdout?: { readonly columns?: number };
  readonly promptTextFn?: (buffer: string) => string;
  readonly input: { readonly buffer: string };
}): { wrapCols: number; promptWidth: number };
/** Click support for #6064: visual (rowInBlock, col0-after-margin) → grapheme boundary. */
export function hitTestInputBlock(layout: InputBlockLayout, buffer: string, promptWidth: number, wrapCols: number, rowInBlock: number, col0: number): number;
```

None of these throw. Out-of-range numeric inputs are clamped (`maxRows < 1 → 1`, `wrapCols < 2 → 2`).

## 2. constitution_refs

```json
[
  {"type": "architecture", "ref": "src/cli/terminal-compositor.render.ts:164-170", "constraint": "No rendered row may exceed the terminal width (now enforced per row instead of per line)"},
  {"type": "architecture", "ref": "src/cli/terminal-compositor.frame.lines.ts:40-48", "constraint": "Input stays the LAST frame entry (DECSTBM bottom anchor); the block occupies the last N lines"},
  {"type": "architecture", "ref": "src/cli/input/echo.ts:218-241", "constraint": "One width primitive for render + navigation (buildVisualPositionMap)"},
  {"type": "architecture", "ref": "src/cli/terminal-compositor.commit-geometry.ts:20-27", "constraint": "Atomic geometry snapshot: inputRows is read once per commit from lastInputRows"},
  {"type": "compatibility", "ref": "src/cli/input/echo.ts:94-105", "constraint": "Never paint the final terminal column (DECAWM deferred-wrap tripling)"},
  {"type": "coding_standard", "ref": "src/cli/terminal-compositor.frame.ts:1-25", "constraint": "Free functions on narrow Host interfaces; new host fields optional or defaulted so test doubles compile"},
  {"type": "performance", "ref": "src/cli/input/echo.ts:242", "constraint": "Layout is O(buffer length) per repaint; no O(n²) visualCursorPos probing"},
  {"type": "coding_standard", "ref": "package.json", "constraint": "vitest + fast-check (added by click-to-position TM-001 or here TM-001, whichever lands first)"}
]
```

## 3. design_contract

```json
{
  "visual_language": {"palette": "unchanged (formatInputBuffer / palette.shell / palette.caret / palette.dim ghost)", "spacing_system": "terminal cells; centering margin prefixes every block row"},
  "surfaces": [{"name": "compositor input block", "type": "tui_screen", "description": "The prompt on row 0, wrapped continuation rows below starting at the content-band left edge, and the caret on its visual row. It grows upward as rows are added, and the overlay above gives up rows first", "layout": {"structure": "overlay … | gap | dropdown | hint | input row 0 … input row N-1 (bottom-pinned)", "key_hints": "none added"}}],
  "interaction_model": {"navigation": "↑/↓ move between visual rows of the draft; at the top/bottom row they fall through to queue/history as today", "feedback": "the block height changes in the same frame as the edit", "empty_states": "one row: prompt + ▏", "loading_states": "unchanged; the spinner row sits above the block"},
  "accessibility": {"keyboard_only": "full", "no_hidden_text": "when the draft exceeds maxRows, the caret row always stays visible and ↑/↓ scroll the window; the hidden-row count indicator is deferred (gap G-1)"}
}
```

## 4. user_stories

```json
[
  {
    "id": "US-001", "role": "operator", "action": "see my whole multi-paragraph prompt while I compose it", "outcome": "I can review what I am about to send without guessing what is behind a '…'",
    "narrative_arc": {"setup": "The operator writes a three-paragraph task with Shift+Enter breaks", "rising_action": "Today the line collapses into one row and scrolls left; the earlier paragraphs vanish", "climax": "With this feature the block grows to show every paragraph, and ↑ walks the caret back into paragraph one", "resolution": "They fix the first paragraph and submit with confidence"},
    "five_whys": [
      {"question": "Why see the whole prompt?", "answer": "Because I review instructions before sending them to an autonomous agent"},
      {"question": "Why review?", "answer": "Because a wrong instruction costs a whole agent turn, minutes of tool calls"},
      {"question": "Why is a wasted turn costly?", "answer": "Because I then have to read, interrupt, and re-explain, which takes me out of flow"},
      {"question": "Why is flow the concern?", "answer": "Because my sessions are long single-focus blocks and re-entry is expensive"},
      {"question": "Why is that root?", "answer": "Because AFK exists to protect operator flow; the composer is where intent is formed"}
    ],
    "root_motivation": "The operator must be able to see and edit their full intent before it is sent",
    "edge_cases_as_complications": [
      {"complication": "A 300-line paste", "resolution": "Window of up to 8 rows around the caret; the overlay keeps its space (BC-EDGE-004)"},
      {"complication": "A tiny terminal", "resolution": "Degrades to today's single-row clip (BC-EDGE-005)"}
    ],
    "error_states_as_failure_endings": [
      {"failure": "The committed answer overwrites the bottom rows of the draft", "ending": "Prevented by collapsedFrameTop (ES-001, BC-INV-007)", "recovery_path": "n/a"}
    ],
    "acceptance_criteria_refs": ["BC-OP-001", "BC-OP-002", "BC-INV-001", "BC-INV-003", "BC-INV-007"]
  }
]
```

## 5. task_map

```json
[
  {"id": "TM-001", "order": 1, "depends_on": [], "title": "fast-check devDependency (skip if click spec TM-001 landed)", "description": "npm i -D fast-check@^4", "build_target_type": "graft", "build_phase": "graft", "acceptance_criteria": [{"criterion": "fast-check importable in vitest", "verification_method": "unit_test", "behavioral_contract_ref": null}], "estimated_complexity": "trivial", "target_files": ["package.json", "package-lock.json"], "notes": null},
  {"id": "TM-002", "order": 2, "depends_on": ["TM-001"], "title": "golden snapshot of today's single-row render", "description": "Before any change, record renderInputLine output for 200 seeded single-row cases (ASCII/CJK/emoji, ghost, queued, shell, centered/non-centered) into a fixture", "build_target_type": "standalone_module", "build_phase": "test", "acceptance_criteria": [{"criterion": "fixture committed and asserted against the current code (green)", "verification_method": "unit_test", "behavioral_contract_ref": "BC-INV-006"}], "estimated_complexity": "trivial", "target_files": ["src/cli/terminal-compositor.render.golden.test.ts", "src/cli/__fixtures__/render-input-line.golden.json"], "notes": "Locks BC-INV-006 before the graft"},
  {"id": "TM-003", "order": 3, "depends_on": ["TM-001"], "title": "pure input-block layout module", "description": "layoutInputBlock, maxInputRowsFor, collapsedFrameTop, inputBlockMetrics, hitTestInputBlock", "build_target_type": "standalone_module", "build_phase": "test", "acceptance_criteria": [
    {"criterion": "PROPERTY BC-INV-001/002/003 over random buffers, cursors, wrapCols∈[10,200], maxRows∈[1,10]", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-001"},
    {"criterion": "PROPERTY BC-INV-004 lossless when it fits", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-004"},
    {"criterion": "PROPERTY caretRow === visualCursorPos(buffer,cursor,promptWidth,wrapCols).row and rowStartIndex agrees with buildVisualPositionMap", "verification_method": "property_test", "behavioral_contract_ref": "BC-OP-001"},
    {"criterion": "PROPERTY hitTestInputBlock(layout, …, r, c) returns a grapheme boundary whose (row,col) from buildVisualPositionMap is the cell containing (windowStart + r, c)", "verification_method": "property_test", "behavioral_contract_ref": "BC-OP-001"},
    {"criterion": "examples: 'abc\\n' → 2 rows, caret on row 1; caret at exact wrap → extra row; collapsedFrameTop(24,0,1)=23, (24,1,3)=20, (3,0,8)=1; maxInputRowsFor(24,0)=7, (6,0)=1, (100,0)=8", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-003, BC-OP-005, BC-EDGE-001, BC-EDGE-002"}
  ], "estimated_complexity": "complex", "target_files": ["src/cli/terminal-compositor.input-block.ts", "src/cli/terminal-compositor.input-block.test.ts", "src/cli/terminal-compositor.input-block.property.test.ts"], "notes": null},
  {"id": "TM-004", "order": 4, "depends_on": ["TM-002", "TM-003"], "title": "wire block into renderer + frame budget + commit fallbacks", "description": "GP-001..GP-012", "build_target_type": "graft", "build_phase": "graft", "acceptance_criteria": [
    {"criterion": "golden snapshot (TM-002) still green", "verification_method": "unit_test", "behavioral_contract_ref": "BC-INV-006"},
    {"criterion": "the existing test 'the rendered line is a single logical line' (render.test.ts:335) is REWRITTEN to assert BC-INV-001 per row (it encodes the old contract this spec replaces)", "verification_method": "unit_test", "behavioral_contract_ref": "BC-INV-001"},
    {"criterion": "computeViewportLayout with inputRows=1 deep-equals the old output; with inputRows=4 the overlay budget shrinks by 3", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-004"},
    {"criterion": "@xterm/headless harness: 3-row draft, commit a 10-line answer → answer appears once in scrollback, draft rows intact, frame at bottom (N ∈ {1,3,8})", "verification_method": "integration_test", "behavioral_contract_ref": "BC-INV-007"},
    {"criterion": "npm test + tsc --noEmit green", "verification_method": "integration_test", "behavioral_contract_ref": null}
  ], "estimated_complexity": "standard", "target_files": ["src/cli/terminal-compositor.render.ts", "src/cli/terminal-compositor.frame.layout.ts", "src/cli/terminal-compositor.frame.ts", "src/cli/terminal-compositor.ts", "src/cli/terminal-compositor.commit-geometry.ts", "src/cli/terminal-compositor.commit-phase3-hold.ts", "src/cli/terminal-compositor.committed-band-commit.ts"], "graft_points_ref": "GP-001..GP-012", "notes": null},
  {"id": "TM-005", "order": 5, "depends_on": ["TM-004"], "title": "compositor ↑/↓ row navigation", "description": "GP-013..GP-015", "build_target_type": "graft", "build_phase": "graft", "acceptance_criteria": [
    {"criterion": "PROPERTY BC-INV-005 via dispatchKey on a host double", "verification_method": "property_test", "behavioral_contract_ref": "BC-INV-005"},
    {"criterion": "single-row buffer: ↑ still recalls history (existing input-dispatch history tests green); empty buffer + queue: ↑ still pops the queue", "verification_method": "unit_test", "behavioral_contract_ref": "BC-OP-006"}
  ], "estimated_complexity": "standard", "target_files": ["src/cli/terminal-compositor.input-dispatch.ts"], "graft_points_ref": "GP-013..GP-015", "notes": null},
  {"id": "TM-006", "order": 6, "depends_on": ["TM-005"], "title": "multi-row click (#6064 integration)", "description": "Only after click-to-position TM-005 lands: in handleMouseKeypress, map e.row to rowInBlock = e.row - (lastMeasuredFrameBottom - lastInputRows + 1) and call hitTestInputBlock whenever lastInputRows > 1", "build_target_type": "graft", "build_phase": "graft", "acceptance_criteria": [{"criterion": "click on row 2 of a 3-row block moves the caret to the grapheme under the pointer; clicks above the block are ignored", "verification_method": "integration_test", "behavioral_contract_ref": "BC-OP-001"}], "estimated_complexity": "standard", "target_files": ["src/cli/terminal-compositor.mouse.ts"], "graft_points_ref": "GP-016", "notes": "anchor is the guard line the click spec prescribes"}
]
```

## 6. discovery_provenance

```json
{
  "method": "codebase_read (no operator interview available to this subagent; intent from issue #6065 brief)",
  "sessions": [{"session_id": "goibniu-6065 (chain_f938ae4bcbfc85c41e4ac27b runs 1-3)", "date": "2026-12-23", "duration_minutes": 35, "summary": "read render.ts, echo.ts, reader.repaint.ts:151-187, commit-geometry.ts, commit-phase3-hold.ts, frame.ts, frame.layout.ts, frame.lines.ts, frame.position.ts, input-dispatch.ts nav, input-core.ts", "topics_covered": ["why single-row", "frame budget", "commit fallbacks", "nav parity"], "prompts_used": ["Walk me through what happens when the buffer wraps", "And then what happens at commit time?", "What if the frame is collapsed (prevTopRow ≤ 1)?"], "open_questions_remaining": ["maxRows cap value (8 chosen)", "hidden-row indicator design (G-1)"]}],
  "research_notes": [
    {"topic": "fallback reader precedent", "findings": "reader.repaint.ts:170-185 already renders multi-row with visualRowCount/visualCursorPos and cursor-up math", "decision": "reuse the same primitives in the compositor via buildVisualPositionMap"},
    {"topic": "commit geometry", "findings": "normal path reads lastMeasuredFrameTop (multi-row safe); fallbacks at commit-geometry.ts:119 and commit-phase3-hold.ts:139 assume a 1-row frame", "decision": "collapsedFrameTop helper + lastInputRows host field"},
    {"topic": "viewport budget", "findings": "frame.layout.ts:247 counts input as 1 row", "decision": "inputRows parameter, default 1"}
  ],
  "ideal_state": "The composer shows what I wrote, the way I wrote it, and the caret goes where I point it",
  "what_happens_when_scenarios": [
    {"scenario": "Shift+Enter twice then type", "current_behavior": "one physical row with embedded newlines → CupFrameRenderer splits it, unbudgeted rows", "desired_behavior": "three budgeted rows"},
    {"scenario": "commit during streaming with a 4-row draft", "current_behavior": "n/a", "desired_behavior": "answer above the draft, once in scrollback"}
  ],
  "five_whys_traces": [{"root_question": "Why see the whole prompt?", "chain": ["review before sending", "a wrong instruction wastes a turn", "recovery breaks flow", "re-entry is expensive", "AFK protects flow"], "root_motivation": "full intent visible and editable before send"}]
}
```

## 7. requirements_provenance

```json
{
  "formalization_sessions": [{"session_id": "goibniu-6065-formal", "date": "2026-12-23", "duration_minutes": 15, "summary": "contract + graft plan", "outputs_produced": ["BC-OP-001..006", "BC-INV-001..007", "GP-001..016"], "decisions_made": [
    {"question": "does commit-geometry.ts need changes?", "decision": "only the prevTopRow ≤ 1 fallback (line 119), plus commit-phase3-hold.ts:139", "rationale": "the normal path is measured; the fallbacks hard-code a 1-row frame (finding 3, diverges from the AFK-native 'no change')"},
    {"question": "how does the block reach the frame?", "decision": "renderInputLine returns rows joined by '\\n'; frame.ts passes inputLine.split('\\n').length as inputRows", "rationale": "keeps the FrameHost.renderInputLine(): string signature and the 'input is last' invariant"},
    {"question": "row cap", "decision": "clamp(floor((rows-1-extraRows)/3),1,8)", "rationale": "leaves ≥2/3 of the viewport for agent output"},
    {"question": "↑/↓ semantics", "decision": "move inside the draft first, then queue/history", "rationale": "parity with the fallback reader (reader.keypress.nav.ts:48)"}
  ]}],
  "completeness_assessment": {"score": 0.88, "gaps": [
    {"area": "G-1 hidden-row indicator when draft > maxRows", "severity": "low", "note": "caret row always visible; indicator is follow-up"},
    {"area": "picker-frame lastInputRows", "severity": "low", "note": "picker frames are bottom-pinned; value left at last input height"}
  ], "checklist_results": {"operations_complete": true, "edge_cases_explored": true, "error_states_mapped": true, "empty_states_defined": true, "invariants_stated": true, "five_whys_traced": true, "signatures_defined": true, "module_boundary_complete": true, "graft_points_identified": true}},
  "ambiguities_resolved": [{"item": "'use visualCursorPos for cursor placement'", "operator_response": "n/a", "resolution": "the compositor paints a caret glyph; visualCursorPos selects the caret row and drives the window (finding 6)", "affects": ["BC-OP-001"]}],
  "traceability": {"discovery_to_requirements": [{"discovery_item": "research_notes[commit geometry]", "maps_to": "BC-OP-005, BC-INV-007", "justification": "fallback rows must account for block height"}]}
}
```

## 9. module_boundary

```json
{
  "module_name": "src/cli/terminal-compositor.input-block.ts",
  "exports": [
    {"name": "layoutInputBlock", "signature": "export function layoutInputBlock(p: InputBlockParams): InputBlockLayout", "returns": "InputBlockLayout", "description": "wrap + window + decorate", "preconditions": ["cursor is a grapheme boundary"], "postconditions": ["BC-INV-001..004"]},
    {"name": "maxInputRowsFor", "signature": "export function maxInputRowsFor(rows: number, extraRows: number): number", "returns": "integer in [1,8]", "description": "row cap", "preconditions": [], "postconditions": ["BC-OP-003"]},
    {"name": "collapsedFrameTop", "signature": "export function collapsedFrameTop(rows: number, extraRows: number, inputRows: number): number", "returns": "integer ≥ 1", "description": "collapsed frame top for commit fallbacks", "preconditions": [], "postconditions": ["BC-OP-005"]},
    {"name": "inputBlockMetrics", "signature": "export function inputBlockMetrics(host): { wrapCols: number; promptWidth: number }", "returns": "shared metrics", "description": "single width source for render + nav", "preconditions": [], "postconditions": ["wrapCols = max(2, contentBand(columns ?? 80).width - 1)"]},
    {"name": "hitTestInputBlock", "signature": "export function hitTestInputBlock(layout: InputBlockLayout, buffer: string, promptWidth: number, wrapCols: number, rowInBlock: number, col0: number): number", "returns": "grapheme boundary", "description": "click mapping (#6064)", "preconditions": [], "postconditions": ["result ∈ graphemeOffsets(buffer)"]}
  ],
  "types_defined": [{"name": "InputBlockParams", "kind": "interface (readonly)", "fields": "see §1.5"}, {"name": "InputBlockLayout", "kind": "interface (readonly)", "fields": "see §1.5"}],
  "dependencies": ["./input/echo.js: buildVisualPositionMap, visualCursorPos, visualRowCount", "./display.js: displayWidth, splitGraphemes, stripAnsi, nextGraphemeIndex", "./palette.js: palette", "./render/measure.js: contentBand"],
  "host_imports_required": ["import { layoutInputBlock, maxInputRowsFor, inputBlockMetrics } from './terminal-compositor.input-block.js';  // render.ts", "import { collapsedFrameTop } from './terminal-compositor.input-block.js';  // commit-geometry.ts, commit-phase3-hold.ts", "import { inputBlockMetrics } from './terminal-compositor.input-block.js';  // input-dispatch.ts"]
}
```

---

## §10 Graft Points

```json
[
  {
    "id": "GP-001",
    "host_file": "src/cli/terminal-compositor.render.ts",
    "location": "imports",
    "anchor_text": "import { contentBand, contentMargin } from './render/measure.js';",
    "action": "add_after",
    "content": "import { layoutInputBlock, maxInputRowsFor, inputBlockMetrics } from './terminal-compositor.input-block.js';",
    "description": "Import the new module's exports into render.ts",
    "test_coverage_exists": false
  },
  {
    "id": "GP-002",
    "host_file": "src/cli/terminal-compositor.render.ts",
    "location": "call_site",
    "anchor_text": "  return margin + self.promptTextFn(self.input.buffer) + visibleLine;",
    "action": "replace",
    "content": "  if (maxInputRowsFor(self.input.buffer, availableWidth) > 1) {\n    const rows = layoutInputBlock(self.input.buffer, availableWidth, self.input.cursor);\n    return rows.map(r => margin + r).join('\\n');\n  }\n  return margin + self.promptTextFn(self.input.buffer) + visibleLine;",
    "description": "Switch to multi-row renderer when buffer requires more than one row; fall through to today's single-row path otherwise",
    "test_coverage_exists": false
  },
  {
    "id": "GP-003",
    "host_file": "src/cli/terminal-compositor.frame.layout.ts",
    "location": "call_site",
    "anchor_text": "  bandReserveRows = 0,\n): ViewportLayout {",
    "action": "replace",
    "content": "  bandReserveRows = 0,\n  inputRows = 1,\n): ViewportLayout {",
    "description": "Add inputRows parameter to computeViewportLayout",
    "test_coverage_exists": false
  },
  {
    "id": "GP-004",
    "host_file": "src/cli/terminal-compositor.frame.layout.ts",
    "location": "call_site",
    "anchor_text": "    + (hasHintRow ? 1 : 0) + 1; // +1 for the input line",
    "action": "replace",
    "content": "    + (hasHintRow ? 1 : 0) + Math.max(1, inputRows); // input area",
    "description": "Reserve N rows for the input area instead of always 1",
    "test_coverage_exists": false
  },
  {
    "id": "GP-005",
    "host_file": "src/cli/terminal-compositor.frame.ts",
    "location": "call_site",
    "anchor_text": "    contentHugBandReserve(self, self.stdout.rows ?? 24),\n  );\n  const frameLines = buildFrameLines(",
    "action": "replace",
    "content": "    contentHugBandReserve(self, self.stdout.rows ?? 24),\n    inputLine.split('\\n').length,\n  );\n  const frameLines = buildFrameLines(",
    "description": "Pass the actual input row count into computeViewportLayout",
    "test_coverage_exists": false
  },
  {
    "id": "GP-006",
    "host_file": "src/cli/terminal-compositor.frame.ts",
    "location": "call_site",
    "anchor_text": "  self.lastMeasuredFrameBottom = targetBottomRow;",
    "action": "add_after",
    "content": "  self.lastInputRows = inputLine.split('\\n').length;",
    "description": "Cache the input row count for commit-geometry fallbacks",
    "test_coverage_exists": false
  },
  {
    "id": "GP-007",
    "host_file": "src/cli/terminal-compositor.frame.ts",
    "location": "type_annotation",
    "anchor_text": "  lastMeasuredFrameBottom: number;",
    "action": "add_after",
    "content": "  lastInputRows: number;",
    "description": "Add lastInputRows field to FrameHost interface",
    "test_coverage_exists": false
  },
  {
    "id": "GP-008",
    "host_file": "src/cli/terminal-compositor.ts",
    "location": "call_site",
    "anchor_text": "  lastMeasuredFrameBottom = 0;",
    "action": "add_after",
    "content": "  lastInputRows = 1;",
    "description": "Initialise lastInputRows on the compositor class",
    "test_coverage_exists": false
  },
  {
    "id": "GP-009",
    "host_file": "src/cli/terminal-compositor.commit-geometry.ts",
    "location": "call_site",
    "anchor_text": "const collapsedFrameTop = Math.max(1, rows - 1 - extraRows);",
    "action": "replace",
    "content": "const collapsedFrameTop = collapsedFrameTopFn(rows, extraRows, self.lastInputRows ?? 1);",
    "description": "Replace inline fallback calculation with the shared helper so commit and frame agree",
    "test_coverage_exists": false
  },
  {
    "id": "GP-010",
    "host_file": "src/cli/terminal-compositor.committed-band-commit.ts",
    "location": "type_annotation",
    "anchor_text": "  lastMeasuredFrameTop: number;",
    "action": "add_after",
    "content": "  readonly lastInputRows?: number;",
    "description": "Expose lastInputRows on CommittedBandHost for phase-3 hold path",
    "test_coverage_exists": false
  },
  {
    "id": "GP-011",
    "host_file": "src/cli/terminal-compositor.commit-phase3-hold.ts",
    "location": "call_site",
    "anchor_text": "  const collapsedFrameTop = Math.max(1, rows - 1 - extraRows);",
    "action": "replace",
    "content": "  const collapsedFrameTopVal = collapsedFrameTopFn(rows, extraRows, host.lastInputRows ?? 1);",
    "description": "Replace inline fallback in phase-3 hold path; rename local to avoid clash with imported helper",
    "test_coverage_exists": false
  },
  {
    "id": "GP-012",
    "host_file": "src/cli/terminal-compositor.commit-geometry.ts",
    "location": "imports",
    "anchor_text": "import {",
    "action": "add_before",
    "content": "import { collapsedFrameTop as collapsedFrameTopFn } from './terminal-compositor.input-block.js';",
    "description": "Import helper into commit-geometry.ts",
    "test_coverage_exists": false
  },
  {
    "id": "GP-013",
    "host_file": "src/cli/input/input-dispatch.ts",
    "location": "imports",
    "anchor_text": "import {",
    "action": "add_before",
    "content": "import { inputBlockMetrics } from '../terminal-compositor.input-block.js';",
    "description": "Import inputBlockMetrics for vertical nav hit-testing",
    "test_coverage_exists": false
  },
  {
    "id": "GP-014",
    "host_file": "src/cli/input/input-dispatch.ts",
    "location": "call_site",
    "anchor_text": "    if (self.pendingSubmissions.length > 0 && self.input.buffer.length === 0) {",
    "action": "add_before",
    "content": "    if (InputCore.moveUpLine(self.input)) { applyEdit(self); return true; }",
    "description": "Arrow-up moves within draft rows first, then falls through to history",
    "test_coverage_exists": false
  },
  {
    "id": "GP-015",
    "host_file": "src/cli/input/input-dispatch.ts",
    "location": "call_site",
    "anchor_text": "    // History forward (↓) — only when history is wired in. Routes through",
    "action": "add_before",
    "content": "    if (InputCore.moveDownLine(self.input)) { applyEdit(self); return true; }",
    "description": "Arrow-down moves within draft rows first, then falls through to history",
    "test_coverage_exists": false
  },
  {
    "id": "GP-016",
    "host_file": "src/cli/terminal-compositor.mouse.ts",
    "location": "call_site",
    "anchor_text": "// multi-row click hook — see click-to-position spec GP-005",
    "action": "add_after",
    "content": "// wire inputBlockMetrics into hitTestInputColumn for multi-row mapping",
    "description": "Extend click hit-test to handle multi-row input once #6065 lands",
    "test_coverage_exists": false
  }
]
```

---

## §11 Call Graph

```json
{
  "called_by": [
    {
      "function": "repaint",
      "file": "src/cli/terminal-compositor.frame.ts",
      "line": 188,
      "context": "renders the input area on every repaint; switches to multi-row path when buffer requires it"
    },
    {
      "function": "repaint",
      "file": "src/cli/terminal-compositor.frame.ts",
      "line": 204,
      "context": "second repaint call site (held-output path)"
    },
    {
      "function": "snapshotCommitGeometry",
      "file": "src/cli/terminal-compositor.commit-geometry.ts",
      "line": 119,
      "context": "uses collapsedFrameTop helper for the fallback frame-top calculation"
    },
    {
      "function": "commitPhase3HoldStore",
      "file": "src/cli/terminal-compositor.commit-phase3-hold.ts",
      "line": 139,
      "context": "uses collapsedFrameTop helper for the hold-path fallback"
    },
    {
      "function": "handleVerticalNav",
      "file": "src/cli/input/input-dispatch.ts",
      "line": 518,
      "context": "calls inputBlockMetrics to determine whether ↑/↓ should move within draft rows"
    }
  ],
  "calls": [
    {
      "function": "buildVisualPositionMap",
      "module": "src/cli/input/echo.ts",
      "context": "maps grapheme indices to visual (row, col) positions for layout and cursor placement"
    },
    {
      "function": "visualCursorPos",
      "module": "src/cli/input/echo.ts",
      "context": "determines which row and column the cursor occupies in the multi-row block"
    },
    {
      "function": "visualRowCount",
      "module": "src/cli/input/echo.ts",
      "context": "tells callers how many rows the current buffer requires"
    },
    {
      "function": "displayWidth",
      "module": "src/cli/display.ts",
      "context": "measures column width of styled strings for row-splitting"
    },
    {
      "function": "palette",
      "module": "src/cli/palette.ts",
      "context": "applies dim styling to continuation rows"
    },
    {
      "function": "contentBand",
      "module": "src/cli/render/measure.ts",
      "context": "determines available column width for the input area"
    }
  ],
  "dependency_direction": "internal",
  "notes": "terminal-compositor.input-block.ts is consumed by render.ts, commit-geometry.ts, commit-phase3-hold.ts, and input-dispatch.ts. It is a hub within the compositor layer. It must be grafted before the click-to-position multi-row extension (GP-016 in #6064 spec) can land."
}
```
