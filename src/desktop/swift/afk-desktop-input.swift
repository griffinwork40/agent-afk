#!/usr/bin/env swift
// afk-desktop-input — macOS desktop input helper for Tranche 3M.
//
// Reads a JSON object from stdin, dispatches on `action`, posts CGEvents,
// and writes a single JSON result line to stdout (exit 0) or a JSON error
// to stderr (exit 1).
//
// Actions: mouse_move, mouse_click, mouse_drag, scroll, key, type, cursor_position
//
// All coordinate actions accept a `display` index (0-based). Coordinates are
// display POINTS relative to that display's top-left corner — the same space
// as desktop_screenshot's logicalWidth/logicalHeight. On a 2x Retina display a
// 1728x1117-point screen is addressed as x in [0, 1727], y in [0, 1116]; no
// scale factor is ever applied to input coordinates.
//
// Compile: swiftc -O -o afk-desktop-input afk-desktop-input.swift
// Runtime requirement: macOS 10.13+, Accessibility permission granted.

import Foundation
import CoreGraphics
import ApplicationServices

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

func fail(_ code: String, _ message: String) -> Never {
    let obj: [String: String] = ["error": code, "message": message]
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let str = String(data: data, encoding: .utf8) {
        fputs(str + "\n", stderr)
    }
    exit(1)
}

func succeed(_ obj: [String: Any]) -> Never {
    var full = obj
    full["ok"] = true
    if let data = try? JSONSerialization.data(withJSONObject: full),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    }
    exit(0)
}

// ---------------------------------------------------------------------------
// Drag safety — never leave the mouse button physically held
// ---------------------------------------------------------------------------

/// Upper bound on a drag's duration. Mirrors MAX_DRAG_DURATION_MS in
/// desktop-mouse-drag.ts and stays well under the Node-side 10s helper timeout.
let maxDragDurationMs = 5_000

/// Drag state shared with the termination handler. Guarded by `dragLock`
/// because the handler runs on a background dispatch queue while the main
/// thread is inside the drag loop.
let dragLock = NSLock()
var dragButtonHeld = false
var dragLastPoint = CGPoint.zero

func setDragState(held: Bool, at point: CGPoint) {
    dragLock.lock()
    dragButtonHeld = held
    dragLastPoint = point
    dragLock.unlock()
}

/// Post a left mouse-up at the last drag position if a drag is in progress.
func releaseHeldDragButton() {
    dragLock.lock()
    defer { dragLock.unlock() }
    guard dragButtonHeld else { return }
    if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp,
                        mouseCursorPosition: dragLastPoint, mouseButton: .left) {
        up.post(tap: .cghidEventTap)
    }
    dragButtonHeld = false
}

/// Keep dispatch signal sources alive for the process lifetime.
var terminationSources: [DispatchSourceSignal] = []

/// Contract: when Node kills the helper (timeout or AbortSignal → SIGTERM) or
/// the user interrupts it (SIGINT/SIGHUP) mid-drag, release the held button
/// before exiting. Signal sources run on a background queue so they fire
/// even while the main thread is blocked in usleep inside the drag loop.
func installTerminationHandlers() {
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
        source.setEventHandler {
            releaseHeldDragButton()
            exit(128 + sig)
        }
        source.resume()
        terminationSources.append(source)
    }
}

// ---------------------------------------------------------------------------
// Display resolution
// ---------------------------------------------------------------------------

struct DisplayInfo {
    let id: CGDirectDisplayID
    // Global display coordinates in POINTS. CGDisplayBounds and CGEvent mouse
    // locations share this space, so no pixel scale factor is involved.
    let bounds: CGRect
}

func getDisplays() -> [DisplayInfo] {
    var displayIDs = [CGDirectDisplayID](repeating: 0, count: 32)
    var count: UInt32 = 0
    CGGetActiveDisplayList(32, &displayIDs, &count)
    var result: [DisplayInfo] = []
    for i in 0..<Int(count) {
        let id = displayIDs[i]
        result.append(DisplayInfo(id: id, bounds: CGDisplayBounds(id)))
    }
    return result
}

