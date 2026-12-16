/**
 * Bounded evidence buffers, prompt construction, egress redaction, and reply
 * validation for the live narration line.
 *
 * Contract: everything that leaves the process in a narration request passes
 * through {@link redactNarrationText} first. That combines `detectSecrets`
 * (token-shaped strings: sk-ant, ghp_, AKIA, JWT, Bearer, PEM, ...) with
 * `redactInlineSecrets` (NAME=value env-style assignments), because
 * `redactInlineSecrets` alone only matches the NAME=value shape and would let
 * a bare token through.
 *
 * @module cli/narration/narration-context
 */

import { redactInlineSecrets } from '../../agent/session/prompt-dump.js';
import { detectSecrets } from '../../global-chat/secret-detect.js';
import { sanitizeLabel } from '../commands/interactive/tool-lane-format-sanitize.js';
import { stripGhostControlChars } from '../input/suggest-sanitize.js';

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
  input: string;
  isError: boolean;
}

/** Per-turn evidence the narrator accumulates from stream events. */
export interface NarrationEvidence {
  userText: string;
  tools: NarrationToolCall[];
  assistantTail: string;
}

export function emptyEvidence(userText = ''): NarrationEvidence {
  return { userText, tools: [], assistantTail: '' };
}

/** Scrub secrets, then control characters. Never throws. */
export function redactNarrationText(text: string): string {
  let out = text;
  const spans = detectSecrets(out);
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (span === undefined) continue;
    out = out.slice(0, span.start) + `[REDACTED:${span.kind}]` + out.slice(span.end);
  }
  return stripGhostControlChars(redactInlineSecrets(out).replace(/\s+/g, ' '));
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Append assistant text, keeping only the bounded tail. */
export function appendAssistant(ev: NarrationEvidence, delta: string): void {
  ev.assistantTail = (ev.assistantTail + delta).slice(-NARRATE_ASSISTANT_TAIL * 2);
}

/** Record a tool call, keeping only the bounded window. */
export function pushTool(ev: NarrationEvidence, call: Omit<NarrationToolCall, 'isError'>): void {
  ev.tools.push({ ...call, input: call.input.slice(0, NARRATE_TOOL_INPUT_MAX * 4), isError: false });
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
  lines.push(`User request: ${clip(redactNarrationText(ev.userText.trim()), NARRATE_USER_MAX)}`);
  if (ev.tools.length > 0) {
    lines.push('Recent tool calls (oldest first):');
    for (const t of ev.tools) {
      const input = clip(redactNarrationText(t.input), NARRATE_TOOL_INPUT_MAX);
      lines.push(`- ${redactNarrationText(t.name)} ${input}${t.isError ? ' [error]' : ''}`);
    }
  }
  const tail = redactNarrationText(ev.assistantTail).slice(-NARRATE_ASSISTANT_TAIL).trim();
  if (tail.length > 0) lines.push(`Latest assistant text: ${tail}`);
  return lines.join('\n');
}

/**
 * Validate a model reply: first line only, sanitized, unquoted, no trailing
 * period, bounded. Returns undefined for empty, NONE, or multi-line junk.
 */
export function validateNarration(raw: string): string | undefined {
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  let text = sanitizeLabel(stripGhostControlChars(firstLine));
  text = text.replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, '').replace(/\.+$/, '').trim();
  if (text.length === 0) return undefined;
  if (/^none\b/i.test(text)) return undefined;
  if (text.length > NARRATE_LINE_MAX) text = `${text.slice(0, NARRATE_LINE_MAX - 1).trimEnd()}…`;
  return text;
}
