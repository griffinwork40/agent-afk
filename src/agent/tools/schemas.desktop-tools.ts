/**
 * Tool schemas for desktop computer-use built-ins — Tranche 3M.
 *
 * Tranche 1 shipped `desktop_screenshot`. Tranche 3M adds 7 input tools:
 * `desktop_mouse_move`, `desktop_mouse_click`, `desktop_mouse_drag`,
 * `desktop_scroll`, `desktop_key`, `desktop_type`, `desktop_cursor_position`.
 *
 * Invariant: the `category: 'desktop'` field is stripped before the API
 * boundary by `toWireToolDef` in `providers/anthropic-direct/types.ts`,
 * the same treatment as `category: 'browser'`.
 *
 * History: extracted into its own file to satisfy the 350-code-line ratchet
 * on `schemas.ts`. Imported and re-exported from `schemas.ts` so callers
 * import from the primary module.
 *
 * @module agent/tools/schemas.desktop-tools
 */

import type { AnthropicToolDef } from './types.js';

export const desktopScreenshotTool: AnthropicToolDef = {
  name: 'desktop_screenshot',
  category: 'desktop',
  concurrencySafe: true,
  description:
    'Capture a PNG screenshot of the host desktop and return it as a viewable ' +
    'image attached to the tool result. ' +
    'The text portion of the result is `{ path, bytes, width, height, scaleFactor, ' +
    'displayIndex, logicalWidth, logicalHeight }` as JSON; the same PNG is also ' +
    'written as a sidecar under ' +
    '`~/.afk/state/witness/<sessionId>/desktop/screenshots/` and referenced from ' +
    'the witness trace event. ' +
    'An optional `display` index (0-based) selects a specific monitor; defaults ' +
    'to display 0. An optional `region` captures a sub-rectangle of the display ' +
    'in logical pixels at the display\'s native scale. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` to be set by the operator. ' +
    'macOS: the responsible process must hold Screen Recording permission ' +
    '(System Settings → Privacy & Security → Screen Recording). ' +
    'Windows (UNVERIFIED — Step 0W pending): requires a native interactive ' +
    'terminal session; WSL2 is not supported. ' +
    'Linux: not supported in v1.',
  input_schema: {
    type: 'object',
    properties: {
      display: {
        type: 'number',
        description:
          'Zero-based display index to capture. 0 is the primary display. ' +
          'Defaults to 0 when omitted.',
      },
      region: {
        type: 'object',
        description:
          'Optional capture region in logical pixels at scale 1. When omitted, ' +
          'the full display is captured. The result reports the actual pixel ' +
          'dimensions and scale factor so coordinate mapping is unambiguous.',
        properties: {
          x: { type: 'number', description: 'Left edge in logical pixels.' },
          y: { type: 'number', description: 'Top edge in logical pixels.' },
          width: { type: 'number', description: 'Width in logical pixels.' },
          height: { type: 'number', description: 'Height in logical pixels.' },
        },
        required: ['x', 'y', 'width', 'height'],
      },
    },
    required: [],
  },
};

export const desktopMouseMoveTool: AnthropicToolDef = {
  name: 'desktop_mouse_move',
  category: 'desktop',
  concurrencySafe: false,
  riskClass: 'caution',
  description:
    'Move the mouse cursor to an absolute position on the host desktop. ' +
    'Coordinates are in logical pixels relative to the top-left of the specified ' +
    'display. Returns `{ x, y, display }` as JSON. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` and macOS Accessibility permission.',
  input_schema: {
    type: 'object',
    properties: {
      x: { type: 'number', description: 'X coordinate in logical pixels (non-negative integer).' },
      y: { type: 'number', description: 'Y coordinate in logical pixels (non-negative integer).' },
      display: { type: 'number', description: 'Zero-based display index. Defaults to 0.' },
    },
    required: ['x', 'y'],
  },
};

export const desktopMouseClickTool: AnthropicToolDef = {
  name: 'desktop_mouse_click',
  category: 'desktop',
  concurrencySafe: false,
  riskClass: 'caution',
  description:
    'Click a mouse button at an absolute position on the host desktop. ' +
    'Moves the cursor then fires the click. Returns `{ x, y, display, button, clickCount }` as JSON. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` and macOS Accessibility permission.',
  input_schema: {
    type: 'object',
    properties: {
      x: { type: 'number', description: 'X coordinate in logical pixels.' },
      y: { type: 'number', description: 'Y coordinate in logical pixels.' },
      display: { type: 'number', description: 'Zero-based display index. Defaults to 0.' },
      button: {
        type: 'string',
        enum: ['left', 'right', 'middle'],
        description: 'Mouse button to click. Defaults to "left".',
      },
      clickCount: {
        type: 'number',
        description: 'Number of clicks: 1 (single), 2 (double), or 3 (triple). Defaults to 1.',
      },
    },
    required: ['x', 'y'],
  },
};