/// Convert display-relative point (x, y) on display `displayIndex` to global
/// CGEvent coordinates (also points).
func toGlobalCoords(_ x: CGFloat, _ y: CGFloat, displayIndex: Int, displays: [DisplayInfo]) -> CGPoint {
    guard displayIndex >= 0 && displayIndex < displays.count else {
        fail("DISPLAY_NOT_FOUND", "Display index \(displayIndex) is out of range. This machine has \(displays.count) display(s).")
    }
    let disp = displays[displayIndex]
    // CGDisplayBounds is in global display coordinates, in points — the same
    // space CGEvent mouse locations use — so the display-relative point is
    // offset by the display origin with no scale multiply.
    let pt = CGPoint(x: disp.bounds.origin.x + x, y: disp.bounds.origin.y + y)
    // Reject points that fall outside the selected display (e.g. x:2000 on a
    // 1920-wide display 0) so an overshoot never lands on a neighbouring
    // display. Checked in the same global point space the event is posted in.
    guard x >= 0 && y >= 0 && disp.bounds.contains(pt) else {
        fail("INPUT_FAILED", "Point (\(x), \(y)) is outside display \(displayIndex).")
    }
    return pt
}

/// Check whether CGEvent posting works (Accessibility permission).
func checkAccessibility() {
    // Create a test event and try to post it; if the process lacks Accessibility
    // permission the post silently fails, so we check via AXIsProcessTrusted.
    let trusted = AXIsProcessTrustedWithOptions(nil)
    if !trusted {
        fail("ACCESSIBILITY_DENIED",
             "Accessibility permission is required for input tools. " +
             "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
    }
}

// ---------------------------------------------------------------------------
// CGKeyCode table
// ---------------------------------------------------------------------------

let keyCodeTable: [String: CGKeyCode] = [
    // Modifiers (handled separately but kept for completeness)
    "shift": 0x38, "rightshift": 0x3C,
    "ctrl": 0x3B, "control": 0x3B, "rightctrl": 0x3E, "rightcontrol": 0x3E,
    "alt": 0x3A, "option": 0x3A, "rightalt": 0x3D, "rightoption": 0x3D,
    "cmd": 0x37, "command": 0x37, "super": 0x37, "rightcmd": 0x36,
    "fn": 0x3F,
    // Navigation
    "return": 0x24, "enter": 0x24,
    "escape": 0x35, "esc": 0x35,
    "tab": 0x30,
    "space": 0x31,
    "delete": 0x33, "backspace": 0x33,
    "forwarddelete": 0x75,
    "home": 0x73,
    "end": 0x77,
    "pageup": 0x74,
    "pagedown": 0x79,
    "left": 0x7B, "arrowleft": 0x7B,
    "right": 0x7C, "arrowright": 0x7C,
    "down": 0x7D, "arrowdown": 0x7D,
    "up": 0x7E, "arrowup": 0x7E,
    // Function keys
    "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76,
    "f5": 0x60, "f6": 0x61, "f7": 0x62, "f8": 0x64,
    "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
    "f13": 0x69, "f14": 0x6B, "f15": 0x71, "f16": 0x6A,
    "f17": 0x40, "f18": 0x4F, "f19": 0x50, "f20": 0x5A,
    // Printable ASCII (lowercase — input is lowercased before lookup)
    "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04,
    "g": 0x05, "z": 0x06, "x": 0x07, "c": 0x08, "v": 0x09,
    "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F,
    "y": 0x10, "t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14,
    "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18, "9": 0x19,
    "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D, "]": 0x1E,
    "o": 0x1F, "u": 0x20, "[": 0x21, "i": 0x22, "p": 0x23,
    "l": 0x25, "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29,
    "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E,
    ".": 0x2F, "`": 0x32,
]

let modifierKeys: Set<String> = [
    "shift", "rightshift", "ctrl", "control", "rightctrl", "rightcontrol",
    "alt", "option", "rightalt", "rightoption", "cmd", "command", "super", "rightcmd", "fn"
]

