/**
 * Named helpers for registerInteractiveCommand — extracted to keep
 * interactive.ts under the 200-line AST function ceiling (#3478).
 *
 * All helpers take explicit parameters; none close over enclosing locals.
 */
import { type Command } from 'commander';
import * as path from 'node:path';
import ora from 'ora';

import { palette } from '../palette.js';
import { formatCwd } from '../format-cwd.js';
import { runPicker } from '../render/picker.js';
import { registerCleanup } from '../../utils/cleanupRegistry.js';
import { elicitationRouter } from '../../agent/elicitation-router.js';
import { sleep } from '../../utils/sleep.js';
import { runFirstTurnAutoname } from './interactive/worktree-autoname.js';
import { resolveWorktreeDisposition, type WorktreeExitPolicy } from './interactive/worktree-disposition.js';
import { cancelSessionBackgroundWork, installSignalHandlers, makeSessionSaver } from './interactive/interactive.cleanup.js';
import { REPL_SPINNER_OPTIONS, printResumeBanner } from './interactive/shared.js';
import { parseThinkingUiMode, getAndClearUpdateNotices, startupHintLine } from './interactive/interactive.session-init.js';
import { formatAutonameSkipReason } from './interactive/interactive.session-init.js';
import type { InteractiveCtx } from './interactive/shared.js';
import type { WorktreeHandle, DeferredWorktree } from './interactive/worktree.js';
import { welcomeBanner } from '../render.js';
import { contentBand } from '../render/measure.js';
import { getTerminalWidth } from '../terminal-size.js';
import { printUpdateBanner } from '../update-checker.js';
import { getVersion } from '../version.js';
import { isFirstRun, printFirstRunBanner } from './interactive/first-run.js';
import { drainBootWarnings } from './interactive/boot-warnings.js';
import { renderStartupRecall } from './interactive/startup-recall.js';
import { renderStartupDashboard } from './interactive/startup-dashboard.js';
import { createAdvisoryNotices } from './interactive/advisories.js';
import { initTranscript } from './interactive/transcript.js';
import type { TurnState } from './interactive/repl-loop.js';
import type { ExitReasonRef } from './interactive/interactive.signal-handlers.js';
import { resolveResumeTarget } from '../resume-session.js';
import { errorMessage } from '../../utils/errors.js';
import { runStartupSessionPicker } from './interactive/startup-session-picker.js';
import { runStartupProjectPicker } from './interactive/startup-project-picker.js';

// ---------------------------------------------------------------------------
// Option registration
// ---------------------------------------------------------------------------

/**
 * Appends all interactive-only `.option()` declarations to `cmd`.
 * Must be called after `applySharedChatOptions` has already run.
 * Returns the same command for chaining.
 */
export function applyInteractiveOptions(cmd: Command): Command {
  return cmd
    .option('--thinking-ui <mode>', 'Thinking display mode: summary|live|digest|off. Default live. Also: AFK_THINKING_UI env, or interactive.thinkingUi in afk.config.json.', parseThinkingUiMode)
    .option('--debug', 'Show SDK init metadata on startup; enables /debug command', false)
    .option(
      '--worktree-on-exit <ask|keep|remove>',
      'Clean-worktree quit policy. Default: ask on TTY, remove otherwise. Also: AFK_WORKTREE_ON_EXIT, or interactive.worktreeOnExit in afk.config.json.',
    )
    .option(
      '--no-worktree-autoname',
      'Disable mid-session rename of auto-named worktrees from the first user message via haiku. Default on. Also: AFK_WORKTREE_AUTONAME=0, or interactive.worktreeAutoname:false in afk.config.json.',
    )
    .option(
      '--no-shell-passthrough',
      'Disable the ! shell-passthrough feature. When set, inputs beginning with ! are sent to the model as literal text instead of being executed as shell commands. Also: AFK_SHELL_PASSTHROUGH set to 0, false, off, or no.',
    )
    .option(
      '--plain',
      'Force the session to fully behave like a non-TTY surface for rendering: append-only plain-stdout output instead of the live-overlay renderer, AND the input surface downgrades to the simple line reader — even when stdout/stdin ARE a TTY. Full opt-out escape hatch for tmux/SSH/multiplexer sessions. Also: AFK_PLAIN_OUTPUT=1. Non-TTY sessions (pipes, CI) already use this path by default.',
    )
    .option(
      '--no-recall',
      'Suppress automatic episode recall for this session, even when AFK_EPISODE_RECALL=1 is set globally. Equivalent to AFK_NO_EPISODE_RECALL=1 for this invocation. The /recall slash command is unaffected.',
    );
}

