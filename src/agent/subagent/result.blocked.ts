/**
 * Detection and surfacing of a subagent that ended its turn BLOCKED — it
 * reported that it could not do the task — while the run itself still settled
 * `succeeded`. Without this, a refusal looks like a clean result to every
 * status-only consumer (compose, batch flows, the TUI's ✓ Done row).
 *
 * Two signals, both read from the child's final message text:
 *   1. A `Blocked` terminal-state block (see `outcomes/terminal-state.ts`).
 *   2. research-agent's machine-readable refusal field,
 *      `scope_check: "requires implementation: <capability>"`
 *      (src/skills/_agents/prompts/research-agent.md). Matched only in its
 *      field form at the start of a line, never as a mid-sentence mention,
 *      and only when the message carries no other terminal state (a child
 *      that ends in `Done` merely quoted the field). Lines inside code fences
 *      are skipped — a quoted example is not a refusal — except a fence that
 *      ends the message, which is the child's own fenced JSON return.
 *
 * @module agent/subagent/result.blocked
 */

import { fencedLines, parseTerminalState } from '../outcomes/terminal-state.js';

/** Why and how a child reported it was blocked. */
export interface SubagentBlocked {
  /** Short, length-capped reason (child-controlled text). */
  reason: string;
  /** Which signal fired. */
  source: 'terminal_state' | 'scope_check';
  /** Blocked terminal state: "What must change to unblock". */
  unblockCondition?: string;
  /** Blocked terminal state: "What has already been done". */
  alreadyDone?: string;
}

/** Cap on child-controlled text injected into the parent's tool result. */
const MAX_REASON_CHARS = 300;

// Field form only: optional indent / list marker / `{` / backtick, then the
// (optionally quoted) key, a colon, and a quoted value starting with the
// refusal phrase. Anchored at line start so prose that merely mentions
// `scope_check` mid-sentence never matches.
const SCOPE_CHECK_RE =
  /^[ \t]*(?:[-*][ \t]+)?(?:\{[ \t]*)?`?"?scope_check"?[ \t]*:[ \t]*"(requires implementation[^"\n]*)"/;

/**
 * Lines eligible for the scope_check match: every unfenced line, plus the
 * lines of a fence that closes the message (nothing but blank lines after
 * it). research-agent often wraps its JSON return in a fence; a fence
 * followed by more prose is a quoted example, not the return.
 */
function scopeCheckCandidates(content: string): string[] {
  const lines = content.split('\n');
  const fenced = fencedLines(lines);
  let end = lines.length;
  while (end > 0 && (lines[end - 1] ?? '').trim() === '') end--;
  let trailingStart = end;
  while (trailingStart > 0 && fenced[trailingStart - 1]) trailingStart--;
  return lines.filter((_, i) => !fenced[i] || (i >= trailingStart && i < end));
}

function findScopeCheck(content: string): string | undefined {
  for (const line of scopeCheckCandidates(content)) {
    const m = SCOPE_CHECK_RE.exec(line);
    if (m?.[1] !== undefined) return m[1];
  }
  return undefined;
}

function cap(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_REASON_CHARS ? `${oneLine.slice(0, MAX_REASON_CHARS - 1)}…` : oneLine;
}

/**
 * Flatten a message's content to text. ContentBlock[] content (extended
 * thinking) is reduced to its text blocks joined by newlines — never
 * JSON.stringify, which would collapse the line structure the terminal-state
 * parser depends on.
 */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Array<{ type?: string; text?: string }>)
    .filter((b) => b?.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');
}

/**
 * Detect a blocked child from its final message text. Returns `undefined` for
 * a normal result. Pure; exported for tests.
 */
export function detectBlocked(content: string): SubagentBlocked | undefined {
  if (!content) return undefined;
  const ts = parseTerminalState(content);
  if (ts?.kind === 'blocked') {
    const why = ts.whatBlocks ?? ts.rawBody;
    return {
      reason: cap(why) || 'no reason given',
      source: 'terminal_state',
      ...(ts.unblockCondition !== undefined && { unblockCondition: cap(ts.unblockCondition) }),
      ...(ts.alreadyDone !== undefined && { alreadyDone: cap(ts.alreadyDone) }),
    };
  }
  // Any other terminal state (Done, Asking, …) is the child's verdict; a
  // scope_check line alongside it is a quotation, not a refusal.
  if (ts !== null) return undefined;
  const field = findScopeCheck(content);
  if (field !== undefined) {
    const detail = field.replace(/^requires implementation[\s:—-]*/, '');
    return {
      reason: cap(detail ? `requires implementation: ${detail}` : 'requires implementation'),
      source: 'scope_check',
    };
  }
  return undefined;
}

/**
 * Prepend a parent-visible BLOCKED banner so the model consuming the tool
 * result does not treat a refusal as a completed result. No-op when
 * `blocked` is undefined.
 */
export function annotateIfBlocked(content: string, blocked: SubagentBlocked | undefined): string {
  if (blocked === undefined) return content;
  const unblock = blocked.unblockCondition !== undefined ? ` To unblock: ${blocked.unblockCondition}.` : '';
  return (
    `[⚠ BLOCKED — the subagent reported it could NOT do the task: ${blocked.reason}.${unblock} ` +
    `Do not treat the text below as a completed result; unblock it, re-scope the task, or ` +
    `re-dispatch to an agent type that has the capability it lacks.]\n\n${content}`
  );
}

/**
 * Lifecycle-trace fields for the `succeeded` transition. A dedicated pair
 * rather than `incomplete`/`incompleteReason`: those mean a capped or
 * stream-cut partial and drive continuation-line and partial-result handling.
 */
export function blockedLifecycleFields(content: unknown): { blocked?: true; blockedReason?: string } {
  const blocked = detectBlocked(messageText(content));
  return blocked === undefined ? {} : { blocked: true, blockedReason: `${blocked.source}: ${blocked.reason}` };
}
