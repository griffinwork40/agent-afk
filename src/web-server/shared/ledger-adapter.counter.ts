/**
 * Monotonic ID counter shared by ledger-adapter and its sibling modules.
 * Extracted to avoid circular imports when sibling files need `nextId`.
 *
 * @module web-server/shared/ledger-adapter.counter
 */

let counter = 0;

/** Reset to 0 between session switches to prevent cross-session id collisions. */
export function resetIdCounter(): void {
  counter = 0;
}

/** Allocate the next monotonic id with a given prefix. */
export function nextId(prefix: string): string {
  counter += 1;
  return `${prefix}_${counter}`;
}

/** Narrow an unknown value to string, returning undefined for non-strings. */
export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
