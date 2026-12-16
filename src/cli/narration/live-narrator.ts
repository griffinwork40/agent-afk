/**
 * Live narration line: a per-REPL narrator that periodically asks a small
 * model to summarize what the agent is doing in one short line.
 *
 * Lifecycle per turn: `beginTurn(userText)`, `observe(event)` for each stream
 * event, `endTurn()` in the turn's finally. `current()` is the pull accessor
 * the spinner reads every frame; it returns undefined when disabled, between
 * turns, or once a narration has gone stale.
 *
 * Invariant: never throws, and when `enabled()` is false it makes zero model
 * calls and never constructs a provider (the completer is built lazily on the
 * first call). Late replies are dropped by a monotonic call id, the same
 * newest-wins guard `suggest-prompt-state.ts` uses.
 *
 * @module cli/narration/live-narrator
 */

import type { OutputEvent } from '../../agent/types.js';
import { createSmallModelCompleter, type SmallModelCompleter } from '../input/suggest-completer.js';
import { normalizeReply } from '../input/suggest-reply.js';
import { pickModel } from '../input/suggest-provider.js';
import type { CompleteFn } from '../input/suggest-types.js';
import {
  appendAssistant, buildNarrationUser, emptyEvidence, markToolResult, pushTool,
  validateNarration, NARRATE_SYSTEM_PROMPT, type NarrationEvidence,
} from './narration-context.js';
import {
  isNarrationFresh, shouldNarrate, NARRATE_MAX_TOKENS, NARRATE_TIMEOUT_MS, NARRATE_TTL_MS,
} from './narration-policy.js';

export interface LiveNarratorOptions {
  /** Live toggle; read on every turn start. */
  enabled: () => boolean;
  /** Session model + endpoint, read at call time so /model swaps apply. */
  getModel: () => { model: string; baseUrl?: string | undefined };
  /** Injected completer (tests). Defaults to a lazily built small-model completer. */
  completeFn?: CompleteFn;
  /** Injected completer factory (tests). */
  createCompleter?: () => SmallModelCompleter;
  /** Clock (tests). */
  now?: () => number;
  /** Push sink for title/presence: a fresh line, or undefined when cleared/expired. */
  onNarration?: (text: string | undefined) => void;
  /** Diagnostic sink for failed calls (not aborts). */
  onError?: (err: unknown) => void;
}

export interface LiveNarrator {
  beginTurn(userText: string): void;
  observe(event: OutputEvent): void;
  endTurn(): void;
  current(): string | undefined;
  dispose(): void;
}

export function createLiveNarrator(opts: LiveNarratorOptions): LiveNarrator {
  const now = opts.now ?? Date.now;
  let completer: SmallModelCompleter | null = null;
  let active = false;
  let evidence: NarrationEvidence = emptyEvidence();
  let turnStartedAt: number | undefined;
  let lastCallAt: number | undefined;
  let calls = 0;
  let controller: AbortController | null = null;
  let currentId = 0;
  let line: { text: string; at: number } | null = null;
  let expiry: ReturnType<typeof setTimeout> | null = null;

  function emit(text: string | undefined): void {
    try { opts.onNarration?.(text); } catch { /* observability only */ }
  }

  function clearExpiry(): void {
    if (expiry !== null) { clearTimeout(expiry); expiry = null; }
  }

  function publish(text: string): void {
    line = { text, at: now() };
    clearExpiry();
    expiry = setTimeout(() => { expiry = null; line = null; emit(undefined); }, NARRATE_TTL_MS);
    expiry.unref?.();
    emit(text);
  }

  function resolve(model: string, baseUrl: string | undefined): CompleteFn | null {
    if (opts.completeFn) return opts.completeFn;
    completer ??= opts.createCompleter ? opts.createCompleter() : createSmallModelCompleter();
    return completer.resolveComplete(model, baseUrl);
  }

  async function fire(): Promise<void> {
    const id = ++currentId;
    calls++;
    lastCallAt = now();
    const ctl = new AbortController();
    controller = ctl;
    const timer = setTimeout(() => ctl.abort(), NARRATE_TIMEOUT_MS);
    timer.unref?.();
    // Invariant: the completion races the abort signal, as in
    // suggest-tier2.ts, so a provider that ignores the signal cannot hold the
    // in-flight slot for the rest of the turn. On abort the request id is
    // invalidated, so a late success never publishes.
    const aborted = new Promise<{ ok: false }>((res) => {
      ctl.signal.addEventListener('abort', () => res({ ok: false }), { once: true });
    });
    try {
      const { model: sessionModel, baseUrl } = opts.getModel();
      const model = pickModel({ model: sessionModel });
      const complete = resolve(model, baseUrl);
      if (complete === null) return;
      const raced = await Promise.race([
        complete({
          system: NARRATE_SYSTEM_PROMPT,
          user: buildNarrationUser(evidence),
          model,
          maxTokens: NARRATE_MAX_TOKENS,
          signal: ctl.signal,
          ...(baseUrl ? { baseUrl } : {}),
        }).then((raw) => ({ ok: true as const, raw })),
        aborted,
      ]);
      if (!raced.ok) {
        if (id === currentId) currentId++;
        return;
      }
      if (id !== currentId || !active) return;
      const text = validateNarration(normalizeReply(raced.raw).text);
      if (text !== undefined) publish(text);
    } catch (err) {
      if (!ctl.signal.aborted) {
        try { opts.onError?.(err); } catch { /* ignore */ }
      }
    } finally {
      clearTimeout(timer);
      if (controller === ctl) controller = null;
    }
  }

  function stopTurn(): void {
    currentId++;
    controller?.abort();
    controller = null;
    clearExpiry();
    const had = line !== null;
    line = null;
    active = false;
    turnStartedAt = undefined;
    if (had) emit(undefined);
  }

  return {
    beginTurn(userText) {
      stopTurn();
      if (!safeEnabled(opts.enabled)) return;
      active = true;
      evidence = emptyEvidence(userText);
      turnStartedAt = now();
    },
    observe(event) {
      if (!active || event.type !== 'chunk') return;
      try {
        const c = event.chunk;
        if (c.type === 'content') appendAssistant(evidence, c.content);
        else if (c.type === 'tool_use_detail' && c.pending !== true) {
          pushTool(evidence, { id: c.toolUseId, name: c.toolName, input: c.toolInputRaw ?? c.toolInput });
        } else if (c.type === 'tool_result') {
          markToolResult(evidence, c.toolUseId, c.isError === true);
          if (shouldNarrate({ now: now(), turnStartedAt, lastCallAt, inFlight: controller !== null, callsThisSession: calls })) {
            void fire();
          }
        }
      } catch { /* narration is best-effort */ }
    },
    endTurn: stopTurn,
    current() {
      if (!active || line === null) return undefined;
      return isNarrationFresh(line.at, now()) ? line.text : undefined;
    },
    dispose() {
      stopTurn();
      completer?.closeAll();
      completer = null;
    },
  };
}

function safeEnabled(fn: () => boolean): boolean {
  try { return fn(); } catch { return false; }
}
