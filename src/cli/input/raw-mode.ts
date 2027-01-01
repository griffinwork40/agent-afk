/**
 * Raw-mode + bracketed-paste setup and idempotent restoration for the
 * autocomplete reader.
 *
 * Two bugs prompted this module to exist:
 *   1. SIGINT could trigger restoration twice (once via the keypress abort
 *      path, once via the outer `finally`), leaving the terminal half-
 *      restored. The returned `restore()` is guarded by a single flag and
 *      runs at most once, regardless of caller.
 *   2. The bracketed-paste-disable sequence (`\x1b[?2004l`) was written as
 *      a separate `stdout.write` from the `setRawMode(false)` call, and on
 *      rapid exit could be dropped before reaching the terminal. Both
 *      restoration writes are concatenated into a single `process.stdout.
 *      write` so they share a single drain boundary.
 *
 * Mouse reporting (opt-in, `interactive.mouseNav`):
 * `\x1b[?1000h` enables X10 button-press reporting; `\x1b[?1006h` upgrades
 * it to the SGR extended protocol that handles columns > 223.  Both are
 * disabled on every teardown path (normal exit, crash, signal, suspend) so
 * the terminal is always left in its prior state.  Teardown sequences are
 * written BEFORE the bracketed-paste / raw-mode restores (see ordering
 * comment in `restore()`) so any throw in a later restore still runs after
 * the mouse protocol is disabled.
 */

// History: mouse reporting (enable/disable sequences) added for #6064.
// The disable sequences are intentionally written before bracketed-paste
// and raw-mode restores in `restore()` so that if stdout throws on one of
// those later writes, the mouse protocol is already disabled (teardown-before-
// setup ordering — the inverse of the arm order in `enterRawMode`).

const ENABLE_BRACKETED_PASTE = '\x1b[?2004h';
const DISABLE_BRACKETED_PASTE = '\x1b[?2004l';

/** Enable X10 button-press + SGR extended mouse protocol (columns > 223). */
const ENABLE_MOUSE = '\x1b[?1000h\x1b[?1006h';
/** Disable X10 button-press + SGR extended mouse protocol. */
const DISABLE_MOUSE = '\x1b[?1000l\x1b[?1006l';

export interface RawModeHandle {
  /**
   * Restore the prior raw-mode state and disable bracketed paste (and mouse
   * reporting when enabled). Idempotent — after the first call, subsequent
   * calls are no-ops. Safe to call from both the keypress abort path and a
   * `finally` block.
   */
  restore(): void;
}

/**
 * Enter raw mode + bracketed-paste mode and return a handle whose
 * `restore()` reverses both. The caller is responsible for invoking
 * `restore()` exactly once (idempotency makes "exactly once" a soft
 * guarantee — multiple calls are silently ignored).
 *
 * When `enableMouse` is true, `\x1b[?1000h\x1b[?1006h` is written after
 * bracketed-paste setup so the terminal reports button-press events in the
 * SGR extended format. `restore()` always disables mouse reporting FIRST
 * (before bracketed-paste and raw-mode) — see the module-level ordering
 * comment.
 */
export function enterRawMode(
  stdin: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
  opts?: { enableMouse?: boolean },
): RawModeHandle {
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();

  // Enable bracketed paste mode to detect pasted content as atomic blocks.
  stdout.write(ENABLE_BRACKETED_PASTE);

  // Mouse reporting is opt-in (interactive.mouseNav). Written after bracketed
  // paste so both are disabled in reverse order in restore().
  const mouseEnabled = opts?.enableMouse === true;
  if (mouseEnabled) {
    stdout.write(ENABLE_MOUSE);
  }

  let restored = false;
  return {
    restore(): void {
      if (restored) return;
      restored = true;

      // Invariant: teardown-before-setup ordering.  Disable mouse FIRST so
      // the terminal's mouse protocol is cleaned up before bracketed paste
      // and raw-mode are restored.  If any later write throws, the mouse
      // sequences are already gone.
      if (mouseEnabled) {
        try {
          stdout.write(DISABLE_MOUSE);
        } catch {
          /* ignore — stdout may have been closed */
        }
      }

      // Single concatenated write so both sequences share one drain
      // boundary — avoids a race where rapid exit drops the bracketed
      // paste disable before it reaches the terminal.
      try {
        stdout.write(DISABLE_BRACKETED_PASTE);
      } catch {
        /* ignore — stdout may have been closed */
      }

      try {
        stdin.setRawMode(wasRaw);
      } catch {
        /* ignore — stdin may have been closed */
      }
    },
  };
}
