# multiline-input (#6065) — Live Spec v0.2.0
status: review · surface_type: tui · complexity: standard · operator_facing: true

## 1. behavioral_contract
```json
{"inputs":[{"name":"input","type":"InputCoreState"},{"name":"availableWidth","type":"number"},{"name":"maxInputRows","type":"number","constraints":"min(8, floor((rows-1-extraRows)/2)), >=1"}],
"outputs":[{"name":"inputRows","type":"string[]","guarantees":"each row displayWidth <= availableWidth; length in [1,maxInputRows]; caret row always included"}],
"operations":[{"name":"layoutInputRows","preconditions":["availableWidth>=1"],"postconditions":["buffer split on \\n and hard-wrapped at availableWidth using visualRowCount/visualCursorPos semantics (echo.ts) with promptVisibleLen as lead on row 0","when rows > maxInputRows, a window of maxInputRows containing the caret row is returned; first row prefixed … if rows hidden above","no row contains \\n"]}],
"edge_cases":[{"scenario":"buffer fits one row","expected_behavior":"byte-identical to current single-line output (clipInputViewport common path)"},{"scenario":"dropdown open","expected_behavior":"dropdown+hint stack above the full input block"},{"scenario":"window shorter than input","expected_behavior":"caret-following window, … marker"}],
"error_states":[{"trigger":"terminal < 4 rows","behavior":"maxInputRows=1 → legacy single-line clip","severity":"degraded"}],
"invariants":["input block is the LAST N entries of frameLines (DECSTBM bottom anchor preserved)","every input row fits width so CupFrameRenderer never hard-wraps (#2167) — frame.measure() lineCount == logical count","commit geometry reads lastMeasuredFrameTop which already includes input height; no new geometry field"]}
```
### signatures
- `export function layoutInputRows(self: RenderHost, availableWidth: number, maxRows: number): string[]` (render.ts)
- `renderInputLine(self): string` unchanged return type: returns rows joined with '\n'.
- `computeViewportLayout(chrome, dropdownLength, hasHintRow, rows, scrollRegion, bandReserveRows = 0, inputRows = 1)`

## 2. constitution_refs
```json
[{"type":"architecture","ref":"src/cli/terminal-compositor.frame.lines.ts:43-49","constraint":"input must be last in frameLines"},
{"type":"architecture","ref":"src/cli/terminal-compositor.render.ts:164-170","constraint":"no rendered line wider than columns"},
{"type":"architecture","ref":"src/cli/terminal-compositor.commit-geometry.ts:99-118","constraint":"prevTopRow from lastMeasuredFrameTop — frame height changes are already absorbed"}]
```

## 3. design_contract
```json
{"surfaces":[{"name":"input_block","type":"tui_screen","description":"prompt on row 0, continuation rows start at margin col (no prompt repeat), caret visible, grows upward pushing chrome up"}],"interaction_model":{"navigation":"↑/↓ move between visual rows via InputCore.moveUpLine/moveDownLine before history recall (parity with reader.keypress.nav.ts)"}}
```

## 4. user_stories
```json
[{"id":"US-001","role":"operator","action":"dictate/type a long prompt","outcome":"see the entire prompt while editing",
"five_whys":[{"question":"Why see it all?","answer":"front is hidden behind …"},{"question":"Why matters?","answer":"can't proofread before sending"},{"question":"Why?","answer":"dictation errors land at start"},{"question":"Why?","answer":"Ctrl+A/E workaround loses place"},{"question":"Root?","answer":"the prompt must be reviewable in place"}],
"root_motivation":"prompts must be reviewable before submit","acceptance_criteria_refs":["BC-OP-001","BC-INV-001","BC-INV-002"]}]
```

## 5. task_map
```json
[{"id":"TM-001","title":"layoutInputRows in render.ts","order":1,"depends_on":[],"build_target_type":"mixed","build_phase":"test","target_files":["src/cli/terminal-compositor.render.ts","src/cli/terminal-compositor.render.test.ts"],
"acceptance_criteria":[{"criterion":"short buffer output equals today's renderInputLine output","verification_method":"unit_test","behavioral_contract_ref":"BC-EDGE-001"},{"criterion":"200-char buffer at 80 cols → 3 rows, each <=80 display cols, row count == visualRowCount+1","verification_method":"unit_test","behavioral_contract_ref":"BC-OP-001"},{"criterion":"'a\\nb' renders 2 rows, no embedded newline per row","verification_method":"unit_test","behavioral_contract_ref":"BC-INV-002"},{"criterion":"caret row (visualCursorPos.row) always inside window","verification_method":"unit_test","behavioral_contract_ref":"BC-OP-001"}]},
{"id":"TM-002","title":"frame budget accounts for N input rows","order":2,"depends_on":["TM-001"],"build_target_type":"graft","build_phase":"graft","graft_points_ref":"GP-001..GP-003","target_files":["src/cli/terminal-compositor.frame.ts","src/cli/terminal-compositor.frame.layout.ts"],
"acceptance_criteria":[{"criterion":"overlay trimmed by inputRows-1 extra rows; frame never exceeds rows-1-extraRows","verification_method":"unit_test","behavioral_contract_ref":"BC-INV-001"},{"criterion":"commit after multi-row input lands once in scrollback (existing commit-geometry tests pass unchanged)","verification_method":"integration_test","behavioral_contract_ref":"BC-INV-003"}]},
{"id":"TM-003","title":"compositor ↑/↓ visual-row nav","order":3,"depends_on":["TM-001"],"build_target_type":"graft","build_phase":"graft","target_files":["src/cli/terminal-compositor.input-dispatch.ts"],"acceptance_criteria":[{"criterion":"↑ on row>0 with dropdown closed moves caret up a row instead of recalling history","verification_method":"unit_test","behavioral_contract_ref":"BC-OP-001"}]}]
```