export const desktopMouseDragTool: AnthropicToolDef = {
  name: 'desktop_mouse_drag',
  category: 'desktop',
  concurrencySafe: false,
  riskClass: 'caution',
  description:
    'Drag the mouse from one absolute position to another on the host desktop. ' +
    'Returns `{ startX, startY, endX, endY, display, durationMs }` as JSON. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` and macOS Accessibility permission.',
  input_schema: {
    type: 'object',
    properties: {
      startX: { type: 'number', description: 'Start X coordinate in logical pixels.' },
      startY: { type: 'number', description: 'Start Y coordinate in logical pixels.' },
      endX: { type: 'number', description: 'End X coordinate in logical pixels.' },
      endY: { type: 'number', description: 'End Y coordinate in logical pixels.' },
      display: { type: 'number', description: 'Zero-based display index. Defaults to 0.' },
      durationMs: { type: 'number', description: 'Drag duration in milliseconds (1–5000). Defaults to 300.' },
    },
    required: ['startX', 'startY', 'endX', 'endY'],
  },
};

export const desktopScrollTool: AnthropicToolDef = {
  name: 'desktop_scroll',
  category: 'desktop',
  concurrencySafe: false,
  riskClass: 'caution',
  description:
    'Scroll at an absolute position on the host desktop. ' +
    'Positive `deltaY` scrolls down; negative scrolls up. ' +
    'Returns `{ x, y, display, deltaX, deltaY }` as JSON. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` and macOS Accessibility permission.',
  input_schema: {
    type: 'object',
    properties: {
      x: { type: 'number', description: 'X coordinate to scroll at in logical pixels.' },
      y: { type: 'number', description: 'Y coordinate to scroll at in logical pixels.' },
      display: { type: 'number', description: 'Zero-based display index. Defaults to 0.' },
      deltaX: { type: 'number', description: 'Horizontal scroll amount (ticks). Defaults to 0.' },
      deltaY: { type: 'number', description: 'Vertical scroll amount (ticks, positive = down). Defaults to 3 when both deltas are omitted, otherwise 0.' },
    },
    required: ['x', 'y'],
  },
};

export const desktopKeyTool: AnthropicToolDef = {
  name: 'desktop_key',
  category: 'desktop',
  concurrencySafe: false,
  riskClass: 'caution',
  description:
    'Send a key combination to the host desktop using CGEvent. ' +
    'Key names follow macOS conventions: "cmd+c", "ctrl+shift+t", "Return", ' +
    '"Escape", "space", "F1"–"F12", "Up", "Down", "Left", "Right". ' +
    'Returns `{ keys }` as JSON. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` and macOS Accessibility permission.',
  input_schema: {
    type: 'object',
    properties: {
      keys: {
        type: 'string',
        description: 'Key combo string, e.g. "cmd+c", "ctrl+shift+t", "Return". Max 200 chars.',
      },
    },
    required: ['keys'],
  },
};

export const desktopTypeTool: AnthropicToolDef = {
  name: 'desktop_type',
  category: 'desktop',
  concurrencySafe: false,
  riskClass: 'caution',
  description:
    'Type a string of text into the focused application using keyboard events. ' +
    'Returns `{ charCount }` as JSON. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` and macOS Accessibility permission.',
  input_schema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'Text to type. Max 10,000 characters.',
      },
    },
    required: ['text'],
  },
};

export const desktopCursorPositionTool: AnthropicToolDef = {
  name: 'desktop_cursor_position',
  category: 'desktop',
  concurrencySafe: true,
  riskClass: 'safe',
  description:
    'Query the current mouse cursor position on the host desktop. ' +
    'Returns `{ x, y, display }` as JSON where x/y are logical pixel coordinates ' +
    'and display is the zero-based index of the display containing the cursor. ' +
    'Requires `AFK_DESKTOP_ENABLED=1` and macOS Accessibility permission.',
  input_schema: {
    type: 'object',
    properties: {},
    required: [],
  },
};

/**
 * The seven Tranche 3M input primitives, in advertised order. Consumed by
 * `ALL_TOOL_SCHEMAS` (closed-world classification and docs coverage).
 */
export const desktopInputToolSchemas: readonly AnthropicToolDef[] = [
  desktopMouseMoveTool,
  desktopMouseClickTool,
  desktopMouseDragTool,
  desktopScrollTool,
  desktopKeyTool,
  desktopTypeTool,
  desktopCursorPositionTool,
];
