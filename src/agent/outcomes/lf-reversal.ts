/**
 * Contract: observation-only labeling function for "ungrounded reversals".
 *
 * An ungrounded reversal is a reply that (a) follows a human prompt, (b) opens
 * by retracting something the assistant said earlier in the session, and
 * (c) contains zero tool calls: the conclusion changed without the assistant
 * looking at anything new.
 *
 * The vote is always `vote: 0`. combineV2 ignores zero votes for both labels
 * and confidence (combine-v2.ts `negativeVotes` / `computeConfidenceV2`), so
 * this LF records the signal in the outcome record without changing any
 * session's label. Keep it at 0: one minor negative lowers a session to
 * confidence 0.3 (rule 7) and two flip it to failed (rule 4), which this
 * heuristic has not earned.
 *
 * Evidence strings carry counts and turn indices only, never message text.
 *
 * @module agent/outcomes/lf-reversal
 */

import type { Turn } from './artifacts.js';
import type { Vote } from './schema.js';

/** LF name stored in `Vote.lf`. */
export const UNGROUNDED_REVERSAL_LF = 'ungrounded_reversal';

/**
 * How much of the reply's opening is searched. A retraction leads the reply;
 * the same words deeper in the text are usually quotation or discussion.
 */
const REPLY_HEAD_CHARS = 400; // could be promoted to a constructor/config param if threshold tuning is needed

/** First-person retraction of an earlier statement. Agreement alone ("you're right") is not enough. */
const RETRACTION_PATTERNS: readonly RegExp[] = [
  /\bI was (?:wrong|mistaken|incorrect)\b/i,
  /\bI (?:got|had) (?:that|this|it) wrong\b/i,
  /\bmy (?:earlier |previous |prior |first |original )?(?:diagnosis|answer|claim|conclusion|analysis|assessment|statement|read|reading) was (?:wrong|incorrect|mistaken)\b/i,
  /\bI (?:misread|misdiagnosed|misjudged|misstated|misspoke)\b/i,
  /\bI stand corrected\b/i,
  /\bthat was my (?:mistake|error)\b/i,
  /\bmy mistake\b/i,
];

/** True when the opening of `replyText` retracts an earlier statement. Pure. */
export function hasRetractionLanguage(replyText: string): boolean {
  const head = replyText.slice(0, REPLY_HEAD_CHARS);
  return RETRACTION_PATTERNS.some((p) => p.test(head));
}

/** One detected reversal, addressed by index into the `Turn[]` it was found in. */
export interface ReversalHit {
  /** Index of the human prompt the reply answers. */
  userTurnIndex: number;
  /** Index of the last Turn belonging to that reply. */
  replyEndIndex: number;
}

/**
 * Find every ungrounded reversal in a session.
 *
 * A reply is the Turn holding a human prompt plus every following Turn up to
 * the next prompt. That covers both shapes the outcome loader produces: the
 * sidecar keeps prompt, reply text and tool events in one Turn, while
 * journal-derived turns put the prompt in its own Turn followed by one Turn
 * per assistant message.
 *
 * `stripUser` removes machine-injected content (pass `stripMachineContent`);
 * a prompt that is empty afterwards is harness delivery such as a background
 * subagent result, which is new evidence, so the reply to it is not counted.
 */
export function findUngroundedReversals(
  turns: Turn[],
  stripUser: (text: string) => string,
): ReversalHit[] {
  const hits: ReversalHit[] = [];
  // A retraction needs something earlier to retract.
  let priorAssistantSeen = false;
  let i = 0;

  while (i < turns.length) {
    const start = turns[i];
    if (start?.user === undefined) {
      if (start?.assistant) priorAssistantSeen = true;
      i++;
      continue;
    }

    let end = i + 1;
    while (end < turns.length && turns[end]?.user === undefined) end++;
    const reply = turns.slice(i, end);

    const replyText = reply
      .map((t) => t.assistant ?? '')
      .filter((text) => text.length > 0)
      .join('\n');
    const toolCalls = reply.reduce((n, t) => n + (t.toolEvents?.length ?? 0), 0);
    const humanPrompt = stripUser(start.user).length > 0;

    if (priorAssistantSeen && humanPrompt && toolCalls === 0 && hasRetractionLanguage(replyText)) {
      hits.push({ userTurnIndex: i, replyEndIndex: end - 1 });
    }

    if (replyText.length > 0) priorAssistantSeen = true;
    i = end;
  }

  return hits;
}

/**
 * LF: ungrounded_reversal. Returns one zero vote when the session contains at
 * least one ungrounded reversal, otherwise null.
 */
export function lfUngroundedReversal(
  turns: Turn[],
  now: string,
  stripUser: (text: string) => string,
): Vote | null {
  const hits = findUngroundedReversals(turns, stripUser);
  const first = hits[0];
  if (first === undefined) return null;
  return {
    lf: UNGROUNDED_REVERSAL_LF,
    vote: 0,
    strength: 'weak',
    evidence: `${hits.length} retraction(s) with 0 tool calls; first answers user turn ${first.userTurnIndex}`,
    observed_at: now,
  };
}
