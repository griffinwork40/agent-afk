import type { ReadWithAutocompleteResult } from '../../input-box.js';
import { formatSubmittedEcho } from '../../input/echo.js';
import { describeAttachmentSummary, type ImageAttachment } from '../../input/attachments.js';
import { renderDebugBanner } from '../../debug-banner.js';
import { isDebugEnabled } from '../../../utils/debug.js';
import { ringBellIfEnabled } from '../../_lib/capture-mode.js';
import { cyclePermissionMode } from '../../permission-mode-cycle.js';
import {
  autoRegisterPluginPassthroughs,
  getPluginShadowingNoticeLines,
  setInitBarrier,
} from '../../slash/plugin-skills.js';
import { palette } from '../../palette.js';
import { errorMessage } from '../../../utils/errors.js';
import { emitSessionPhase } from '../../../agent/trace/emit.js';
import type { InteractiveCtx } from './shared.js';
import type { TranscriptHandle } from './transcript.js';
import type { InputSurface } from '../../input/input-surface.js';
import type { ReplHistory } from '../../input/history.js';
import { buildPrompt, type TurnState } from './repl-loop-shared.js';
import { formatStatusFields } from './shared.js';
import type { FooterSubsystems } from './footer-subsystems.js';
import { runFirstTurnHookIfNeeded } from './loop-iteration.first-turn.js';
import { autoResumeDirective } from './loop-iteration.injections.js';
import { drainLoopNotifications } from './loop-iteration.drain.js';
import { handleShellPassthrough } from './loop-iteration.shell-branch.js';
import { handleSlashCommand, runPluginPreflight } from './loop-iteration.slash-branch.js';
import { dispatchUserPromptSubmit, queueTurnHookContext } from './loop-iteration.hooks.js';
import { wireReplStopHook } from './loop-iteration.stop-wiring.js';
import { runOneTurn } from './loop-iteration.turn-run.js';
import { trackSpan } from './repl-attach.js';
import { createVersionNotice } from './version-notice.js';
import { setupPeerBoundary, applyDeferPeers } from './loop-iteration.boundary.js';

/**
 * Refresh the context sampler and repaint the status line after provider init.
 *
 * Contract: called inside the pluginInitPromise .then() chain, after
 * waitForInitialization() resolves. At that point the ProviderRouter's lane()
 * has set `active`, so getContextUsage() returns real data. Extracted from
 * runInputLoop to stay within the 200-line function ceiling.
 */
async function refreshContextAfterInit(ctx: InteractiveCtx, maxTurnsNum: number | undefined): Promise<void> {
  await ctx.contextSampler.refresh();
  ctx.statusLine.repaint(formatStatusFields(ctx.stats, ctx.contextSampler, ctx.gitStatusSampler, maxTurnsNum));
}

/**
 * Wire the plugin-init promise for the REPL loop.
 *
 * Returns a promise that resolves when provider initialisation is complete and
 * plugin passthrough registrations + the post-init context-sampler refresh have
 * run. Errors are surfaced via console.error rather than rejection so the loop
 * always starts even when a plugin fails. The returned promise is passed to
 * setInitBarrier so slash-command preflight can await it.
 *
 * Extracted from runInputLoop to stay within the 200-line function ceiling.
 */
function wirePluginInitPromise(
  ctx: InteractiveCtx,
  maxTurnsNum: number | undefined,
  pendingRefs: { meta: string | null; notices: string[] },
): Promise<void> {
  return ctx.session.current.waitForInitialization().then(async (initMeta) => {
    if (isDebugEnabled()) pendingRefs.meta = renderDebugBanner(initMeta);
    await autoRegisterPluginPassthroughs(ctx.session.current);
    if (isDebugEnabled()) pendingRefs.notices = getPluginShadowingNoticeLines();
    // Post-init context refresh — see refreshContextAfterInit for contract.
    try {
      await refreshContextAfterInit(ctx, maxTurnsNum);
    } catch (refreshErr: unknown) {
      // eslint-disable-next-line no-console
      console.error(palette.dim('  ⚠ Context refresh failed: ') + errorMessage(refreshErr));
    }
  }).catch((err: unknown) => {
    // Surface failures instead of silently swallowing them.
    // eslint-disable-next-line no-console
    console.error(palette.dim('  ⚠ Plugin skill init failed: ') + errorMessage(err));
  }) as Promise<void>;
}

/**
 * Per-turn cap on autonomous auto-resumes — an idle REPL woken by a settled
 * background subagent (see the `onInjectable` wiring below). Circuit breaker
 * against a self-perpetuating loop: a woken turn can itself dispatch another
 * background job that settles and re-wakes the session. This bounds that chain
 * within a single turn; the counter resets at the top of each loop iteration
 * so auto-resume works across arbitrarily many turn boundaries.
 */
