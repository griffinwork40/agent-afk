# click-to-position (#6064) — Live Spec v0.2.0
status: review · surface_type: tui · complexity: standard · operator_facing: true

## 1. behavioral_contract
```json
{"inputs":[{"name":"sequence","type":"string","constraints":"SGR mouse report ESC[<b;x;yM|m, x/y 1-based","source":"stdin data (terminal with ?1000h?1006h enabled)"}],
"outputs":[{"name":"input.cursor","type":"number","guarantees":"grapheme-boundary UTF-16 index in [0, buffer.length]"}],
"operations":[{"name":"parseSgrMouse","preconditions":["sequence matches /^\\x1b\\[<(\\d+);(\\d+);(\\d+)([Mm])$/"],"postconditions":["returns {button,col,row,release} with col,row 0-based"]},
{"name":"cursorIndexAtColumn","preconditions":["col >= 0"],"postconditions":["returns the index whose visual column (buildVisualPositionMap, last input row) is closest to col, leftmost wins ties","col <= prompt+margin width → 0; col beyond buffer end → buffer.length"]},
{"name":"handleMouseClick","preconditions":["button===0 (left) && !release","click row === input row (stdout.rows - 1 - extraRows, compositor) "],"postconditions":["st.input / self.input cursor updated via InputCore state","repaint issued","event consumed (never inserted as text)"]}],
"edge_cases":[{"scenario":"click outside input row","expected_behavior":"consumed, no-op"},{"scenario":"wheel/right/drag/release events","expected_behavior":"consumed, no-op"},{"scenario":"buffer horizontally scrolled with leading …","expected_behavior":"col mapped through the visible window offset (clipInputViewport scroll) — click on … lands at first visible grapheme"},{"scenario":"Node readline splits ESC[< into per-char keypresses (verified Node 24)","expected_behavior":"decoder intercepts raw stdin 'data' before readline; bytes stripped so no digits leak into buffer"}],
"error_states":[{"trigger":"malformed/fragmented SGR across chunks","behavior":"partial prefix buffered ≤50ms (LONE_ESC_TIMEOUT_MS) then flushed to readline unchanged","severity":"cosmetic"}],
"invariants":["mouse reporting enabled only while compositor armed and not suspended; always disabled in disarm()/suspendInput() before raw mode is restored","no mouse byte ever reaches InputCore.insert","AFK_MOUSE=0 disables the feature entirely (terminal native selection preserved)"]}
```
### signatures
- `export function parseSgrMouse(seq: string): SgrMouseEvent | null`
- `export function cursorIndexAtColumn(buffer: string, cursor: number, clickCol: number, leadCols: number, availableWidth: number): number`
- `export function installMouseDecoder(stdin: NodeJS.ReadStream, onMouse: (e: SgrMouseEvent) => void): () => void`
- `export const MOUSE_ENABLE = '\x1b[?1000h\x1b[?1006h'; export const MOUSE_DISABLE = '\x1b[?1000l\x1b[?1006l';`
- types: `interface SgrMouseEvent { readonly button: number; readonly col: number; readonly row: number; readonly release: boolean }`

## 2. constitution_refs
```json
[{"type":"architecture","ref":"src/cli/terminal-compositor.lifecycle.mode.ts","constraint":"every arm-side DEC mode enable has a matching disarm-side disable written BEFORE exitRawMode"},
{"type":"architecture","ref":"src/cli/input/reader.keypress.ts:13","constraint":"no closure over let bindings; state via ReaderState/host"},
{"type":"coding_standard","ref":"src/cli/terminal-compositor.input-dispatch.ts (grandfathered size ceiling, #1505)","constraint":"new handler goes in a sibling file, dispatcher gets one call"},
{"type":"compatibility","ref":"src/cli/input/emit-keypress.ts:5-47","constraint":"50ms escapeCodeTimeout reassembly window reused for fragmented SGR"}]
```

## 3. design_contract
```json
{"surfaces":[{"name":"input_line","type":"tui_screen","description":"click on any visible grapheme of the bottom-pinned input row moves caret there; caret repaints immediately"}],
"interaction_model":{"selection":"left-click only; Shift+drag still yields terminal-native selection (xterm/iTerm2/Kitty bypass reporting on Shift)","feedback":"caret jump, no notice row","keyboard_only":"unchanged — all keyboard bindings preserved"},
"accessibility":{"opt_out":"AFK_MOUSE=0"}}
```