// ---------------------------------------------------------------------------
// Deferred-worktree first-turn hook
// ---------------------------------------------------------------------------

export interface FirstTurnHookParams {
  deferred: DeferredWorktree;
  apiToken: string;
  ctx: InteractiveCtx;
  branchPrefixOverride: string | undefined;
  /** Mutable ref updated when the worktree is created. */
  worktreeHandleRef: { current: WorktreeHandle | undefined };
}

/**
 * Returns the async hook to pass as `ctx.firstTurnHook`.
 * Called on the first non-slash REPL message to create the born-named worktree.
 * All captured values are passed explicitly — no closure over action-local vars.
 */
export function buildFirstTurnHook(
  params: FirstTurnHookParams,
): (firstMessage: string) => Promise<void> {
  const { deferred, apiToken, ctx, branchPrefixOverride, worktreeHandleRef } = params;
  return async (firstMessage: string): Promise<void> => {
    const namingSpinner = ora({ text: 'Naming & creating worktree…', ...REPL_SPINNER_OPTIONS }).start();
    const outcome = await runFirstTurnAutoname({
      deferred,
      message: firstMessage,
      token: apiToken,
      session: ctx.session.current,
      ...(branchPrefixOverride !== undefined ? { branchPrefix: branchPrefixOverride } : {}),
    }).finally(() => namingSpinner.stop());
    if (outcome.status === 'created' || outcome.status === 'created-fallback') {
      worktreeHandleRef.current = deferred.handle();
      ctx.stats.cwd = outcome.path;
      const rel = path.relative(process.cwd(), outcome.path) || outcome.path;
      const reasonText = outcome.status === 'created-fallback'
        ? formatAutonameSkipReason(outcome.reason, outcome.detail)
        : undefined;
      const note = reasonText !== undefined ? palette.dim(` — ${reasonText}`) : '';
      console.log(palette.dim('  ↪ worktree: ') + `${rel} ` + palette.dim(`(branch: ${outcome.branch})`) + note);
    } else {
      console.warn(palette.warning('⚠ ') + `Worktree creation failed: ${outcome.reason}. ` + palette.dim(`Continuing in ${formatCwd(process.cwd(), { maxWidth: 60 })} (no isolation).`));
    }
  };
}

// ---------------------------------------------------------------------------
// Worktree disposition resolver
// ---------------------------------------------------------------------------

export interface DispositionResolverParams {
  ctx: InteractiveCtx;
  pickerAbort: AbortController;
  worktreeExitPolicy: WorktreeExitPolicy;
  /** Mutable ref so the resolver always sees the current handle. */
  worktreeHandleRef: { current: WorktreeHandle | undefined };
}

/**
 * Builds the `ctx.resolveWorktreeDisposition` function and wires it.
 * Idempotent: repeated calls return the same promise.
 */
export function buildDispositionResolver(
  params: DispositionResolverParams,
): (canPrompt: boolean) => Promise<void> {
  const { ctx, pickerAbort, worktreeExitPolicy, worktreeHandleRef } = params;
  let dispositionResolution: Promise<void> | undefined;
  return (canPrompt: boolean): Promise<void> => {
    if (dispositionResolution !== undefined) return dispositionResolution;
    const compositor = canPrompt ? ctx.slashCtx.getCompositor?.() ?? null : null;
    dispositionResolution = resolveWorktreeDisposition({
      ...(compositor !== null
        ? { picker: (o) => runPicker(compositor, { ...o, signal: AbortSignal.any([pickerAbort.signal, AbortSignal.timeout(30_000)]) }) }
        : {}),
      isTTY: canPrompt && Boolean(process.stdout.isTTY),
      policy: worktreeExitPolicy,
      turnCount: ctx.stats.totalTurns,
      hasWorktree: worktreeHandleRef.current !== undefined,
      console,
    }).then((disposition) => { ctx.worktreeDisposition = disposition; });
    return dispositionResolution;
  };
}