const MAX_AUTO_RESUMES_PER_TURN = 3;

/**
 * Render and write the submitted-echo line for a non-silent seed-buffer entry.
 *
 * Contract: only called when `queued.echo !== 'silent'`; the caller is
 * responsible for the guard. Takes explicit parameters rather than closing over
 * loop locals so the function is extractable without behavioural change.
 */
function renderSeedEcho(
  replRenderer: InteractiveCtx['replRenderer'],
  permissionMode: InteractiveCtx['stats']['permissionMode'],
  queued: { text: string; attachments: readonly ImageAttachment[] },
): void {
  const prompt = buildPrompt(permissionMode, queued.text);
  const echo = formatSubmittedEcho({
    buffer: queued.text,
    promptText: prompt,
    isTTY: Boolean(process.stdout.isTTY),
    attachmentSummary: describeAttachmentSummary([...queued.attachments]),
  });
  replRenderer.writeLine(echo);
}

/** Shape of a seed-buffer entry, used by both the loop state and readTurnInput. @internal */
export type SeedBuffer = {
  text: string;
  attachments: readonly ImageAttachment[];
  echo?: 'normal' | 'silent';
  queuedSubmission?: boolean;
  /**
   * Text to publish as `activity.promptHead` in the presence file — separate
   * from `text` so the generated body of a slash-submit (e.g. /retry, /plan
   * off) or a model-initiated plan exit never leaks into presence. When
   * undefined the turn publishes no promptHead (model-initiated plan exit).
   */
  presenceLabel?: string;
};

/**
 * Result returned by {@link readTurnInput}.
 *
 * @property text           Trimmed input text (may be generated for seeds).
 * @property attachments    Image attachments from this turn.
 * @property silentSeed     True when the seed requested no echo.
 * @property presenceRawText Text to publish to `activity.promptHead`; undefined
 *                          suppresses promptHead (model-initiated plan exit).
 * @property queuedHumanTurn True when the input was a queued human turn.
 */
/** Result returned by {@link readTurnInput}. @internal */
export interface TurnInputResult {
  text: string;
  attachments: ReadWithAutocompleteResult['attachments'];
  silentSeed: boolean;
  presenceRawText: string | undefined;
  queuedHumanTurn: boolean;
}

/**
 * Consume the seed buffer if set (including a pending plan-exit seed from the
 * session), or fall through to a blocking `surface.readLine`.
 *
 * Returns the trimmed text, attachments, presence label, and whether the entry
 * was silent or came from a queued human turn. All loop-state mutations
 * (`ctx.stats.permissionMode`, `seedBuffer` clear) are applied before returning;
 * the caller receives a fully resolved {@link TurnInputResult}.
 *
 * Extracted from `runInputLoop` to stay within the 200-line function ceiling.
 */
/** @internal */export async function readTurnInput(
  ctx: InteractiveCtx,
  surface: InputSurface,
  sigintHandler: () => void,
  prefillBuffer: string | undefined,
  seedBufferRef: { current: SeedBuffer | undefined },
): Promise<TurnInputResult> {
  // Plan-exit seed: promote a queued exit_plan_mode seed to seedBuffer.
  // No presenceLabel: a model-initiated exit should publish no promptHead.
  if (seedBufferRef.current === undefined) {
    const planExit = await ctx.session.current.takePendingPlanExitSeed();
    if (planExit !== undefined) {
      ctx.stats.permissionMode = planExit.mode;
      seedBufferRef.current = { text: planExit.message, attachments: [], presenceLabel: undefined };
    }
  }

  if (seedBufferRef.current !== undefined) {
    const queued = seedBufferRef.current;
    seedBufferRef.current = undefined;
    const silentSeed = queued.echo === 'silent';
    if (!silentSeed) renderSeedEcho(ctx.replRenderer, ctx.stats.permissionMode, queued);
    return {
      text: queued.text.trim(),
      attachments: queued.attachments as ReadWithAutocompleteResult['attachments'],
      silentSeed,
      // Use the seed's presence label when set; otherwise no promptHead for
      // this turn (e.g. model-initiated plan exit where presenceLabel is undefined).
      presenceRawText: queued.presenceLabel,
      queuedHumanTurn: queued.queuedSubmission === true,
    };
  }

  const result = await surface.readLine({
    promptFn: (buffer) => buildPrompt(ctx.stats.permissionMode, buffer),
    ...(prefillBuffer !== undefined ? { initialBuffer: prefillBuffer } : {}),
    primePromptSuggestion: true,
    onSigint: sigintHandler,
    onShiftTab: () => {
      cyclePermissionMode(ctx.slashCtx).catch(() => {});
      ctx.statusLine.rearm();
    },
  });
  const text = result.text.trim();
  return {
    text,
    attachments: result.attachments,
    silentSeed: false,
    presenceRawText: text, // typed directly by the user
    queuedHumanTurn: result.queuedSubmission === true,
  };
}

