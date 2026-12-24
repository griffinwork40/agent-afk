/**
 * Context injections drained at the top of every REPL turn.
 * Extracted from `runInputLoop` so adding a
 * new injection source never grows that grandfathered function.
 *
 * Invariant: drain order fixes prompt order. Each drain PREPENDS, so the last
 * one drained sits first in the prompt: peer messages, then background
 * results, then shell output, then the user's text. Every drain is one-shot
 * (its buffer clears on read), so a single turn carries everything that
 * accumulated since the previous one.
 *
 * @module cli/commands/interactive/loop-iteration.injections
 */

/**
 * User-message text seeded when a pending injection auto-resumes an idle REPL.
 * The injected envelope(s) are prepended at drain time (`runText = envelope +
 * this`), so the model sees the content followed by an explicit, honest
 * continue instruction, never a spoofed empty turn. The `[auto-resume]` tag
 * identifies internal model context, not a submitted human prompt. Background results take the
 * original wording; a wake caused only by peer messages says so instead.
 */
export function autoResumeDirective(bgResultPending: boolean): string {
  return bgResultPending
    ? '[auto-resume] The background task above has finished. Continue the work it was dispatched for.'
    : '[auto-resume] A message from another afk session arrived above. Handle it per the peer-message rules; reply with send_to_session only if a reply is useful.';
}

/**
 * Prefix shared by every auto-resume directive. Used to guard `promptHead` so
 * synthetic wakeup text never masquerades as operator-typed content in the
 * presence file.
 */
export const AUTO_RESUME_PREFIX = '[auto-resume]';

/** Anything exposing a one-shot `drainInjections()` and a non-destructive probe. */
export interface InjectionSource {
  drainInjections(): string;
  /**
   * True when at least one injection is buffered and ready to drain.
   * Non-destructive: does not consume the buffer.
   */
  hasPendingInjections(): boolean;
}

/**
 * Prepend every source's pending injection to `runText`, in argument order:
 * shell-passthrough `!cmd` output (Claude Code transcript semantics),
 * settled background-subagent results (each drain emits a `delivered`
 * witness event; /bgsub:join remains for replay), then cross-session peer
 * messages (the claimed files stay in `delivered/` for forensics).
 */
export function prependTurnInjections(runText: string, sources: readonly InjectionSource[]): string {
  let out = runText;
  for (const source of sources) {
    const injection = source.drainInjections();
    if (injection.length > 0) out = injection + out;
  }
  return out;
}