// ---------------------------------------------------------------------------
// Session cleanup registration
// ---------------------------------------------------------------------------

export interface SessionCleanupParams {
  ctx: InteractiveCtx;
  /** Mutable ref so cleanup always sees the current handle. */
  worktreeHandleRef: { current: WorktreeHandle | undefined };
}

/**
 * Registers the session-close cleanup function.
 * Ordering matters: session close → MCP disconnect → worktree cleanup.
 */
export function registerSessionCleanup(params: SessionCleanupParams): void {
  const { ctx, worktreeHandleRef } = params;
  registerCleanup(async () => {
    await ctx.resolveWorktreeDisposition?.(false);
    ctx.teardownTrustedSkillEvents?.();
    elicitationRouter.uninstall();
    ctx.bgSummarizer?.stop();
    // Background subagents, Ctrl+B-detached calls (Invariant:D3) and
    // `bash run_in_background` process jobs all stop with the session.
    await cancelSessionBackgroundWork(ctx);
    await Promise.race([
      ctx.session.current.close(),
      sleep(2000, { unref: true }),
    ]);
    if (ctx.mcpManager) await ctx.mcpManager.disconnectAll();
    ctx.memoryStore.close();
    if (worktreeHandleRef.current !== undefined) {
      await worktreeHandleRef.current.cleanup({ force: ctx.stats.totalTurns === 0, disposition: ctx.worktreeDisposition });
    }
  });
}

// ---------------------------------------------------------------------------
// Session subsystem wiring (transcript, saver, signals, turnState)
// ---------------------------------------------------------------------------

export interface SessionSubsystems {
  transcript: Awaited<ReturnType<typeof initTranscript>>;
  saveCurrentSession: () => string | undefined;
  isSaved: () => boolean;
  turnState: TurnState;
  handleSigint: () => void;
  removeListeners: () => void;
}

/**
 * Wires transcript, session-saver, signal handlers, and turnState.
 * Registers cleanup functions for transcript flush and session sidecar.
 * Returns the subsystem handles the action body needs post-wiring.
 */
export async function wireSessionSubsystems(
  ctx: InteractiveCtx,
  exitReasonRef: ExitReasonRef,
  pickerAbort: AbortController,
): Promise<SessionSubsystems> {
  const transcript = await initTranscript(() => ctx.stats.model);
  registerCleanup(async () => { await transcript.appendEnded(); });
  ctx.setTranscriptPathGetter?.(() => transcript.path());

  const { saveCurrentSession, isSaved } = makeSessionSaver(ctx, exitReasonRef);
  registerCleanup(async () => {
    if (isSaved()) return;
    try { saveCurrentSession(); } catch { /* session-sidecar best-effort */ }
  });

  const turnState: TurnState = { turnInFlight: false, lastSigintAt: 0 };
  ctx.getInFlight = () => turnState.turnInFlight;

  const { handleSigint, removeListeners } = installSignalHandlers({ ctx, turnState, pickerAbort, exitReasonRef });
  registerCleanup(async () => { removeListeners(); });

  return { transcript, saveCurrentSession, isSaved, turnState, handleSigint, removeListeners };
}

// ---------------------------------------------------------------------------
// Startup banner printing (runs inside measurePreArmAnchorRow callback)
// ---------------------------------------------------------------------------

export interface StartupBannerParams {
  ctx: InteractiveCtx;
  worktreeHandleRef: { current: WorktreeHandle | undefined };
  worktreeCwd: string | undefined;
  bootPruneNotice: string | undefined;
  bootPruneRemovedCount?: number;
}

/**
 * Prints all startup banner content: update notices, welcome banner,
 * boot-prune notice, resume banner, first-run banner, boot warnings.
 * Called as the callback to measurePreArmAnchorRow.
 */
