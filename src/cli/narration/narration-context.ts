/**
 * Bounded evidence buffers, prompt construction, and reply validation for
 * the live narration line.
 *
 * Contract: evidence is bounded and normalized (whitespace collapsed, control
 * characters stripped) but NOT scrubbed for secrets. That matches the rest of
 * the project since the generic redactor was removed (#5172): the main model
 * calls already carry the raw transcript, and ghost text sends its context
 * the same way. Model replies are sanitized against control and bidi
 * characters because they are painted into the terminal and an OSC title.
 *
 * @module cli/narration/narration-context
 */

import { sanitizeLabel } from '../commands/interactive/tool-lane-format-sanitize.js';
import { stripGhostControlChars } from '../input/suggest-sanitize.js';

/** Max chars of the user's request carried into the prompt. */
export const NARRATE_USER_MAX = 200;
/** Tool calls retained for the prompt. */
export const NARRATE_TOOL_WINDOW = 4;
/** Max chars of one tool's JSON input. */
export const NARRATE_TOOL_INPUT_MAX = 80;
/** Max chars of a tool name. */
export const NARRATE_TOOL_NAME_MAX = 40;
/** Trailing assistant text retained for the prompt. */
export const NARRATE_ASSISTANT_TAIL = 240;
/** Max display length of an accepted narration line. */
export const NARRATE_LINE_MAX = 72;
/** Raw chars read from one unbounded source; bounds work on the stream hot path. */
const RAW_READ_FACTOR = 4;

export interface NarrationToolCall {
  id: string;
  name: string;
  /** Normalized, bounded JSON input. */
  input: string;
  isError: boolean;
}

/** Per-turn evidence the narrator accumulates from stream events. */
export interface NarrationEvidence {
  /** Normalized, bounded user request. */
  userText: string;
  tools: NarrationToolCall[];
  /** Raw assistant text, bounded to twice the prompt tail. */
  assistantTail: string;
}

/** Collapse whitespace and strip control characters. Never throws. */
export function normalizeNarrationText(text: string): string {
  return stripGhostControlChars(text.replace(/\s+/g, ' '));
}

/** Normalize the head of a possibly huge string and clip it to `max` chars. */
function headOf(raw: string, max: number): string {
  const text = normalizeNarrationText(raw.slice(0, max * RAW_READ_FACTOR)).trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function emptyEvidence(userText = ''): NarrationEvidence {
  return { userText: headOf(userText.trim(), NARRATE_USER_MAX), tools: [], assistantTail: '' };
}

/** Append assistant text, keeping only the bounded tail. */
export function appendAssistant(ev: NarrationEvidence, delta: string): void {
  ev.assistantTail = (ev.assistantTail + delta).slice(-NARRATE_ASSISTANT_TAIL * 2);
}

/** Record a tool call, keeping only the bounded window. */
export function pushTool(ev: NarrationEvidence, call: Omit<NarrationToolCall, 'isError'>): void {
  ev.tools.push({
    id: call.id,
    name: headOf(call.name, NARRATE_TOOL_NAME_MAX),
    input: headOf(call.input, NARRATE_TOOL_INPUT_MAX),
    isError: false,
  });
  if (ev.tools.length > NARRATE_TOOL_WINDOW) ev.tools.splice(0, ev.tools.length - NARRATE_TOOL_WINDOW);
}

/** Flag the matching tool call as errored. */
export function markToolResult(ev: NarrationEvidence, id: string, isError: boolean): void {
  const tool = ev.tools.find((t) => t.id === id);
  if (tool) tool.isError = isError;
}

export const NARRATE_SYSTEM_PROMPT = [
  'You narrate what a coding agent is doing right now, for a status line.',
  'Reply with ONE line of at most 60 characters.',
  'Start with a present participle (e.g. "Tracing why the retry layer double-counts usage").',
  'Describe only what the evidence shows. Never claim completion, success, or a fix.',
  'No quotes, no markdown, no trailing period.',
  'If the activity is unclear, reply NONE.',
].join('\n');

/** Build the user message for a narration request. */
export function buildNarrationUser(ev: NarrationEvidence): string {
  const lines: string[] = [];
  lines.push(`User request: ${ev.userText}`);
  if (ev.tools.length > 0) {
    lines.push('Recent tool calls (oldest first):');
    for (const t of ev.tools) {
      lines.push(`- ${t.name} ${t.input}${t.isError ? ' [error]' : ''}`);
    }
  }
  const tail = normalizeNarrationText(ev.assistantTail).slice(-NARRATE_ASSISTANT_TAIL).trim();
  if (tail.length > 0) lines.push(`Latest assistant text: ${tail}`);
  return lines.join('\n');
}

/**
 * Validate a model reply: first line only, sanitized, unquoted, no trailing
 * period, bounded. Returns undefined for empty, NONE, or multi-line junk.
 * This is the single chokepoint before the spinner, tab title, and presence
 * file, so the control-character sanitizing here covers all three sinks.
 */
export function validateNarration(raw: string): string | undefined {
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  let text = sanitizeLabel(stripGhostControlChars(firstLine.slice(0, 1_000)));
  text = text.replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, '').replace(/\.+$/, '').trim();
  if (text.length === 0) return undefined;
  if (/^none\b/i.test(text)) return undefined;
  if (text.length > NARRATE_LINE_MAX) text = `${text.slice(0, NARRATE_LINE_MAX - 1).trimEnd()}…`;
  return text;
}
