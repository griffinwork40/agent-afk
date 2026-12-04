/**
 * The one surface condition for the typed tools' BUILT-IN credential floors.
 *
 * Contract: built-in read-denylist entries, and the credential families of the
 * write denylist, apply unless the caller says the session is interactive
 * (`interactive === true`). The dispatcher sets that field on every
 * `ToolHandlerContext` from its existing `isNonInteractive` option (fed by
 * `isHeadlessSession`), and the path-approval hook derives it from the
 * PreToolUse `nonInteractive` flag. Any caller that passes no scope gets the
 * floor (fail closed). Operator `AFK_READ_DENYLIST` / `AFK_WRITE_DENYLIST`
 * entries, AFK's own config/state dirs and the OS service dirs never consult
 * this predicate: they deny on every surface.
 *
 * @module agent/tools/handlers/floor-surface
 */

/** Surface signal carried by `ToolHandlerContext` and `PathActorScope`. */
export interface FloorSurface {
  /** True only on a session a human is attending (not headless). */
  interactive?: boolean | undefined;
}

/** True when the built-in credential floors apply to this caller. */
export function builtinFloorApplies(scope: FloorSurface | undefined): boolean {
  return scope?.interactive !== true;
}
