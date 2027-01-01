import { loadHistory } from '../../input/history.js';
import { InputSurface } from '../../input/input-surface.js';
import { env } from '../../../config/env.js';
import type { InteractiveCtx } from './shared.js';
import type { TranscriptHandle } from './transcript.js';
import { setupSurface } from './surface-setup.js';
import { setupFooterSubsystems, type FooterSubsystems } from './footer-subsystems.js';
import { runInputLoop } from './loop-iteration.js';
import { installConsoleBridge } from './console-bridge.js';
import { schedulePeerInboxSweep } from './peer-inbox-startup-sweep.js';
import { startReplAttach } from './repl-attach.js';
import type { TurnState } from './repl-loop-shared.js';

// Re-export so existing importers keep their `import { ..., type TurnState }
// from './repl-loop.js'` paths working (interactive.ts, repl-loop-wiring.test.ts).
export type { TurnState };

/**
 * Resolve the ghost-text master toggle.
 * Precedence: env > JSON config > default-on.
 * Uses a DENYLIST (not allowlist) because the default is ON.
 */
export function resolveSuggestGhost(
  envRaw: string | undefined,
  jsonVal: boolean | undefined,
): boolean {
  if (envRaw !== undefined) {
    const lowered = envRaw.toLowerCase();
    return !(lowered === '0' || lowered === 'false' || lowered === 'off' || lowered === 'no');
  }
  if (typeof jsonVal === 'boolean') return jsonVal;
  return true; // default-on
}

/**
 * The main REPL loop — a thin orchestrator over three phase modules:
 *
 *   1. {@link setupSurface}          — arm the persistent compositor, install
 *                                       the elicitation handler, wire the
 *                                       renderer/slashCtx/completionWriter +
 *                                       soft-stop bridge.
 *   2. {@link setupFooterSubsystems} — context pane, verdict ledger, bg
 *                                       manager + status bar, loop-stage bar,
 *                                       shell passthrough.
 *   3. {@link runInputLoop}          — the `while (true)` body: notification
 *                                       drain, seed-buffer fast-path, readLine,
 *                                       shell dispatch, slash dispatch,
 *                                       preflight, runTurn.
 *
 * The loop exits when a slash command returns `'exit'` (which closes the
 * readline interface, firing the caller's `rl.on('close')` handler) or when
 * readline closes on its own.
 *
 * `turnState` is mutated by the phases: `runTurn` flips `turnInFlight` via its
 * handles, the surface/footer setup publish soft-stop and shell-abort closures,
 * and the caller's SIGINT handler reads those fields.
 */
