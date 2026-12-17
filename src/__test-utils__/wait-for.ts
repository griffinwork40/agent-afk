import { vi } from 'vitest';

// Contract:
// `waitFor` is a thin wrapper around `vi.waitFor` that supplies a generous
// default ceiling instead of Vitest's built-in 1 000 ms default.
//
// WHY A CEILING, NOT A SLEEP
// A polling ceiling costs nothing on a green run: `vi.waitFor` resolves as
// soon as the callback passes, regardless of how large the ceiling is. The
// ceiling is only reached on a genuinely broken condition, where a test should
// fail anyway. Raising the ceiling therefore has zero runtime cost on fast
// machines and no effect on test suite wall-clock time, while making flaky
// behaviour on slow CI runners (Windows in particular) far less likely.
//
// WHY WIN32 SCALING
// Windows CI runners are typically 2–3× slower than Ubuntu for filesystem and
// process operations. `src/web-server/session-owner.rewind.test.ts:85` timed
// out at 6 236 ms on a Windows shard with the default 1 000 ms ceiling
// (CI run 49935638913, job 153910272279). A 10 s base ceiling × 2 on win32
// would exceed the 15 000 ms Vitest test timeout (vitest.config.ts), so the
// win32 ceiling is capped at 12 s: a stuck condition then fails with the
// waitFor's own last assertion error instead of a bare test timeout, and still
// resolves instantly on green runs.
//
// CALLER OVERRIDES
// All options are forwarded to `vi.waitFor`. Pass `{ timeout, interval }` to
// tighten or widen any single call; the default only fills the gap when no
// timeout is supplied.

/** Default polling ceiling on non-Windows platforms (ms). */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Default polling ceiling on Windows (ms). */
export const WIN32_TIMEOUT_MS = 12_000;

/** Default polling interval (ms). */
export const DEFAULT_INTERVAL_MS = 50;

/** Platform-appropriate default ceiling for `waitFor`. */
export function defaultTimeout(): number {
  return process.platform === 'win32' ? WIN32_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

export interface WaitForOptions {
  timeout?: number;
  interval?: number;
}

/**
 * Poll `fn` until it returns without throwing, using a generous default
 * ceiling scaled for the current platform. Returns the resolved value.
 *
 * Drop-in replacement for bare `vi.waitFor(fn)` calls that rely on the
 * 1 000 ms Vitest default.
 */
export async function waitFor<T>(
  fn: () => T | Promise<T>,
  opts?: WaitForOptions,
): Promise<T> {
  return vi.waitFor(fn, {
    timeout: opts?.timeout ?? defaultTimeout(),
    interval: opts?.interval ?? DEFAULT_INTERVAL_MS,
  });
}