export async function printStartupBanner(params: StartupBannerParams): Promise<void> {
  const { ctx, worktreeHandleRef, worktreeCwd, bootPruneNotice, bootPruneRemovedCount } = params;
  const notices = getAndClearUpdateNotices();
  if (notices !== null) {
    if (notices.pendingMessage !== null) process.stderr.write(notices.pendingMessage);
    if (notices.updateInfo !== null) printUpdateBanner(notices.updateInfo);
  }
  const resumeMeta = ctx.resumeTarget
    ? `Resuming ${ctx.resumeTarget.id} · ${ctx.stats.totalTurns} prior turn${ctx.stats.totalTurns === 1 ? '' : 's'}`
    : undefined;
  console.log(welcomeBanner({ // console-ok
    mode: 'Interactive Mode',
    model: ctx.stats.model,
    version: getVersion(),
    ...(worktreeHandleRef.current !== undefined ? { worktree: worktreeHandleRef.current.branch } : {}),
    cwd: worktreeCwd ?? process.cwd(),
    ...(resumeMeta !== undefined ? { metaLine: resumeMeta } : {}),
    hintLine: startupHintLine(),
  }));
  // Content centering (AFK_CENTER_CONTENT): welcomeBanner handles its own
  // margin; the remaining startup lines need the same margin prepended.
  const { margin: centerPad } = contentBand(getTerminalWidth());
  if (bootPruneNotice !== undefined) console.log(centerPad + palette.dim(`  ${bootPruneNotice}`));

  // Dynamic startup: recall (last session for this cwd) + ambient dashboard.
  const firstRun = isFirstRun();
  const tty = Boolean(process.stdout.isTTY);
  const isResume = ctx.resumeTarget !== undefined;
  const recallLine = renderStartupRecall({
    cwd: worktreeCwd ?? process.cwd(),
    isResume, isTTY: tty, isFirstRun: firstRun,
    currentSessionId: ctx.session.current.sessionId,
  });
  if (recallLine) console.log(centerPad + recallLine); // console-ok
  const dashboardLines = await renderStartupDashboard({
    isTTY: tty, isFirstRun: firstRun,
    bootPruneStaleCount: bootPruneRemovedCount,
  });
  for (const line of dashboardLines) console.log(centerPad + line); // console-ok

  if (ctx.resumeTarget) await printResumeBanner(ctx.stats, ctx.completionWriter);
  printFirstRunBanner({ isTTY: tty, isResume });
  drainBootWarnings(ctx.bootWarnings);
  // Ambient advisories (`advisories.ts`): cooldown-gated, capped at 2 lines so
  // the prompt stays on screen; the shared cache keeps the between-turn drain
  // from repeating a line shown here. AFK_NO_ADVISORIES=1 suppresses.
  if (tty && !firstRun) {
    const advisories = createAdvisoryNotices(() => worktreeCwd ?? process.cwd())(2);
    for (const line of advisories) console.log(centerPad + palette.info(`  ${line}`)); // console-ok
  }
  console.log(); // console-ok
}

// ---------------------------------------------------------------------------
// Early resume validation
// ---------------------------------------------------------------------------

export interface ResumeValidationResult {
  /** true = validation passed (or no resume option given); false = caller must return. */
  ok: boolean;
}

/**
 * Validates --resume / --continue early — before any side effects — so a bad
 * resume id never leaks a partially-created worktree directory.
 * Writes errors to stderr and sets process.exitCode on failure.
 * Calls spinner.fail on failure.
 */
