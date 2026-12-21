/**
 * Plain-language copy for a failed turn, keyed by failure class.
 *
 * Wording source: src/cli/errors/classifier.ts (`classifyError`), the
 * terminal REPL's classifier. Where the terminal's wording works in a browser
 * it is copied here verbatim; terminal-only advice (`afk login`, env var
 * names) is rephrased. Keep the two in line when either changes. The
 * terminal classifier itself cannot run here: it needs the live Error object
 * and its import graph reaches terminal styling.
 */

import type { FailureClass } from '@/lib/ledger-adapter';

export interface FailureCopy {
  title: string;
  hint: string;
}

export const FAILURE_COPY: Readonly<Record<FailureClass | 'stalled', FailureCopy>> = {
  model: {
    title: 'Model not available',
    hint: 'This model was not found or is not available on this account. Pick another model in the header, then retry.',
  },
  auth: {
    // classifier.ts §5: "Authentication failed. Check that your API key is valid and has not expired."
    title: 'Authentication failed',
    hint: 'Check that your API key is valid and has not expired, or sign in again for this provider, then retry.',
  },
  rate_limit: {
    // classifier.ts §6: "Rate limit reached." / "Wait a moment and retry, or reduce the request frequency."
    title: 'Rate limit reached',
    hint: 'Wait a moment and retry, or reduce the request frequency.',
  },
  overloaded: {
    // classifier.ts §6b: "API is temporarily overloaded" / "Wait a minute and try again, or switch to a less loaded model (e.g. sonnet)."
    title: 'Provider temporarily overloaded',
    hint: 'Wait a minute and try again, or switch to a less loaded model (e.g. sonnet).',
  },
  context: {
    title: 'Conversation too long for this model',
    hint: 'Run /compact to summarise the conversation history, or start a new chat.',
  },
  usage_limit: {
    // classifier.ts §5b: "Wait for the reset, or switch model with /model, then resend."
    title: 'Usage limit reached',
    hint: 'Wait for the reset, or switch model in the header, then retry.',
  },
  budget: {
    // classifier.ts §1: "Session stopped: cost ceiling reached".
    title: 'Cost ceiling reached',
    hint: "This session's spending limit stopped the turn. Raise the limit or start a new chat.",
  },
  network: {
    // classifier.ts §8: "Network error: unable to reach the API endpoint." / "Check your internet connection and try again."
    title: 'Network error',
    hint: 'Unable to reach the API endpoint. Check your internet connection and try again.',
  },
  timeout: {
    // classifier.ts §4: TimeoutError — wall-clock withTimeout expiry.
    title: 'The operation timed out',
    hint: 'The request took too long. Retry the turn.',
  },
  stalled: {
    title: 'The model stopped responding',
    hint: 'The response stalled and was stopped. Retry the turn.',
  },
  unknown: {
    title: 'The turn failed',
    // classifier.ts §9: "If this keeps happening, check `afk trace show` for the full error or try `afk doctor`."
    hint: 'Retry. If this keeps happening, check `afk trace show` for the full error or try `afk doctor`.',
  },
};

/** "in 7s" / "in 2m" for a retry delay. */
export function formatDelay(ms: number): string {
  const secs = Math.max(1, Math.ceil(ms / 1000));
  return secs < 120 ? `${secs}s` : `${Math.ceil(secs / 60)}m`;
}

/** Copy for an error item, with the recorded retry delay / reset time folded into the hint. */
export function copyForFailure(failure: FailureClass, facts: { retryAfterMs?: number; resetsAt?: string } = {}): FailureCopy {
  const base = FAILURE_COPY[failure];
  if (failure === 'rate_limit' && facts.retryAfterMs !== undefined) {
    return { ...base, hint: `The provider asked to wait ${formatDelay(facts.retryAfterMs)}. ${base.hint}` };
  }
  if (failure === 'usage_limit' && facts.resetsAt !== undefined) {
    const at = new Date(facts.resetsAt);
    if (!Number.isNaN(at.getTime())) {
      return { ...base, hint: `Resets ${at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. ${base.hint}` };
    }
  }
  return base;
}

/** Copy for a fatal `done` that has no error row of its own (budget ceiling, stall). */
export function copyForStopReason(stopReason: string | undefined): FailureCopy {
  if (stopReason === 'budget_ceiling') return FAILURE_COPY.budget;
  if (stopReason === 'stalled') return FAILURE_COPY.stalled;
  return FAILURE_COPY.unknown;
}
