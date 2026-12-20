/**
 * Prompt relay: mirrors the REPL's pending human prompt (elicitation) to
 * attach clients and lets them answer it as a second keyboard.
 *
 * Contract: {@link PromptRelay.wrap} wraps the REPL's elicitation handler.
 * Each call mints a fresh prompt id, announces it, and races the terminal
 * handler against a remote {@link PromptRelay.answer}. First answer wins:
 *   - terminal wins: the remote side gets `prompt_end` (by 'terminal');
 *   - remote wins: the terminal handler's signal is aborted (every picker /
 *     text overlay resolves null on abort) and `wakeReadLine` resolves any
 *     compositor readLine fallback, then the relay waits (bounded) for the
 *     terminal handler to finish its cleanup (resumeInput) before returning,
 *     so the next prompt never overlaps a half-torn-down picker;
 *   - the turn's own signal aborts: `prompt_end` (by 'abort').
 * An answer for any id other than the live one is refused, never applied.
 *
 * @module cli/commands/interactive/prompt-relay
 */

import { randomUUID } from 'node:crypto';
import type { ElicitationHandler } from '../../../agent/elicitation-router.js';
import type { ElicitationResult } from '../../../agent/types/sdk-types.js';
import type { AttachPrompt, AttachPromptEndReason } from '../../../agent/attach/protocol.js';
import { debugLog } from '../../../utils/debug.js';

export interface PromptRelayListener {
  onPrompt(prompt: AttachPrompt, sessionId: string | undefined): void;
  onPromptEnd(id: string, by: AttachPromptEndReason): void;
}

export interface PromptRelayOptions {
  /** Resolve an in-flight compositor readLine (readline-style fallbacks). */
  wakeReadLine?: () => void;
  /** Max wait for the terminal handler to finish after a remote win. Default 1000 ms. */
  cleanupWaitMs?: number;
}

interface Live {
  prompt: AttachPrompt;
  /** Session the prompt was raised for (router `sessionId`), when known. */
  sessionId: string | undefined;
  settle: (result: ElicitationResult) => void;
}

export type PromptAnswerOutcome = { ok: true } | { error: 'unknown_prompt' };

export class PromptRelay {
  private live: Live | undefined;
  private readonly listeners = new Set<PromptRelayListener>();

  constructor(private readonly opts: PromptRelayOptions = {}) {}

  /** The prompt the terminal is waiting on right now, if any. */
  current(): AttachPrompt | undefined {
    return this.live?.prompt;
  }

  /** Session the live prompt belongs to (undefined when none or unknown). */
  currentSessionId(): string | undefined {
    return this.live?.sessionId;
  }

  subscribe(listener: PromptRelayListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Answer the live prompt from an attach client. Refuses stale / unknown ids. */
  answer(promptId: string, response: ElicitationResult): PromptAnswerOutcome {
    const live = this.live;
    if (!live || live.prompt.id !== promptId) return { error: 'unknown_prompt' };
    live.settle(response);
    return { ok: true };
  }

  wrap(base: ElicitationHandler): ElicitationHandler {
    return (request, options) => this.run(base, request, options);
  }

  private async run(
    base: ElicitationHandler,
    request: Parameters<ElicitationHandler>[0],
    options: Parameters<ElicitationHandler>[1],
  ): Promise<ElicitationResult> {
    const outer = options.signal;
    const local = new AbortController();
    let settleAbort!: (result: ElicitationResult) => void;
    const aborted = new Promise<ElicitationResult>((resolve) => { settleAbort = resolve; });
    // Turn abort settles the relay even if the terminal handler never observes
    // its signal (the router declines on abort regardless; see elicitation-router.ts).
    const onOuterAbort = (): void => { local.abort(); settleAbort({ action: 'decline' }); };
    if (outer.aborted) onOuterAbort();
    else outer.addEventListener('abort', onOuterAbort, { once: true });

    let settleRemote!: (result: ElicitationResult) => void;
    const remote = new Promise<ElicitationResult>((resolve) => { settleRemote = resolve; });
    const prompt: AttachPrompt = { id: `rp_${randomUUID()}`, request, createdAt: new Date().toISOString() };
    let remoteWon = false;
    this.live = {
      prompt,
      sessionId: options.sessionId,
      settle: (result) => {
        if (this.live?.prompt.id !== prompt.id) return;
        remoteWon = true;
        this.live = undefined;
        settleRemote(result);
      },
    };
    this.emit((l) => l.onPrompt(prompt, options.sessionId));

    const terminal = Promise.resolve()
      .then(() => base(request, { ...options, signal: local.signal }))
      .catch((): ElicitationResult => ({ action: 'cancel' }));
    try {
      const winner = await Promise.race([
        terminal.then((r) => ({ from: 'terminal' as const, r })),
        remote.then((r) => ({ from: 'remote' as const, r })),
        aborted.then((r) => ({ from: 'abort' as const, r })),
      ]);
      if (winner.from !== 'terminal') {
        await this.dismissTerminal(local, terminal);
        await this.waitBounded(terminal);
      }
      return winner.r;
    } finally {
      outer.removeEventListener('abort', onOuterAbort);
      if (this.live?.prompt.id === prompt.id) this.live = undefined;
      const by: AttachPromptEndReason = remoteWon ? 'remote' : outer.aborted ? 'abort' : 'terminal';
      this.emit((l) => l.onPromptEnd(prompt.id, by));
    }
  }

  /**
   * Close every terminal renderer. Pickers and text overlays resolve null on
   * the signal; a compositor readLine fallback (form fields, URL consent,
   * numbered prompts) ignores signals, so when the handler is still pending
   * one macrotask after the abort it is woken with an empty line.
   */
  private async dismissTerminal(local: AbortController, terminal: Promise<unknown>): Promise<void> {
    local.abort();
    let settled = false;
    void terminal.then(() => { settled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (settled) return;
    try { this.opts.wakeReadLine?.(); } catch (err) { debugLog(`[prompt-relay] wake failed: ${String(err)}`); }
  }

  private async waitBounded(p: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.opts.cleanupWaitMs ?? 1000);
      timer.unref?.();
    });
    await Promise.race([p.then(() => undefined), cap]);
    clearTimeout(timer);
  }

  private emit(fn: (l: PromptRelayListener) => void): void {
    for (const l of this.listeners) {
      try { fn(l); } catch { /* best-effort */ }
    }
  }
}
