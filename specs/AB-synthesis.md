# A/B Synthesis — click-to-position (#6064) & multiline-input (#6065)

---

## Feature 1: Click-to-Position (#6064)

### A/B Delta Table

| Dimension | AFK-native | Goibniu |
|---|---|---|
| **New files/modules** | `src/cli/input/mouse.ts` (1 module) | `src/cli/input/mouse.ts` + `src/cli/terminal-compositor.mouse.ts` (2 modules; pure leaf + host-bound adapter) |
| **Mouse toggle location** | `terminal-compositor.lifecycle.mode.ts` beside bracketed-paste | Same — `lifecycle.mode.ts`; exposed as `enableMouseReporting` / `disableMouseReporting` free functions |
| **Decode mechanism** | `stdin.prependListener('data')` raw-byte interceptor strips SGR bytes before readline sees them | Keypress-layer `MouseAssembler` state machine fed from `dispatchKey`; readline splits SGR into per-byte keypresses (empirically verified), so a `data` interceptor cannot filter them without coupling to readline internals |
| **Key design insight** | Node 24 splits `\x1b[<0;10;5M` into 8 keypresses — decode must precede readline. Solution: `installMouseDecoder` intercepts stdin data and re-emits filtered chunks | Same finding; different solution: since `prependListener` only *observes* (CPR precedent shows it still needs a keypress-level guard), a pure `feedMouseKeypress` assembler at dispatch time is safer and has zero Node-internal coupling |
| **Default on vs off** | **On** (`AFK_MOUSE=0` opt-out) — Shift-drag preserves native selection | **Off** (`AFK_MOUSE_CLICK=1` opt-in) — mode 1000 silently kills wheel scrollback, AFK's only history mechanism; auditability is a first-class root motivation |
| **Graft count** | 7 (GP-001–GP-007) | 13 (GP-001–GP-013) — includes `env.display.ts` registration, class-field initializers, `MouseReportingSwitch` idempotent object |
| **Property test / invariant coverage** | 3 unit criteria; 1 integration test; no named invariants | 8 fast-check invariants (BC-INV-001–008): buffer immutability, boundary safety, render round-trip, monotonicity, no-leaked-bytes, pass-through, mode-pairing, off-means-inert |
| **Known gaps / self-reported risks** | Multi-row click mapping depends on #6065; score 0.90 | Same gap + ES-001 (fragmented ESC on slow SSH); dropdown-row click out of scope; `fast-check` not yet installed; score 0.92 |

### Best-of-Both Recommendation

Carry forward Goibniu's **two-module split** (`mouse.ts` pure leaf + `terminal-compositor.mouse.ts` host adapter): it enforces the free-functions-on-host pattern and keeps the pure functions testable without a compositor double. Use Goibniu's **`MouseAssembler` / `feedMouseKeypress`** approach — the empirical proof that `prependListener` cannot remove bytes from readline's chunk makes the AFK-native stdin interceptor unsafe without coupling to Node internals. Adopt Goibniu's **opt-in default** (`AFK_MOUSE_CLICK=1`) and its `env.display.ts` registration (GP-013): the scrollback/auditability argument is the stronger root motivation, and the env-registry pattern is already the codebase standard. Keep Goibniu's **`MouseReportingSwitch`** (`createMouseReportingSwitch`) with its `process.once('exit')` safety net and idempotent enable/disable — the AFK-native spec has no equivalent. Carry forward Goibniu's **8 fast-check invariants**, especially BC-INV-003 (render round-trip) and BC-INV-007 (mode-pairing across arm/suspend/resume/disarm). Discard the AFK-native raw-stdin interceptor (`installMouseDecoder`) entirely.

### Merged Design Verdict

> The merged spec adopts Goibniu's `MouseAssembler` keypress-layer decoder, two-module architecture, `MouseReportingSwitch`, opt-in default (`AFK_MOUSE_CLICK=1`), and 8-invariant fast-check suite; and the mode-toggle placement beside bracketed-paste in `lifecycle.mode.ts` from both (they agree).

---

## Feature 2: Multiline Input (#6065)

### A/B Delta Table