export function validateResumeOption(
  options: { resume?: string; continue?: boolean },
  spinner: { fail: (msg: string) => void },
): ResumeValidationResult {
  if (!options.resume && !options.continue) return { ok: true };
  try {
    const earlyTarget = resolveResumeTarget({ resume: options.resume, continue: options.continue });
    if (earlyTarget && !earlyTarget.stored) {
      spinner.fail('Session not found');
      process.stderr.write(
        `Error: session not found: ${JSON.stringify(options.resume)}\n` +
          `Run \`afk i\` then \`/resume\` to list saved sessions.\n`,
      );
      process.exitCode = 1;
      return { ok: false };
    }
  } catch (err) {
    spinner.fail('Session not found');
    process.stderr.write(
      `Error: ${errorMessage(err)}\n` +
        `Run \`afk i\` then \`/resume\` to list saved sessions.\n`,
    );
    process.exitCode = 1;
    return { ok: false };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Worktree setup-arg resolution
// ---------------------------------------------------------------------------

/**
 * Derives the worktree setup options object from CLI options, env, and config.
 * Returns undefined when neither branchPrefix nor baseRef is set.
 */
export function resolveWorktreeSetupArg(
  branchPrefixOverride: string | undefined,
  worktreeBaseOverride: string | undefined,
): { branchPrefix?: string; baseRef?: string } | undefined {
  const opts: { branchPrefix?: string; baseRef?: string } = {};
  if (branchPrefixOverride !== undefined) opts.branchPrefix = branchPrefixOverride;
  if (worktreeBaseOverride !== undefined) opts.baseRef = worktreeBaseOverride;
  return Object.keys(opts).length > 0 ? opts : undefined;
}

// ---------------------------------------------------------------------------
// Startup session picker invocation (#4692)
// ---------------------------------------------------------------------------

export interface RunStartupPickerParams {
  options: { resume?: string; continue?: boolean };
  /**
   * Spinner instance. Methods are optional so that non-TTY / stub objects
   * (e.g. the ora silent-mode shim in CI) never cause a TypeError when
   * `.stop()` or `.start()` are absent from the returned object.
   */
  spinner: { stop?: () => void; start?: (text: string) => void };
  signal?: AbortSignal;
}

export interface RunStartupPickerResult {
  /**
   * Absolute path of the project directory the user selected, or undefined
   * when the user stayed in the home dir or the picker was skipped.
   * The caller should call `process.chdir(projectCwd)` and pass it as
   * `extras.cwd` to `bootstrapSession`.
   */
  projectCwd?: string;
}

/**
 * Run the startup project picker (home-dir launch) then the session picker,
 * then restart the spinner.
 *
 * Project picker: fires when cwd === homedir() + TTY + not resuming. On
 * selection calls process.chdir() and returns the path as `projectCwd`.
 *
 * Session picker: runs next (now scoped to the chosen project's sessions
 * when a project was selected). If a session is selected, mutates
 * `options.resume` so the existing resume path in `bootstrapSession` picks
 * it up.
 *
 * Extracted from `registerInteractiveCommand` to keep that function within
 * the 200-line AST ceiling (#3478).
 */
export async function maybeRunStartupPicker(
  params: RunStartupPickerParams,
): Promise<RunStartupPickerResult> {
  const { options, spinner, signal } = params;
  if (options.resume || options.continue) return {};
  spinner.stop?.();

  // Project picker — only fires when launched from home directory.
  let projectCwd: string | undefined;
  const projectResult = await runStartupProjectPicker({
    alreadyResuming: false,
    signal: signal ?? new AbortController().signal,
  });
  if (projectResult.selectedPath !== undefined) {
    try {
      process.chdir(projectResult.selectedPath);
      projectCwd = projectResult.selectedPath;
    } catch {
      // chdir failed (permissions, path disappeared) — stay in home dir.
    }
  }

  // Session picker — runs after the project picker so it is scoped to
  // whatever directory is now current (home or the selected project).
  const startupPickerAbort = new AbortController();
  const onSigint = (): void => { startupPickerAbort.abort(); };
  process.once('SIGINT', onSigint);
  const pickerResult = await runStartupSessionPicker({
    alreadyResuming: false,
    signal: startupPickerAbort.signal,
  }).finally(() => { process.removeListener('SIGINT', onSigint); });
  if (pickerResult.selectedId !== undefined) {
    options.resume = pickerResult.selectedId;
    // Validate the selected session still exists (it may have been deleted
    // between the picker rendering and the user pressing Enter).
    const spinnerShim = {
      fail: (msg: string) => {
        spinner.stop?.();
        process.stderr.write(msg + '\n');
      },
    };
    const validation = validateResumeOption({ resume: pickerResult.selectedId }, spinnerShim);
    if (!validation.ok) {
      // Session vanished between picker and resume — fall back to new session.
      options.resume = undefined;
    }
  }

  spinner.start?.('Initializing interactive session...');
  return projectCwd !== undefined ? { projectCwd } : {};
}