func resolveKeyCode(_ token: String) -> CGKeyCode {
    let lower = token.lowercased()
    guard let code = keyCodeTable[lower] else {
        fail("INPUT_FAILED", "Unknown key token: \"\(token)\". " +
             "Supported: modifier keys (cmd, ctrl, alt, shift), F1-F20, " +
             "navigation keys (Return, Escape, Tab, Space, Delete, arrows, Home, End, PageUp, PageDown), " +
             "and printable ASCII characters.")
    }
    return code
}

func modifierFlagForToken(_ token: String) -> CGEventFlags {
    switch token.lowercased() {
    case "shift", "rightshift": return .maskShift
    case "ctrl", "control", "rightctrl", "rightcontrol": return .maskControl
    case "alt", "option", "rightalt", "rightoption": return .maskAlternate
    case "cmd", "command", "super", "rightcmd": return .maskCommand
    case "fn": return .maskSecondaryFn
    default: return []
    }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

func doMouseMove(params: [String: Any]) {
    checkAccessibility()
    let displays = getDisplays()
    guard let x = params["x"] as? Double, let y = params["y"] as? Double else {
        fail("INPUT_FAILED", "mouse_move requires numeric x and y.")
    }
    let displayIndex = params["display"] as? Int ?? 0
    let pt = toGlobalCoords(CGFloat(x), CGFloat(y), displayIndex: displayIndex, displays: displays)

    guard let event = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                              mouseCursorPosition: pt, mouseButton: .left) else {
        fail("ACCESSIBILITY_DENIED",
             "Accessibility permission is required for input tools. " +
             "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
    }
    event.post(tap: .cghidEventTap)
    succeed(["x": x, "y": y, "display": displayIndex])
}

func doMouseClick(params: [String: Any]) {
    checkAccessibility()
    let displays = getDisplays()
    guard let x = params["x"] as? Double, let y = params["y"] as? Double else {
        fail("INPUT_FAILED", "mouse_click requires numeric x and y.")
    }
    let displayIndex = params["display"] as? Int ?? 0
    let buttonStr = params["button"] as? String ?? "left"
    let clickCount = params["clickCount"] as? Int ?? 1
    let pt = toGlobalCoords(CGFloat(x), CGFloat(y), displayIndex: displayIndex, displays: displays)

    let (downType, upType, cgButton): (CGEventType, CGEventType, CGMouseButton)
    switch buttonStr {
    case "right":
        (downType, upType, cgButton) = (.rightMouseDown, .rightMouseUp, .right)
    case "middle":
        (downType, upType, cgButton) = (.otherMouseDown, .otherMouseUp, .center)
    default:
        (downType, upType, cgButton) = (.leftMouseDown, .leftMouseUp, .left)
    }

    // Each down/up pair carries its own click state (1, 2, 3...) so a
    // double-click is recognised as [1, 2], not [2, 2].
    for clickState in 1...max(clickCount, 1) {
        guard let down = CGEvent(mouseEventSource: nil, mouseType: downType,
                                 mouseCursorPosition: pt, mouseButton: cgButton),
              let up = CGEvent(mouseEventSource: nil, mouseType: upType,
                               mouseCursorPosition: pt, mouseButton: cgButton) else {
            fail("ACCESSIBILITY_DENIED",
                 "Accessibility permission is required for input tools. " +
                 "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
        }
        down.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
        up.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
    }
    succeed(["x": x, "y": y, "display": displayIndex, "button": buttonStr, "clickCount": clickCount])
}

func doMouseDrag(params: [String: Any]) {
    checkAccessibility()
    let displays = getDisplays()
    guard let sx = params["startX"] as? Double, let sy = params["startY"] as? Double,
          let ex = params["endX"] as? Double, let ey = params["endY"] as? Double else {
        fail("INPUT_FAILED", "mouse_drag requires numeric startX, startY, endX, endY.")
    }
    let displayIndex = params["display"] as? Int ?? 0
    let durationMs = min(max(params["durationMs"] as? Int ?? 300, 1), maxDragDurationMs)

    let startPt = toGlobalCoords(CGFloat(sx), CGFloat(sy), displayIndex: displayIndex, displays: displays)
    let endPt = toGlobalCoords(CGFloat(ex), CGFloat(ey), displayIndex: displayIndex, displays: displays)

    // Press mouse button at start.
    guard let mouseDown = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                                  mouseCursorPosition: startPt, mouseButton: .left) else {
        fail("ACCESSIBILITY_DENIED",
             "Accessibility permission is required for input tools. " +
             "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
    }
    setDragState(held: true, at: startPt)
    mouseDown.post(tap: .cghidEventTap)

    // Interpolate at least 5 intermediate moves.
    let numPoints = max(5, durationMs / 20)
    let intervalUs = UInt32(max(10_000, durationMs * 1000 / numPoints))
    for i in 1...numPoints {
        let t = CGFloat(i) / CGFloat(numPoints)
        let ix = startPt.x + (endPt.x - startPt.x) * t
        let iy = startPt.y + (endPt.y - startPt.y) * t
        let pt = CGPoint(x: ix, y: iy)
        if let moveEvent = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged,
                                   mouseCursorPosition: pt, mouseButton: .left) {
            moveEvent.post(tap: .cghidEventTap)
        }
        setDragState(held: true, at: pt)
        usleep(intervalUs)
    }

    // Release at end.
    setDragState(held: true, at: endPt)
    guard let mouseUp = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp,
                                mouseCursorPosition: endPt, mouseButton: .left) else {
        releaseHeldDragButton()
        fail("ACCESSIBILITY_DENIED",
             "Accessibility permission is required for input tools. " +
             "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
    }
    mouseUp.post(tap: .cghidEventTap)
    setDragState(held: false, at: endPt)
    // Report the actual elapsed duration, which is floored to numPoints * intervalUs
    // (minimum ~50 ms for 5 steps × 10 ms), not the raw requested durationMs.
    let actualDurationMs = Int(numPoints) * Int(intervalUs) / 1000
    succeed(["startX": sx, "startY": sy, "endX": ex, "endY": ey,
             "display": displayIndex, "durationMs": actualDurationMs])
}

func doScroll(params: [String: Any]) {
    checkAccessibility()
    let displays = getDisplays()
    guard let x = params["x"] as? Double, let y = params["y"] as? Double else {
        fail("INPUT_FAILED", "scroll requires numeric x and y.")
    }
    let displayIndex = params["display"] as? Int ?? 0
    let deltaX = params["deltaX"] as? Int ?? 0
    // Default vertical scroll only when neither delta is supplied.
    let deltaY = params["deltaY"] as? Int ?? (params["deltaX"] == nil ? 3 : 0)
    let pt = toGlobalCoords(CGFloat(x), CGFloat(y), displayIndex: displayIndex, displays: displays)

    // Move cursor to scroll position first.
    if let moveEvent = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                               mouseCursorPosition: pt, mouseButton: .left) {
        moveEvent.post(tap: .cghidEventTap)
    }

    // CGEventCreateScrollWheelEvent: axis1 = vertical (positive = down on macOS natural scroll),
    // axis2 = horizontal (positive = right).
    guard let scrollEvent = CGEvent(scrollWheelEvent2Source: nil,
                                    units: .line,
                                    wheelCount: 2,
                                    wheel1: Int32(-deltaY),   // negate: CGEvent scroll up = negative
                                    wheel2: Int32(deltaX),
                                    wheel3: 0) else {
        fail("ACCESSIBILITY_DENIED",
             "Accessibility permission is required for input tools. " +
             "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
    }
    scrollEvent.location = pt
    scrollEvent.post(tap: .cghidEventTap)
    succeed(["x": x, "y": y, "display": displayIndex, "deltaX": deltaX, "deltaY": deltaY])
}

func doKey(params: [String: Any]) {
    checkAccessibility()
    guard let keys = params["keys"] as? String else {
        fail("INPUT_FAILED", "key requires a 'keys' string.")
    }

    // Split on '+', classify each token as modifier or key.
    let tokens = keys.split(separator: "+", omittingEmptySubsequences: true).map { String($0).trimmingCharacters(in: .whitespaces) }
    var flags: CGEventFlags = []
    var keyCodes: [CGKeyCode] = []

    for token in tokens {
        let lower = token.lowercased()
        if modifierKeys.contains(lower) {
            flags.insert(modifierFlagForToken(lower))
        } else {
            keyCodes.append(resolveKeyCode(token))
        }
    }

    if keyCodes.isEmpty {
        // Modifier-only chord (e.g. "shift") — press and release each modifier key.
        for token in tokens {
            let lower = token.lowercased()
            if let code = keyCodeTable[lower] {
                if let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
                   let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
                    down.flags = flags
                    down.post(tap: .cghidEventTap)
                    up.post(tap: .cghidEventTap)
                }
            }
        }
    } else {
        // Press all key codes with modifiers.
        for code in keyCodes {
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
                fail("ACCESSIBILITY_DENIED",
                     "Accessibility permission is required for input tools. " +
                     "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
            }
            down.flags = flags
            up.flags = flags
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }
    succeed(["keys": keys])
}

func doType(params: [String: Any]) {
    checkAccessibility()
    guard let text = params["text"] as? String else {
        fail("INPUT_FAILED", "type requires a 'text' string.")
    }

    var charCount = 0
    for scalar in text.unicodeScalars {
        // Use a virtual key 0 (the actual key doesn't matter — we set the unicode string).
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
            fail("ACCESSIBILITY_DENIED",
                 "Accessibility permission is required for input tools. " +
                 "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
        }
        // keyboardSetUnicodeString takes a UniChar (UTF-16) buffer. Encode the
        // full scalar via Swift's UTF-16 view so supplementary-plane code points
        // (U+10000+, e.g. emoji) become a surrogate pair instead of being truncated.
        var units = Array(String(scalar).utf16)
        down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        charCount += 1
    }
    succeed(["charCount": charCount])
}

func doCursorPosition() {
    // CGEvent.location is the cursor position in global display points; report
    // it relative to the containing display's origin, the space the tools accept.
    guard let event = CGEvent(source: nil) else {
        fail("ACCESSIBILITY_DENIED",
             "Accessibility permission is required for input tools. " +
             "Grant it in System Settings → Privacy & Security → Accessibility, then retry.")
    }
    let globalPt = event.location
    let displays = getDisplays()

    // Find which display contains the cursor.
    var foundDisplay = 0
    var localX: CGFloat = globalPt.x
    var localY: CGFloat = globalPt.y

    for (i, disp) in displays.enumerated() {
        if disp.bounds.contains(globalPt) {
            foundDisplay = i
            localX = globalPt.x - disp.bounds.origin.x
            localY = globalPt.y - disp.bounds.origin.y
            break
        }
    }

    succeed(["x": Double(localX), "y": Double(localY), "display": foundDisplay])
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

installTerminationHandlers()

let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let parsed = try? JSONSerialization.jsonObject(with: inputData) as? [String: Any],
      let action = parsed["action"] as? String else {
    fail("INPUT_FAILED", "Could not parse JSON input or missing 'action' field.")
}

switch action {
case "mouse_move":     doMouseMove(params: parsed)
case "mouse_click":    doMouseClick(params: parsed)
case "mouse_drag":     doMouseDrag(params: parsed)
case "scroll":         doScroll(params: parsed)
case "key":            doKey(params: parsed)
case "type":           doType(params: parsed)
case "cursor_position": doCursorPosition()
default:
    fail("INPUT_FAILED", "Unknown action: \"\(action)\". " +
         "Valid actions: mouse_move, mouse_click, mouse_drag, scroll, key, type, cursor_position.")
}
