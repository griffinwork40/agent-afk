/**
 * Ctrl+B background-promotion handlers for the interactive turn.
 *
 * One press moves ONE logical unit, chosen by the foreground resolver
 * (`foreground-target.ts`): agent before Compose, oldest registration within a
 * kind. Compose is one DAG — its nodes are never promoted independently. Bash
 * and all other tools are ineligible (explicit `run_in_background` Bash is the
 * sanctioned way to background a shell command). No eligible target → no-op.
 *
 * The bulk `promoteActiveForeground()` / `detachAll()` primitives are kept for
 * their own contracts but are deliberately NOT used by the shortcut.
 *
 * @module cli/commands/interactive/turn-handler.bg-promotion
 */

import type { TurnHandles, CompletionWriter } from './shared.js';
import { promoteWithQueuedFlush, previewOneLine, type QueuedFlushCompositor, type QueuedFlushControl } from './queued-flush.js';
import { resolveForegroundTarget, type ForegroundAgentSource, type ForegroundTargetSources } from './foreground-target.js';
import { palette } from '../../palette.js';

export interface SubagentPromotionContext {
  h: TurnHandles;
  borrowedCompositor: QueuedFlushCompositor | null;
  completionWriter: CompletionWriter | undefined;
}

/** Resolver sources for this turn's handles (shared by Ctrl+B and the hint). */
export function foregroundSources(h: TurnHandles): ForegroundTargetSources {
  return { subagentControl: h.subagentControl, detachRegistry: h.detachRegistry };
}

/** Adapt a single targeted promotion onto the queued-flush claim/drain path. */
function singleTargetControl(src: ForegroundAgentSource, id: string): QueuedFlushControl {
  return {
    hasPromotableForeground: () => true,
    promoteActiveForeground: async (note) => {
      const job = await src.promoteForeground(id, note);
      return job === null ? [] : [job];
    },
  };
}

/**
 * Creates the per-turn Ctrl+B handler. Returns a zero-argument function
 * suitable for wiring into the compositor's `onBackground` slot.
 */
export function makeHandleBackgroundKey(ctx: SubagentPromotionContext): () => void {
  return (): void => {
    const { h, borrowedCompositor, completionWriter } = ctx;
    const write = (completionWriter ?? { fn: console.log }).fn;
    const target = resolveForegroundTarget(foregroundSources(h));
    if (target === undefined) return;

    if (target.kind === 'agent' && h.subagentControl) {
      // Retains the queued-message claim → confirm → drain path. Success is
      // announced only for a job the registry actually adopted.
      void promoteWithQueuedFlush(singleTargetControl(h.subagentControl, target.id), borrowedCompositor, h.onQueuedUserMessage)
        .then(({ jobs, flushedText, flushedPreview }) => {
          for (const job of jobs) { write(palette.dim(`  → subagent backgrounded as ${job.jobId}: ${job.label}`)); }
          if (jobs.some((j) => j.sharesWorktree)) write(palette.warning('⚠ Background child is writing to your worktree — edits may conflict until it finishes'));
          if (flushedText !== undefined) {
            write(palette.dim(`  → queued message sent to this turn: ${previewOneLine(flushedPreview ?? flushedText)}`));
          }
        })
        .catch(() => { /* best-effort UI note; promotion itself already happened */ });
      return;
    }

    if (target.kind === 'compose' && h.detachRegistry?.detach(target.id, 'compose') === true) {
      write(palette.dim('  → compose detached; result will be delivered with the next user message'));
    }
  };
}

/**
 * Installs the per-turn Ctrl+B handler on the surface's persistent compositor.
 * The surface's armCompositor closure dereferences this ref on every Ctrl+B press.
 * Cleared in finally so Ctrl+B between turns is a no-op.
 * Only installed when at least one of the promotion seams is available.
 */
export function installSubagentPromotion(ctx: SubagentPromotionContext): void {
  const { h } = ctx;
  if (h.setBackgroundHandler && (h.subagentControl || h.detachRegistry)) {
    h.setBackgroundHandler(makeHandleBackgroundKey(ctx));
  }
}