## 4. user_stories
```json
[{"id":"US-001","role":"operator","action":"click inside my typed prompt","outcome":"caret lands where I clicked so I can fix a typo",
"narrative_arc":{"setup":"long prompt typed","rising_action":"spots typo mid-line","climax":"clicks the word","resolution":"edits in place, no arrow-key spam"},
"five_whys":[{"question":"Why click?","answer":"arrow-walking 80 chars is slow"},{"question":"Why slow matters?","answer":"breaks thought mid-prompt"},{"question":"Why does that matter?","answer":"prompt quality drops when editing is costly"},{"question":"Why?","answer":"operator abandons edits and sends sloppy prompts"},{"question":"Root?","answer":"the REPL must make editing as cheap as in any GUI field"}],
"root_motivation":"editing cost must be near zero","edge_cases_as_complications":[{"complication":"clicks scrollback","resolution":"no-op"}],"error_states_as_failure_endings":[{"failure":"terminal left in mouse mode after crash","ending":"disarm writes MOUSE_DISABLE; process-exit path mirrors bracketed-paste disable"}],"acceptance_criteria_refs":["BC-OP-001","BC-OP-002","BC-OP-003","BC-INV-001"]}]
```

## 5. task_map
```json
[{"id":"TM-001","title":"mouse decode module","order":1,"depends_on":[],"build_target_type":"standalone_module","build_phase":"test","target_files":["src/cli/input/mouse.ts","src/cli/input/mouse.test.ts"],
"acceptance_criteria":[{"criterion":"parseSgrMouse('\\x1b[<0;10;5M') → {button:0,col:9,row:4,release:false}; 'm' → release true; garbage → null","verification_method":"unit_test","behavioral_contract_ref":"BC-OP-001"},
{"criterion":"cursorIndexAtColumn maps ASCII, CJK (2-col) and emoji clicks to grapheme boundaries; col<lead → 0; col past end → length","verification_method":"unit_test","behavioral_contract_ref":"BC-OP-002"},
{"criterion":"installMouseDecoder strips SGR bytes from a PassThrough stdin so readline emits no keypress for them; non-mouse bytes pass through byte-identical; returned fn detaches","verification_method":"unit_test","behavioral_contract_ref":"BC-INV-002"}],"estimated_complexity":"standard"},
{"id":"TM-002","title":"wire into compositor arm/disarm/suspend + dispatch","order":2,"depends_on":["TM-001"],"build_target_type":"graft","build_phase":"graft","graft_points_ref":"GP-001..GP-005","target_files":["src/cli/terminal-compositor.lifecycle.mode.ts","src/cli/terminal-compositor.lifecycle.ts","src/cli/input/emit-keypress.ts"],
"acceptance_criteria":[{"criterion":"arm writes MOUSE_ENABLE unless AFK_MOUSE=0; disarm & suspendInput write MOUSE_DISABLE before raw-mode restore; resumeInput re-enables","verification_method":"unit_test","behavioral_contract_ref":"BC-INV-001"},
{"criterion":"left click on input row moves self.input.cursor and repaints; click on other rows is no-op","verification_method":"integration_test","behavioral_contract_ref":"BC-OP-003"}],"estimated_complexity":"standard"},
{"id":"TM-003","title":"idle reader parity (reader.keypress.ts)","order":3,"depends_on":["TM-001"],"build_target_type":"graft","build_phase":"graft","graft_points_ref":"GP-006","target_files":["src/cli/input/reader.keypress.ts"],
"acceptance_criteria":[{"criterion":"handleKeypress given key.name==='mouse' sets st.input cursor and repaints; never inserts","verification_method":"unit_test","behavioral_contract_ref":"BC-OP-003"}],"estimated_complexity":"trivial"}]
```