## 6. discovery_provenance
```json
{"method":"codebase_read","research_notes":[{"topic":"why single-line","findings":"render.ts:164-170 contract: wrap breaks DECSTBM math because CupFrameRenderer hard-wraps and logical!=physical rows","decision":"pre-wrap ourselves into explicit frame lines so logical==physical"},{"topic":"commit geometry","findings":"snapshotCommitGeometry derives prevTopRow from lastMeasuredFrameTop set by frame.ts repaint via measure(); frame height already dynamic (dropdown)","decision":"no change to commit-geometry.ts needed — minimal scroll-region change is only computeViewportLayout fixedRows (+inputRows-1)"},{"topic":"reuse","findings":"echo.ts visualRowCount/visualCursorPos/buildVisualPositionMap already give identical wrap semantics to InputCore.moveUpLine","decision":"layoutInputRows uses buildVisualPositionMap to slice rows"}],"ideal_state":"full prompt visible, caret tracks across rows"}
```

## 7. requirements_provenance
```json
{"decisions_made":[{"question":"cap height?","decision":"min(8, half viewport)","rationale":"keep overlay visible during streaming"},{"question":"change commit-geometry?","decision":"no","rationale":"lastMeasuredFrameTop already reflects input height"}],"completeness_assessment":{"score":0.85,"gaps":[{"area":"reader.ts fallback","severity":"low","note":"already multiline via reader.repaint.ts:170-176"}]}}
```

## 9. module_boundary
```json
{"module_name":"src/cli/terminal-compositor.render.ts","exports":[{"name":"layoutInputRows","signature":"export function layoutInputRows(self: RenderHost, availableWidth: number, maxRows: number): string[]"},{"name":"renderInputLine","signature":"export function renderInputLine(self: RenderHost): string","returns":"rows.join('\\n')"}],"dependencies":["./input/echo.js buildVisualPositionMap, visualCursorPos, visualRowCount"]}
```

## 10. graft_points
```json
[{"id":"GP-001","host_file":"src/cli/terminal-compositor.frame.layout.ts","location":"call_site","anchor_text":"    + (hasHintRow ? 1 : 0) + 1; // +1 for the input line","action":"replace","content":"    + (hasHintRow ? 1 : 0) + Math.max(1, inputRows); // input block rows"},
{"id":"GP-002","host_file":"src/cli/terminal-compositor.frame.layout.ts","location":"type_annotation","anchor_text":"  bandReserveRows = 0,\n): ViewportLayout {","action":"replace","content":"  bandReserveRows = 0,\n  inputRows = 1,\n): ViewportLayout {"},
{"id":"GP-003","host_file":"src/cli/terminal-compositor.frame.ts","location":"call_site","anchor_text":"    contentHugBandReserve(self, self.stdout.rows ?? 24),\n  );\n  const frameLines = buildFrameLines(","action":"replace","content":"    contentHugBandReserve(self, self.stdout.rows ?? 24),\n    inputLine.split('\\n').length,\n  );\n  const frameLines = buildFrameLines("},
{"id":"GP-004","host_file":"src/cli/terminal-compositor.render.ts","location":"call_site","anchor_text":"  return margin + self.promptTextFn(self.input.buffer) + visibleLine;","action":"replace","content":"  const maxRows = Math.max(1, Math.min(8, Math.floor(((self.stdout.rows ?? 24) - 1) / 2)));\n  if (maxRows <= 1 || !(self.input.buffer.includes('\\n') || visibleLine !== before + caret + after + ghostSuffix + suffix)) {\n    return margin + self.promptTextFn(self.input.buffer) + visibleLine;\n  }\n  return layoutInputRows(self, availableWidth, maxRows).join('\\n');"}]
```

## 11. call_graph
```json
{"called_by":[{"function":"repaint","file":"src/cli/terminal-compositor.frame.ts","line":188,"context":"renderInputLine → multi-row string; split count fed to computeViewportLayout"}],"calls":[{"function":"buildVisualPositionMap","module":"src/cli/input/echo.ts"},{"function":"visualCursorPos","module":"src/cli/input/echo.ts"},{"function":"contentMargin","module":"src/cli/render/measure.ts"}],"dependency_direction":"internal","notes":"commit-geometry.ts unchanged: consumes lastMeasuredFrameTop which measure() computes from the taller frame."}
```
