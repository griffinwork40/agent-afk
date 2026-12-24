/**
 * Contract: live narration line, a per-REPL narrator that periodically asks a small
 * model to summarize what the agent is doing in one short line.
 *
 * Lifecycle per turn: `beginTurn(userText)`, `observe(event)` for each stream
 * event, `endTurn()` in the turn's finally. `current()` is the pull accessor
 * the spinner reads every frame; it returns undefined when disabled, between
 * turns, or once a narration has gone stale.
 *
 * Triggers are turn start, tool start (final `tool_use_detail`) and
 * `tool_result`; each consults the pure policy in narration-policy.ts. A
 * trigger held back by the minimum-turn or minimum-interval gate arms ONE
 * unref'd trailing timer for the earliest allowed moment, cleared at turn
 * end. Freshness follows the tool-evidence version, not the wall clock.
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
import type { SideCallSession } from '../input/suggest-target.js';
import type { CompleteFn } from '../input/suggest-types.js';
import {
  appendAssistant, buildNarrationUser, emptyEvidence, markToolResult, pushTool,
  validateNarration, NARRATE_SYSTEM_PROMPT, type NarrationEvidence,
} from './narration-context.js';
import {
  decideNarration, isNarrationFresh, NARRATE_GRACE_MS, NARRATE_MAX_TOKENS, NARRATE_TIMEOUT_MS,
} from './narration-policy.js';

export interface LiveNarratorOptions {
  /** Live toggle; read on every turn start. */
  enabled: () => boolean;
  /** Session model + endpoint, read at call time so /model swaps apply. */
  getModel: () => SideCallSession;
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
  /** Per-turn tool evidence version: bumped on tool start and tool result. */
  let version = 0;
  /** Evidence version the last call this turn was built from. */
  let lastCallVersion: number | undefined;
  /** The shown line, the version it describes, and when that version was superseded. */
  let line: { text: string; version: number; supersededAt: number | undefined } | null = null;
  let expiry: ReturnType<typeof setTimeout> | null = null;
  let trailing: ReturnType<typeof setTimeout> | null = null;

  function emit(text: string | undefined): void {
    try { opts.onNarration?.(text); } catch { /* observability only */ }
  }

  function clearExpiry(): void {
    if (expiry !== null) { clearTimeout(expiry); expiry = null; }
  }

  function clearTrailing(): void {
    if (trailing !== null) { clearTimeout(trailing); trailing = null; }
  }

  /** Start the grace period once the evidence has moved past the shown line. */
  function markSuperseded(): void {
    if (line === null || line.supersededAt !== undefined || line.version === version) return;
    line.supersededAt = now();
    clearExpiry();
    expiry = setTimeout(() => { expiry = null; line = null; emit(undefined); }, NARRATE_GRACE_MS);
    expiry.unref?.();
  }

  function publish(text: string, builtFrom: number): void {
    clearExpiry();
    line = { text, version: builtFrom, supersededAt: undefined };
    markSuperseded();
    emit(text);
  }

  /** Consult the policy: fire now, arm the single trailing timer, or skip. */
  function consider(): void {
    const decision = decideNarration({
      now: now(), turnStartedAt, lastCallAt, inFlight: controller !== null,
      callsThisSession: calls, evidenceVersion: version, lastCallVersion,
    });
    if (decision.kind === 'fire') { clearTrailing(); void fire(); return; }
    if (decision.kind !== 'wait' || trailing !== null) return;
    trailing = setTimeout(() => {
      trailing = null;
      if (active) { try { consider(); } catch { /* best-effort */ } }
    }, Math.max(0, decision.until - now()));
    trailing.unref?.();
  }

  function bump(): void {
    version++;
    markSuperseded();
    consider();
  }

  function resolve(model: string, session: SideCallSession): CompleteFn | null {
    if (opts.completeFn) return opts.completeFn;
    completer ??= opts.createCompleter ? opts.createCompleter() : createSmallModelCompleter();
    return completer.resolveComplete(model, session);
  }

  async function fire(): Promise<void> {
    const id = ++currentId;
    const builtFrom = version;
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
      lastCallVersion = builtFrom;
      const session = opts.getModel();
      const model = pickModel(session);
      const complete = resolve(model, session);
      if (complete === null) return;
      calls++;
      lastCallAt = now();
      const raced = await Promise.race([
        complete({
          system: NARRATE_SYSTEM_PROMPT,
          user: buildNarrationUser(evidence),
          model,
          maxTokens: NARRATE_MAX_TOKENS,
          signal: ctl.signal,
          ...(session.baseUrl ? { baseUrl: session.baseUrl } : {}),
        }).then((raw) => ({ ok: true as const, raw })),
        aborted,
      ]);
      if (!raced.ok) {
        if (id === currentId) currentId++;
        return;
      }
      if (id !== currentId || !active) return;
      const text = validateNarration(normalizeReply(raced.raw).text);
      if (text !== undefined) publish(text, builtFrom);
    } catch (err) {
      if (!ctl.signal.aborted) {
        try { opts.onError?.(err); } catch { /* ignore */ }
      }
    } finally {
      clearTimeout(timer);
      if (controller === ctl) controller = null;
      // Evidence that moved while this call was out still deserves a line.
      if (active) { try { consider(); } catch { /* best-effort */ } }
    }
  }

  function stopTurn(): void {
    currentId++;
    controller?.abort();
    controller = null;
    clearExpiry();
    clearTrailing();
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
      version = 0;
      lastCallVersion = undefined;
      try { consider(); } catch { /* best-effort */ }
    },
    observe(event) {
      if (!active || event.type !== 'chunk') return;
      try {
        const c = event.chunk;
        if (c.type === 'content') appendAssistant(evidence, c.content);
        else if (c.type === 'tool_use_detail' && c.pending !== true) {
          pushTool(evidence, { id: c.toolUseId, name: c.toolName, input: c.toolInputRaw ?? c.toolInput });
          bump();
        } else if (c.type === 'tool_result') {
          markToolResult(evidence, c.toolUseId, c.isError === true);
          bump();
        }
      } catch { /* narration is best-effort */ }
    },
    endTurn: stopTurn,
    current() {
      if (!active || line === null) return undefined;
      return isNarrationFresh(line.supersededAt, now()) ? line.text : undefined;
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
