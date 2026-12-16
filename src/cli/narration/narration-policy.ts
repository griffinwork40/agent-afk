/**
 * Trigger policy for the live narration line. Pure and clock-injectable so the
 * timing rules are unit-testable without fake timers.
 *
 * @module cli/narration/narration-policy
 */

/** No narration call until the turn has run at least this long. */
export const NARRATE_MIN_TURN_MS = 15_000;
/** Minimum spacing between two narration calls in one session. */
export const NARRATE_MIN_INTERVAL_MS = 20_000;
/** Hard cap on narration calls per REPL session. */
export const NARRATE_SESSION_CALL_CAP = 60;
/** Per-call abort budget. */
export const NARRATE_TIMEOUT_MS = 4_000;
/** Reply budget: one short line. */
export const NARRATE_MAX_TOKENS = 40;
/** A narration older than this is stale and no longer shown. */
export const NARRATE_TTL_MS = 45_000;

export interface NarrationTriggerInput {
  /** Current clock reading (ms). */
  now: number;
  /** When the current turn started (ms), or undefined when no turn is active. */
  turnStartedAt: number | undefined;
  /** When the last narration call was issued (ms), or undefined. */
  lastCallAt: number | undefined;
  /** Whether a narration call is already outstanding. */
  inFlight: boolean;
  /** Calls issued so far this session. */
  callsThisSession: number;
}

/**
 * Decide whether a `tool_result` boundary should fire a narration call.
 * Callers only consult this on tool_result events.
 */
export function shouldNarrate(input: NarrationTriggerInput): boolean {
  if (input.turnStartedAt === undefined) return false;
  if (input.inFlight) return false;
  if (input.callsThisSession >= NARRATE_SESSION_CALL_CAP) return false;
  if (input.now - input.turnStartedAt < NARRATE_MIN_TURN_MS) return false;
  if (input.lastCallAt !== undefined && input.now - input.lastCallAt < NARRATE_MIN_INTERVAL_MS) {
    return false;
  }
  return true;
}

/** Whether a narration produced at `producedAt` is still fresh at `now`. */
export function isNarrationFresh(producedAt: number, now: number): boolean {
  return now - producedAt < NARRATE_TTL_MS;
}
