/**
 * Structured context extraction for the empty-prompt suggestion.
 *
 * Split from `./suggest-prompt` so the prompt builder stays under the
 * 350-code-line ceiling. This module owns two concerns:
 * 1. Extracting the terminal-state block (Done/Blocked/Asking/Interrupted)
 *    from a verbose assistant response.
 * 2. Condensing all user messages into a compact workflow-arc string.
 *
 * Both are pure functions — no provider, no lifecycle, no IO.
 *
 * @module cli/input/suggest-prompt.context
 */

import type { SuggestContext } from './suggest-types.js';

/** Total character budget for assistant reply substance, including its marker. */
const OUTCOME_BUDGET = 4_000;

/** Explicitly reserved character budget for the final terminal-state block. */
const TERMINAL_BLOCK_BUDGET = 1_200;

/** Total budget for the chronological user-request excerpt section. */
const ARC_BUDGET = 2_000;

/** Maximum characters retained for any single user message. */
const ARC_PER_MESSAGE_CAP = 300;

/**
 * Extract bounded assistant-reply substance from the last response. A long
 * response keeps both an early key-finding head and the final terminal-state
 * block, because important evidence may appear before a late Done/Blocked
 * heading while the authoritative verdict is still the last one.
 *
 * Falls back to a bounded head-and-tail excerpt when no terminal-state heading
 * is present. The legacy full-text behavior is preserved for short responses.
 */
export function extractOutcome(assistantText: string): string {
  const text = assistantText.trim();
  if (text.length <= OUTCOME_BUDGET) return text;

  const terminalPattern = /\n\*\*(?:Done|Blocked|Asking|Interrupted|Waiting)\*\*\s*\n/gi;
  let terminalMatch: RegExpExecArray | null = null;
  let currentMatch: RegExpExecArray | null;
  while ((currentMatch = terminalPattern.exec(assistantText)) !== null) {
    // A response may correct an earlier verdict; the last heading is authoritative.
    terminalMatch = currentMatch;
  }

  if (terminalMatch) {
    const matchIndex = terminalMatch.index;
    const substance = assistantText.slice(0, matchIndex).trim();
    const terminal = assistantText.slice(matchIndex).trim();
    const separator = '\n\n[final terminal summary] ';
    const terminalExcerpt = excerptHeadTail(terminal, TERMINAL_BLOCK_BUDGET);
    const remaining = OUTCOME_BUDGET - separator.length - terminalExcerpt.length;
    return excerptHeadTail(substance, remaining) + separator + terminalExcerpt;
  }

  return excerptHeadTail(text, OUTCOME_BUDGET);
}

/** First request plus up to six recent ones. The latest gets its own field. */
export function buildUserArc(ctx: SuggestContext): string {
  const messages = ctx.getUserArc?.() ?? [];
  if (messages.length < 2) return '';
  const recent = messages.slice(Math.max(1, messages.length - 7), -1);
  const kept = [messages[0]!, ...recent]
    .map((msg) => excerptHeadTail(msg.trim(), ARC_PER_MESSAGE_CAP))
    .filter(Boolean);
  const separator = ' → ';
  // Drop the oldest intermediate request before sacrificing either endpoint.
  while (kept.join(separator).length > ARC_BUDGET) kept.splice(1, 1);
  return kept.join(separator);
}

/**
 * Keep both ends of long user text so intent at the start and any later
 * correction at the end survive without splitting a UTF-16 surrogate pair.
 */
export function excerptHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headBudget = Math.floor(maxChars / 2);
  const tailBudget = Math.max(0, maxChars - headBudget - 3);
  let headEnd = headBudget;
  let tailStart = text.length - tailBudget;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1)) && isLowSurrogate(text.charCodeAt(headEnd))) headEnd -= 1;
  if (isLowSurrogate(text.charCodeAt(tailStart)) && isHighSurrogate(text.charCodeAt(tailStart - 1))) tailStart += 1;
  if (tailStart <= headEnd) return text.slice(0, maxChars);
  return `${text.slice(0, headEnd)} … ${text.slice(tailStart)}`;
}

/** True when a UTF-16 code unit is a high surrogate. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** True when a UTF-16 code unit is a low surrogate. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
