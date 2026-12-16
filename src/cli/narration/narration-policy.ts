/**
 * Trigger and freshness policy for the live narration line. Pure and
 * clock-injectable so the timing rules are unit-testable without fake timers.
 *
 * Contract: narration follows TOOL EVIDENCE, not the wall clock.
 *   - The narrator keeps a per-turn evidence version, bumped on every tool
 *     start and tool result (assistant text deltas do not bump it).
 *   - A trigger (turn start, tool start, tool result) consults
 *     {@link decideNarration}. It fires, waits until the earliest moment the
 *     minimum-turn and minimum-interval gates allow (the caller keeps ONE
 *     trailing timer for that moment and re-asks when it fires), or skips.
 *   - No call is issued while the evidence version equals the one the last
 *     call was built from.
 *   - A line stays valid while the version is unchanged, however long that
 *     is; once the version moves on it lives {@link NARRATE_GRACE_MS} more.
 *
 * @module cli/narration/narration-policy
 */

/** No narration call until the turn has run at least this long. */
export const NARRATE_MIN_TURN_MS = 15_000;
/** Minimum spacing between two narration calls in one session. */
export const NARRATE_MIN_INTERVAL_MS = 20_000;
/** Hard cap on narration calls per REPL session (about 2.8 hours of continuous work). */
export const NARRATE_SESSION_CALL_CAP = 500;
/** Per-call abort budget. */
export const NARRATE_TIMEOUT_MS = 4_000;
/** Reply budget: one short line. */
export const NARRATE_MAX_TOKENS = 40;
/** How long a line survives after the evidence it describes has moved on. */
export const NARRATE_GRACE_MS = 45_000;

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
  /** Current per-turn tool evidence version. */
  evidenceVersion: number;
  /** Evidence version the last call this turn was built from, or undefined. */
  lastCallVersion: number | undefined;
}

export type NarrationDecision =
  | { kind: 'fire' }
  | { kind: 'wait'; until: number }
  | { kind: 'skip' };

/** Decide what a trigger (or a trailing timer) should do right now. */
export function decideNarration(input: NarrationTriggerInput): NarrationDecision {
  if (input.turnStartedAt === undefined) return { kind: 'skip' };
  if (input.callsThisSession >= NARRATE_SESSION_CALL_CAP) return { kind: 'skip' };
  if (input.lastCallVersion === input.evidenceVersion) return { kind: 'skip' };
  const earliest = Math.max(
    input.turnStartedAt + NARRATE_MIN_TURN_MS,
    input.lastCallAt === undefined ? -Infinity : input.lastCallAt + NARRATE_MIN_INTERVAL_MS,
  );
  if (input.now < earliest) return { kind: 'wait', until: earliest };
  if (input.inFlight) return { kind: 'skip' };
  return { kind: 'fire' };
}

/** Boolean form of {@link decideNarration}: whether to fire right now. */
export function shouldNarrate(input: NarrationTriggerInput): boolean {
  return decideNarration(input).kind === 'fire';
}

/**
 * Whether a line is still valid at `now`. `supersededAt` is when the evidence
 * version first moved past the one the line was built from, or undefined
 * while it has not.
 */
export function isNarrationFresh(supersededAt: number | undefined, now: number): boolean {
  return supersededAt === undefined || now - supersededAt < NARRATE_GRACE_MS;
}