export async function runReplLoop(
  ctx: InteractiveCtx,
  transcript: TranscriptHandle,
  turnState: TurnState,
  sigintHandler: () => void,
): Promise<void> {
  // History ring — load from disk before the loop (ordered-operation invariant:
  // disk I/O must complete before the first prompt, not inside turn/cleanup).
  // External constraint: JSONL file is append-only; errors are swallowed so a
  // missing or corrupt file never blocks startup.
  const history = await loadHistory();

  // Long-lived input surface — owns the shared autocomplete dropdown state
  // (instantiated inside the surface, accessible via `surface.autocompleteState`).
  // Both the user-turn surface (surface.readLine) and the agent-turn surface
  // (TerminalCompositor, via surface.getCompositor() / toRunTurnRefs()) read/
  // write the same state, so ↑/↓ history navigation and `/` autocomplete
  // are consistent regardless of whose turn it is.
  //
  // Constructed BEFORE the try block so the `finally` can always
  // `surface.dispose()` it, even if setupSurface's armCompositor rejects.
  const surface = new InputSurface({
    rl: ctx.rl,
    history,
    statusLine: ctx.statusLine,
    ...(ctx.mouseNavConfig === true ? { mouseNav: true } : {}),
  });

  // Ghost-text master toggle (precedence: env > JSON config > default-on).
  // Resolved before the try (pure, never throws) and handed to setupSurface,
  // which gates the entire compositor `suggest` block on it.
  const suggestGhostEnabled = resolveSuggestGhost(env.AFK_SUGGEST_GHOST, ctx.suggestGhostConfig);

  // Footer subsystems — hoisted so the `finally` can tear them down even if
  // setupSurface (or footer construction) throws before assignment. Undefined
  // until setupFooterSubsystems returns; the `getLoopStageBar` getter passed to
  // setupSurface reads it lazily (the loop-stage callback only fires mid-turn,
  // long after this is assigned).
  let footer: FooterSubsystems | undefined;
  // Inverse of the console bridge installed once the compositor is armed.
  // Hoisted for the same reason as `footer`: the finally must run it even when
  // a later setup step throws.
  let restoreConsole: (() => void) | undefined;

  // External constraint: the try starts here (not earlier) so a rejection from
  // setupSurface's armCompositor still reaches the finally and surface.dispose()
  // cleans up raw-mode stdin.
  try {
    const { installSoftStop } = await setupSurface(
      ctx,
      surface,
      turnState,
      transcript,
      sigintHandler,
      suggestGhostEnabled,
      { getLoopStageBar: () => footer?.loopStageBar, getMascotBar: () => footer?.mascotBar },
    );

    // Invariant: while the persistent compositor owns the terminal, a raw
    // console.warn/error from agent-layer code (e.g. a failing hook) lands at
    // the compositor's parked cursor mid-row and wraps outside the content
    // margin. Route them through commitAbove instead; see console-bridge.ts.
    // Non-TTY surfaces have no compositor and keep the raw console.
    const compositor = surface.getCompositor();
    if (compositor) restoreConsole = installConsoleBridge(compositor);

    footer = setupFooterSubsystems(ctx, turnState);
    // Start the peer inbox notifier (fs.watch + poll). Best-effort: start()
    // never throws. Disposed in the finally alongside bgResultNotifier.
    footer.peerNotifier.start();
    footer.replAttach = startReplAttach({
      getSessionId: () => ctx.stats.sessionId ?? ctx.session.current.sessionId,
      getOutputStream: () => ctx.session.current.getOutputStream(),
      surface, turnState, writeLine: (line) => ctx.replRenderer.writeLine(line),
      ...(ctx.promptRelay ? { promptRelay: ctx.promptRelay } : {}),
    });
    // Schedule a deferred sweep of dead sessions' peer inbox directories.
    // Mirrors the witness sweep: fire-and-forget, unref'd, never blocks startup.
    schedulePeerInboxSweep();

    // Invariant: periodic terminal writers (health rail 1s tick, bg-bar spinner,
    // mascot animation) continue writing ANSI cursor escapes while a pager/editor
    // owns the terminal via `stdio: 'inherit'`, corrupting its display. Wire
    // stop/start on the health rail (the primary offender) as suspendFooter/
    // resumeFooter so /transcript and /editor can bracket the handoff.
    const f = footer;
    ctx.slashCtx.suspendFooter = () => {
      f.bgStatusBar.stop(); f.mascotBar.stop();
      f.healthRail.stop(); ctx.statusLine.stop();
    };
    ctx.slashCtx.resumeFooter = () => {
      ctx.statusLine.start(); f.healthRail.start();
      f.mascotBar.start(); f.bgStatusBar.start(); f.bgStatusBar.redraw();
    };

    await runInputLoop(
      ctx,
      transcript,
      turnState,
      sigintHandler,
      surface,
      installSoftStop,
      footer,
      history,
    );
    // Input must remain armed until the quit-time choice has resolved.
    await ctx.resolveWorktreeDisposition?.(true);
  } finally {
    // Drain ShellPassthrough — kills every `!&cmd` background shell that
    // is still running. Same lifecycle rationale as bgManager above: the
    // shell jobs are owned by this loop, must not outlive it. Clear the
    // sigint hook BEFORE the drain so a Ctrl+C during shutdown doesn't
    // race a half-torn-down passthrough into killing nothing.
    turnState.tryAbortShellForeground = null;
    footer?.shellPassthrough.drainOnExit();
    // Abort any in-flight narration call and close its memoized providers.
    ctx.narrator?.dispose();
    // Unsubscribe the bg-result notifier BEFORE the registry's cancelAll
    // fires (interactive.ts teardown) so cascade-cancelled jobs don't queue
    // notices into a buffer that will never drain.
    footer?.bgResultNotifier.dispose();
    footer?.processJobNotifier?.dispose();
    // Stop the peer inbox notifier (watcher + poll). Must run before the
    // process exits so no orphaned interval keeps it alive.
    footer?.peerNotifier.dispose();
    await footer?.replAttach?.dispose().catch(() => undefined);
    // Stop the footer painters top → bottom so each clears the exact row it
    // painted before the counts below it change. HealthRail is the topmost
    // reserved row, so it must clear first (its stop fires onRowCountChange(0)
    // which calls loopStageBar.redraw() — loopStageBar must still be alive at
    // that moment so it can shift back down). LoopStageBar then clears before
    // mascotBar/bgStatusBar/verdictLedger shrink their counts. The mascot band
    // positions from bgBarRowCount + ledgerRowCount, so it must clear before
    // those two. The bg bar's clear row depends on the verdict count (its
    // getAdjacentRows), so it must clear before the verdict ledger drops
    // ledgerRowCount to 0. The verdict rail sits at the bottom (row N-1),
    // independent of the others.
    footer?.healthRail.stop();
    footer?.loopStageBar.stop();
    // The mascot band sits between the loop-stage rail and the bg bar, so it
    // clears after the rail above it and before the counts below it change.
    footer?.mascotBar.stop();
    footer?.bgStatusBar.stop();
    footer?.verdictLedger.stop();
    footer?.contextPane.dispose();
    // Reset completionWriter to console.log BEFORE disposing the
    // compositor. After surface.dispose() the persistent compositor is
    // gone; any post-dispose write through `commitAbove` would target a
    // dead object. The goodbye banner in interactive.ts writes via
    // `console.log` directly, but defensive: any plugin teardown that
    // routes through completionWriter is now safe.
    const resetToConsole = (line: string) => console.log(line); // console-ok
    ctx.completionWriter.fn = resetToConsole;
    ctx.completionWriter.idleFn = resetToConsole;
    // Invariant: restoreConsole must run BEFORE surface.dispose(). The bridge
    // routes through compositor.commitAbove; after dispose() that object is
    // dead. Wrapped in try/catch so a throwing restore (e.g. a later wrapper
    // that has modified console.warn after install) does not abort the
    // surface.dispose() that follows — an un-disposed compositor in raw mode
    // would leave the terminal unusable.
    try { restoreConsole?.(); } catch { /* best-effort; surface.dispose() must still run */ }
    // Stage 3e: disarm the persistent compositor on REPL exit. Best-
    // effort — surface.dispose() is idempotent and swallows raw-mode
    // teardown errors so a corrupt terminal state doesn't mask the
    // original failure that triggered REPL exit. Goodbye-banner output
    // happens AFTER this call in interactive.ts (line 240, `console.log(formatter.formatInfo('Goodbye!'))`)
    // so the banner correctly lands in raw stdout, not above the just-
    // disarmed overlay.
    await surface.dispose();
    // Clear the elicitation compositor ref so any in-flight ask_question
    // prompts that outlive the surface skip suspend/resume cleanly.
    if (ctx.inputSurfaceRef) {
      ctx.inputSurfaceRef.current = null;
    }
  }
}