| Dimension | AFK-native | Goibniu |
|---|---|---|
| **New files/modules** | No new file; `layoutInputRows` added inline to `terminal-compositor.render.ts` | New standalone module `src/cli/terminal-compositor.input-block.ts` (pure: `layoutInputBlock`, `maxInputRowsFor`, `collapsedFrameTop`, `inputBlockMetrics`, `hitTestInputBlock`) |
| **Key design insight** | Pre-wrap into explicit frame lines; reuse `buildVisualPositionMap` / `visualCursorPos` from `echo.ts`; commit-geometry.ts needs no changes | Agrees on wrap semantics; **additionally** finds two commit fallbacks (`commit-geometry.ts:119`, `commit-phase3-hold.ts:139`) that hard-code a 1-row frame — these break with N-row input and require a `collapsedFrameTop` helper + `lastInputRows` host field |
| **Row cap formula** | `min(8, floor((rows-1-extraRows)/2))` — half the viewport | `clamp(floor((rows-1-extraRows)/3), 1, 8)` — one-third, leaving ≥⅔ for agent output |
| **`computeViewportLayout` change** | `inputRows` parameter added (GP-001–GP-002) | Same parameter, same graft anchor |
| **Commit-geometry fix** | Declares "no change to commit-geometry.ts needed" | Contradicts this: adds `collapsedFrameTop(rows, extraRows, inputRows)` helper grafted into both `commit-geometry.ts:119` and `commit-phase3-hold.ts:139`; `lastInputRows` written by `repaint` |
| **Click integration hook** | Not addressed (deferred to click spec) | Explicit `hitTestInputBlock` export + TM-006 wires it into `terminal-compositor.mouse.ts` after click-to-position TM-005 lands |
| **Graft count** | 4 (GP-001–GP-004) | 16 (GP-001–GP-016); commit fallbacks, `lastInputRows` field, nav dispatch, click bridge |
| **Property test / invariant coverage** | 4 unit criteria; no property tests | 7 fast-check invariants (BC-INV-001–007): width, height, caret visible, lossless-when-fits, nav/render agreement, single-row regression lock, commit-lands-once; golden snapshot pre-graft |
| **Known gaps / self-reported risks** | Reader fallback already multiline (low severity); score 0.85 | G-1 hidden-row indicator deferred; picker-frame `lastInputRows` stale (low); score 0.88 |

### Best-of-Both Recommendation

Carry forward Goibniu's **new pure module** `terminal-compositor.input-block.ts` over the AFK-native approach of extending `render.ts` directly: isolating `layoutInputBlock`, `collapsedFrameTop`, `inputBlockMetrics`, and `hitTestInputBlock` into a pure file makes each testable without a compositor and explicitly models the dependency direction. Goibniu's **`collapsedFrameTop` fix** is non-negotiable — the AFK-native spec's "no change to commit-geometry" claim is factually wrong given the two hard-coded fallback sites at `commit-geometry.ts:119` and `commit-phase3-hold.ts:139`; without this, a 3-row draft causes `committedBandBottomRow` to land inside the input block. Use Goibniu's **row cap formula** (`÷3`, max 8) over AFK-native (`÷2`): leaving two-thirds of the viewport for agent output is the correct trade-off for a streaming assistant UI. Carry Goibniu's **golden snapshot** (TM-002) to lock BC-INV-006 before grafting. Discard AFK-native's in-place `render.ts` extension and its claim that commit geometry is unchanged.

### Merged Design Verdict

> The merged spec adopts Goibniu's standalone `terminal-compositor.input-block.ts` module, `collapsedFrameTop` commit-fallback fix, one-third row cap, golden-snapshot regression lock, and `hitTestInputBlock` click bridge; and the `buildVisualPositionMap`-based wrap semantics and `computeViewportLayout inputRows` parameter from both (they agree).

---

## Implementation Order

Both features have a hard dependency:

```
#6065 multiline-input  →  #6064 click-to-position (multi-row click mapping)
```

Build multiline first. The click hit-test (`hitTestInputBlock`) cannot map a click into a multi-row buffer until `layoutInputBlock` exists.

---

*Synthesized from four Live Spec v0.2.0 documents. All graft anchors in the Goibniu specs were grep-verified against HEAD `a6169358f`.*