## 6. discovery_provenance
```json
{"method":"codebase_read","sessions":[{"session_id":"be52fa78 child","date":"2026-12-23","summary":"read reader.keypress.ts, emit-keypress.ts, reader.state.ts, types.ts, terminal-compositor.render.ts, lifecycle(.mode).ts, input-dispatch.ts, input-core.ts, echo.ts; issue #6064"}],
"research_notes":[{"topic":"readline decode of SGR","findings":"Node 24 emitKeypressEvents emits ESC[< as one keypress (name 'undefined', code '[<') then each digit/;/M as SEPARATE printable keypresses — verified with PassThrough harness","decision":"cannot decode in a keypress handler alone (digits would already be inserted); intercept at stdin 'data' with prependListener before readline and strip SGR bytes"},
{"topic":"issue text says arm/disarm live in reader.state.ts","findings":"reader.state.ts is a plain state bag; mode toggling lives in terminal-compositor.lifecycle.mode.ts (2004h/1011h) and input/raw-mode.ts","decision":"put MOUSE_ENABLE/DISABLE beside bracketed paste in lifecycle.mode.ts"},
{"topic":"which path is live","findings":"normal TTY REPL uses the persistent TerminalCompositor (input-surface.ts:546); reader.ts is fallback","decision":"compositor wiring is primary (TM-002); reader parity is TM-003"}],
"ideal_state":"click a character, caret is there","what_happens_when_scenarios":[{"scenario":"click today","current_behavior":"nothing (no reporting enabled)","desired_behavior":"caret moves"}]}
```

## 7. requirements_provenance
```json
{"decisions_made":[{"question":"mode 1000 vs 1002/1003","decision":"1000+1006 (press/release only, SGR coords)","rationale":"no motion spam; SGR supports >223 cols"},{"question":"default on?","decision":"on, AFK_MOUSE=0 opt-out","rationale":"Shift-drag keeps native selection on major terminals"},{"question":"decode location","decision":"stdin data pre-listener in emit-keypress.ts companion module mouse.ts","rationale":"readline splits SGR into printable chars"}],
"completeness_assessment":{"score":0.9,"gaps":[{"area":"multi-row input click mapping","severity":"low","note":"depends on #6065; until then input is one row"}],"checklist_results":{"operations_complete":true,"edge_cases_explored":true,"error_states_mapped":true,"empty_states_defined":true,"invariants_stated":true,"five_whys_traced":true,"signatures_defined":true,"module_boundary_complete":true,"graft_points_identified":true}}}
```

## 9. module_boundary
```json
{"module_name":"src/cli/input/mouse.ts","exports":[
{"name":"parseSgrMouse","signature":"export function parseSgrMouse(seq: string): SgrMouseEvent | null","returns":"0-based col/row or null"},
{"name":"cursorIndexAtColumn","signature":"export function cursorIndexAtColumn(buffer: string, cursor: number, clickCol: number, leadCols: number, availableWidth: number): number","returns":"grapheme-boundary index; uses buildVisualPositionMap(buffer, leadCols, Infinity-safe large cols) and the same left-scroll offset clipInputViewport applies (suffixDisplayWidth window when before+caret exceeds availableWidth)"},
{"name":"installMouseDecoder","signature":"export function installMouseDecoder(stdin: NodeJS.ReadStream, onMouse: (e: SgrMouseEvent) => void): () => void","returns":"detach fn; uses stdin.prependListener('data') and rewrites chunk via stdin.unshift-free filtering (emits filtered chunk through readline's decoder by calling original listeners only with non-mouse bytes)"},
{"name":"MOUSE_ENABLE","signature":"export const MOUSE_ENABLE = '\\x1b[?1000h\\x1b[?1006h'"},{"name":"MOUSE_DISABLE","signature":"export const MOUSE_DISABLE = '\\x1b[?1000l\\x1b[?1006l'"},
{"name":"isMouseEnabled","signature":"export function isMouseEnabled(env: NodeJS.ProcessEnv = process.env): boolean","returns":"env.AFK_MOUSE !== '0'"},
{"name":"handleMouseClick","signature":"export function handleMouseClick(self: Pick<KeyDispatchHost,'input'|'applyEdit'|'stdout'|'promptTextFn'>, e: SgrMouseEvent, inputRow: number): boolean"}],
"types_defined":[{"name":"SgrMouseEvent","kind":"interface (readonly)","fields":[{"name":"button","type":"number"},{"name":"col","type":"number"},{"name":"row","type":"number"},{"name":"release","type":"boolean"}]}],
"dependencies":["./echo.js buildVisualPositionMap","../display.js displayWidth, splitGraphemes","../input-core.js InputCore"],
"host_imports_required":["import { installMouseDecoder, MOUSE_ENABLE, MOUSE_DISABLE, isMouseEnabled, handleMouseClick } from './input/mouse.js';"]}
```