/**
 * Phase 3 of the REPL loop — the main input loop.
 *
 * Owns the per-loop mutable state (seed buffer, deferred init metadata,
 * first-use notices) and runs the `while (true)` body: notification drain,
 * seed-buffer fast-path, readLine, shell-passthrough dispatch, slash dispatch,
 * plugin-forward preflight, and `runTurn`. Returns when a slash command
 * resolves to `'exit'` (after `ctx.rl.close()`); the caller's `finally` then
 * tears down the surface and footer subsystems.
 *
 * Reads the surface + footer subsystems built by the earlier phases and the
 * `installSoftStop` helper returned by {@link setupSurface}.
 */
export async function runInputLoop(
  ctx: InteractiveCtx,
  transcript: TranscriptHandle,
  turnState: TurnState,
  sigintHandler: () => void,
  surface: InputSurface,
  installSoftStop: (handler: (() => void) | null) => void,
  footer: FooterSubsystems,
  history: ReplHistory,
): Promise<void> {
  const { verdictLedger, bgResultNotifier, peerNotifier, processJobNotifier } = footer;
  const maxTurnsNum = (() => { const mt = parseInt(ctx.options.maxTurns, 10); return mt > 0 ? mt : undefined; })();

  // Init metadata deferred to loop top so it prints cleanly between turns.
  const pendingRefs = { meta: null as string | null, notices: [] as string[] };
  const pluginInitPromise = wirePluginInitPromise(ctx, maxTurnsNum, pendingRefs);
  setInitBarrier(pluginInitPromise);

  // Slash-command submit queue: pre-seeded from ctx.initialInput when the
  // session was launched with a first-message argument. See original docs.
  const seedBufferRef: { current: SeedBuffer | undefined } =
    { current: ctx.initialInput !== undefined ? { text: ctx.initialInput, attachments: [], presenceLabel: ctx.initialInput } : undefined };

  // Rewind reload-for-edit: `/rewind` returns a prefill payload; unlike
  // seedBuffer (auto-submit) this pre-fills the next readLine for editing.
  let prefillBuffer: string | undefined;

  let shellPassthroughNoticePrinted = false;
  // Single-element array so runOneTurn can mutate it via reference.
  const autosaveState: [boolean] = [false];

  // Post-turn Stop-hook correction stashed for next-turn delivery.
  let pendingStopInjection: string | undefined;
  ctx.clearPendingStopInjection = () => { pendingStopInjection = undefined; };

  // Wire session-layer Stop dispatch — see loop-iteration.stop-wiring.ts.
  // Re-applied before EVERY turn (below) so /resume session swaps are covered.
  const stopWiring = wireReplStopHook(
    ctx, (text) => { pendingStopInjection = text; },
  );

  // Peer inter-round boundary delivery — see loop-iteration.boundary.ts.
  let queuedHumanTurn = false;
  const { admissionQueue, reinstall: reinstallBoundary } = setupPeerBoundary(ctx, surface, peerNotifier, () => queuedHumanTurn, processJobNotifier);
  ctx.reinstallPeerBoundary = reinstallBoundary; // wired to onSwapped in bootstrap.ts

  const versionNotice = createVersionNotice();
  // Auto-resume: wake an idle prompt when bg results or peer messages land.
  // A draft or queued message holds the wake; the surface re-fires
  // onAwaitingInput when the prompt empties, so it is retried, not lost.
  let autoResumeCount = 0;
  let heldSources = ''; // sources already traced as held, so each hold is recorded once
  const tryAutoResume = (): void => {
    if (autoResumeCount >= MAX_AUTO_RESUMES_PER_TURN) return;
    if (!surface.isAwaitingTurnInput()) return;
    const bgPending = bgResultNotifier.hasPendingInjections() || processJobNotifier?.hasPendingInjections() === true;
    const peerPending = peerNotifier.hasPendingInjections();
    if (!bgPending && !peerPending) return;
    if (!surface.bufferIsEmpty()) {
      const sources = [...(bgPending ? ['background'] : []), ...(peerPending ? ['peer'] : [])].join(',');
      if (sources === heldSources) return;
      heldSources = sources;
      const reason = surface.getCompositor()?.getBuffer().queued ? 'queued_submission' : 'draft';
      void emitSessionPhase(ctx.traceWriter, { phase: 'auto_resume_suppressed', metadata: { reason, sources } });
      return;
    }
    autoResumeCount++;
    ringBellIfEnabled(process.stdout);
    seedBufferRef.current = { text: autoResumeDirective(bgPending), attachments: [], echo: 'silent' };
    surface.abortPendingRead();
  };
  for (const n of [bgResultNotifier, peerNotifier, processJobNotifier]) if (n) n.onInjectable = tryAutoResume;
  surface.onAwaitingInput = tryAutoResume;

  while (true) {
    autoResumeCount = 0;
    heldSources = '';
    queuedHumanTurn = false;

    if (pendingRefs.meta) {
      ctx.replRenderer.writeLine(pendingRefs.meta);
      ctx.replRenderer.writeLine('');
      pendingRefs.meta = null;
    }
    if (pendingRefs.notices.length > 0) {
      for (const line of pendingRefs.notices) ctx.replRenderer.writeLine(line);
      ctx.replRenderer.writeLine('');
      pendingRefs.notices = [];
    }
    drainLoopNotifications(ctx, footer);

    // Consume seedBuffer or block on readLine — see readTurnInput for contract.
    const currentPrefill = prefillBuffer;
    prefillBuffer = undefined;
    const { text, attachments, silentSeed, presenceRawText, queuedHumanTurn: qht } =
      await readTurnInput(ctx, surface, sigintHandler, currentPrefill, seedBufferRef);
    queuedHumanTurn = qht;
    // Invariant: await readLine first so idle upgrades are checked before
    // dispatch. writeLine commits above the persistent compositor, never raw
    // stdout while the input overlay owns the cursor. No timer can interrupt it.
    const notice = versionNotice();
    if (notice) ctx.replRenderer.writeLine(notice);
    if (!text && attachments.length === 0) continue;

    // Shell-passthrough branch — `!cmd` foreground / `!&cmd` background.
    if (text.startsWith('!')) {
      const sh = await handleShellPassthrough(text, ctx, footer, shellPassthroughNoticePrinted);
      shellPassthroughNoticePrinted = shellPassthroughNoticePrinted || sh.noticeNowPrinted;
      if (sh.handled) continue;
    }

    // Slash-command branch.
    let isPluginForward = false;
    if (text.startsWith('/')) {
      const slashResult = await trackSpan(footer.replAttach, text, () => handleSlashCommand(
        text, attachments ?? [], ctx, transcript, verdictLedger,
        () => pendingStopInjection,
        () => { pendingStopInjection = undefined; },
      ));
      if (slashResult.action === 'exit') return;
      if (slashResult.action === 'continue') continue;
      if (slashResult.action === 'submit') {
        // Preserve the slash command the user typed as the presence label so
        // the generated/resubmitted message body never reaches the presence
        // file. E.g. /retry resubmits the last user message (which may include
        // injected peer content); presence should show "/retry", not that body.
        seedBufferRef.current = { text: slashResult.message, attachments: attachments ?? [], queuedSubmission: queuedHumanTurn, presenceLabel: text };
        ctx.statusLine.rearm(); continue;
      }
      if (slashResult.action === 'prefill') {
        prefillBuffer = slashResult.message;
        ctx.statusLine.rearm(); continue;
      }
      // fall-through → plugin-forward path
      isPluginForward = true;
    }

    if (!silentSeed) history.push(text);
    await runFirstTurnHookIfNeeded(ctx, text);

    // Plugin preflight — only on the plugin-forward path.
    let runText = text;
    if (isPluginForward) runText = await runPluginPreflight(text, ctx);

    // Prepend shell/bg/peer injections (human barrier + admission-queue drain).
    // processJobNotifier is passed as the optional extra source so background
    // process job results are injected between bg-subagent and peer messages.
    runText = applyDeferPeers(runText, queuedHumanTurn, surface, footer.shellPassthrough, bgResultNotifier, peerNotifier, admissionQueue, processJobNotifier);
    // Stop context is consumed here: a turn UserPromptSubmit drops loses it.
    const stopContext = pendingStopInjection;
    pendingStopInjection = undefined;
    // Idempotent: covers a session swapped in since the last turn.
    ctx.session.current.wireStopHook?.(stopWiring);

    // Pre-turn UserPromptSubmit hook; its prompt never carries Stop context.
    const ups = await dispatchUserPromptSubmit(runText, ctx);
    if (ups.shouldContinue) continue;
    // Hook text rides this turn inside the envelope, on the session sending it.
    queueTurnHookContext(ctx.session.current, stopContext, ups.injectContext);

    // Execute the model turn.
    // Contract: pass presenceRawText (the operator-typed text, or the slash
    // command label for seedBuffer turns, or undefined for model-initiated plan
    // exits) so activity.promptHead never receives generated harness text or
    // composited peer/bg-injection content.
    await trackSpan(footer.replAttach, text, () => runOneTurn(
      runText, attachments ?? [], ctx, turnState, footer,
      transcript, surface, installSoftStop, maxTurnsNum, autosaveState, text, presenceRawText,
    ));

    // Stop is dispatched by the session layer (turn-stream-runner.ts) via
    // wireStopHook(). The REPL no longer dispatches Stop itself. injectContext
    // is held in pendingStopInjection and queued on the next turn's session.
  }
}
