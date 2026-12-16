/**
 * Bounded evidence buffers, prompt construction, egress redaction, and reply
 * validation for the live narration line.
 *
 * Contract: evidence is redacted BEFORE it is truncated to its prompt
 * window (see narration-redact.ts for why a cut-then-redact order leaks).
 * Raw input is first bounded to a scan window, redacted with cut-edge
 * handling, and only then clipped; every stored field is already redacted.
 *
 * @module cli/narration/narration-context
 */

import { sanitizeLabel } from '../commands/interactive/tool-lane-format-sanitize.js';
import { stripGhostControlChars } from '../input/suggest-sanitize.js';
import { headOf, redactNarrationText, redactWindow, tailOf, NARRATE_SCAN_MAX } from './narration-redact.js';

export { redactNarrationText } from './narration-redact.js';

/** Max chars of the user's request carried into the prompt. */
export const NARRATE_USER_MAX = 200;
/** Tool calls retained for the prompt. */
export const NARRATE_TOOL_WINDOW = 4;
/** Max chars of one tool's JSON input. */
export const NARRATE_TOOL_INPUT_MAX = 80;
/** Trailing assistant text retained for the prompt. */
export const NARRATE_ASSISTANT_TAIL = 240;
/** Max display length of an accepted narration line. */
export const NARRATE_LINE_MAX = 72;

export interface NarrationToolCall {
  id: string;
  name: string;
  /** Redacted, bounded JSON input. */
  input: string;
  isError: boolean;
}

/** Per-turn evidence the narrator accumulates from stream events. */
export interface NarrationEvidence {
  /** Redacted, bounded user request. */
  userText: string;
  tools: NarrationToolCall[];
  /** RAW assistant text, bounded to the scan window; redacted at build time. */
  assistantTail: string;
  /** Whether {@link assistantTail} has lost its head to the scan bound. */
  assistantCut: boolean;
}

/** Redact the head of an unbounded string within the scan window, then clip to `max`. */
function redactHead(raw: string, max: number): string {
  const cut = raw.length > NARRATE_SCAN_MAX;
  return headOf(redactWindow(cut ? raw.slice(0, NARRATE_SCAN_MAX) : raw, { tailCut: cut }), max);
}

export function emptyEvidence(userText = ''): NarrationEvidence {
  return { userText: redactHead(userText.trim(), NARRATE_USER_MAX), tools: [], assistantTail: '', assistantCut: false };
}

/** Append assistant text, keeping only the raw scan window (redacted at build time). */
export function appendAssistant(ev: NarrationEvidence, delta: string): void {
  const next = ev.assistantTail + delta;
  if (next.length > NARRATE_SCAN_MAX) {
    ev.assistantTail = next.slice(-NARRATE_SCAN_MAX);
    ev.assistantCut = true;
  } else {
    ev.assistantTail = next;
  }
}

/** Record a tool call: bound, redact, then clip, keeping only the bounded window. */
export function pushTool(ev: NarrationEvidence, call: Omit<NarrationToolCall, 'isError'>): void {
  ev.tools.push({
    id: call.id,
    name: headOf(redactNarrationText(call.name.slice(0, 200)), 80),
    input: redactHead(call.input, NARRATE_TOOL_INPUT_MAX * 4),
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

/** Build the redacted user message for a narration request. */
export function buildNarrationUser(ev: NarrationEvidence): string {
  const lines: string[] = [];
  lines.push(`User request: ${ev.userText}`);
  if (ev.tools.length > 0) {
    lines.push('Recent tool calls (oldest first):');
    for (const t of ev.tools) {
      lines.push(`- ${t.name} ${headOf(t.input, NARRATE_TOOL_INPUT_MAX)}${t.isError ? ' [error]' : ''}`);
    }
  }
  const redacted = redactWindow(ev.assistantTail, { headCut: ev.assistantCut });
  const tail = tailOf(redacted, NARRATE_ASSISTANT_TAIL).trim();
  if (tail.length > 0) lines.push(`Latest assistant text: ${tail}`);
  return lines.join('\n');
}

/**
 * Validate a model reply: first line only, redacted, sanitized, unquoted, no
 * trailing period, bounded. Returns undefined for empty, NONE, or multi-line
 * junk. This is the single chokepoint before the spinner, tab title, and
 * presence file, so the redaction here covers all three sinks.
 */
export function validateNarration(raw: string): string | undefined {
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  let text = sanitizeLabel(stripGhostControlChars(redactWindow(firstLine.slice(0, 1_000), { tailCut: firstLine.length > 1_000 })));
  text = text.replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, '').replace(/\.+$/, '').trim();
  if (text.length === 0) return undefined;
  if (/^none\b/i.test(text)) return undefined;
  if (text.length > NARRATE_LINE_MAX) text = `${text.slice(0, NARRATE_LINE_MAX - 1).trimEnd()}…`;
  return text;
}