## 10. graft_points
```json
[{"id":"GP-001","host_file":"src/cli/terminal-compositor.lifecycle.mode.ts","location":"call_site","anchor_text":"    self.stdout.write('\\x1b[?2004h\\x1b[?1011h');","action":"replace","content":"    self.stdout.write('\\x1b[?2004h\\x1b[?1011h' + (isMouseEnabled() ? MOUSE_ENABLE : ''));","test_coverage_exists":true},
{"id":"GP-002","host_file":"src/cli/terminal-compositor.lifecycle.mode.ts","location":"call_site","anchor_text":"    self.stdout.write('\\x1b[?2004l\\x1b[?1011l');","action":"replace","content":"    self.stdout.write('\\x1b[?2004l\\x1b[?1011l' + MOUSE_DISABLE);","test_coverage_exists":true},
{"id":"GP-003","host_file":"src/cli/terminal-compositor.lifecycle.ts","location":"call_site","anchor_text":"  try { self.stdin.setRawMode(false); } catch { /* noop */ }","action":"add_before","content":"  try { self.stdout.write(MOUSE_DISABLE); } catch { /* noop */ }","description":"suspendInput: external readline must not receive mouse reports","test_coverage_exists":false},
{"id":"GP-004","host_file":"src/cli/terminal-compositor.lifecycle.ts","location":"call_site","anchor_text":"  try { self.stdin.setRawMode(true); } catch { /* noop */ }","action":"add_after","content":"  if (isMouseEnabled()) { try { self.stdout.write(MOUSE_ENABLE); } catch { /* noop */ } }","description":"resumeInput re-enable","test_coverage_exists":false},
{"id":"GP-005","host_file":"src/cli/terminal-compositor.lifecycle.ts","location":"call_site","anchor_text":"  self.stdin.on('keypress', self.handleKeypress);\n\n  // Invariant (arm ordering)","action":"replace","content":"  self.stdin.on('keypress', self.handleKeypress);\n  // detach stored on host; called in disarm() next to removeListener('keypress')\n  self.detachMouse = installMouseDecoder(self.stdin, (e) => {\n    if (self.armed && !self.suspended && self.inputMode !== 'picker') handleMouseClick(self, e, Math.max(1, (self.stdout.rows ?? 24) - 1 - (self.scrollRegion?.getExtraRows() ?? 0)) - 1);\n  });\n\n  // Invariant (arm ordering)","description":"arm: install decoder; disarm calls self.detachMouse?.() (add `detachMouse: (() => void) | null` to LifecycleHost/class, init null)","test_coverage_exists":false},
{"id":"GP-006","host_file":"src/cli/input/reader.keypress.ts","location":"call_site","anchor_text":"  if (isCprSequence(stdin, key?.sequence ?? '')) return;","action":"add_after","content":"\n  // Mouse (#6064): decoder in mouse.ts re-emits clicks as key.name==='mouse'.\n  if (key?.name === 'mouse') return;","description":"reader fallback: swallow mouse pseudo-keys (click positioning for reader is optional parity)","test_coverage_exists":true},
{"id":"GP-007","host_file":"src/cli/terminal-compositor.lifecycle.mode.ts","location":"imports","anchor_text":"import type { LifecycleHost } from './terminal-compositor.lifecycle.js';","action":"add_after","content":"import { MOUSE_ENABLE, MOUSE_DISABLE, isMouseEnabled } from './input/mouse.js';","test_coverage_exists":false}]
```

## 11. call_graph
```json
{"called_by":[{"function":"enableBracketedPasteAndScrollKey / disableBracketedPasteAndScrollKey","file":"src/cli/terminal-compositor.lifecycle.mode.ts","context":"DEC mode pairing"},{"function":"arm / suspendInput / resumeInput / disarm","file":"src/cli/terminal-compositor.lifecycle.ts","context":"decoder lifecycle"},{"function":"handleKeypress","file":"src/cli/input/reader.keypress.ts","context":"swallow"}],
"calls":[{"function":"buildVisualPositionMap","module":"src/cli/input/echo.ts"},{"function":"InputCore.seed/applyEdit","module":"src/cli/input-core.ts"},{"function":"suffixDisplayWidth/displayWidth","module":"src/cli/display.ts"},{"function":"contentBand","module":"src/cli/render/measure.ts","context":"leadCols = margin + prompt width"}],
"dependency_direction":"internal"}
```
