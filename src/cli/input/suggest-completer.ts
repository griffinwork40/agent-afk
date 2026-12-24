/**
 * Shared small-model completer: provider pool + per-model credential resolver
 * behind one `resolveComplete(model, session)` call. Models bound to their own
 * endpoint or credential skip the pool (see ./suggest-target).
 *
 * Extracted from `./suggest` so the ghost-text engine and the live narration
 * line (src/cli/narration/) build their own instance of the SAME completer
 * without sharing state. Each instance memoizes providers and must be closed
 * with `closeAll()`.
 *
 * @module cli/input/suggest-completer
 */

import type { ModelProvider } from '../../agent/provider.js';
import type { ProviderRouteHints } from '../../agent/providers/index.js';
import { routedOneShotWithStop } from '../../agent/providers/shared/one-shot-router.js';
import { resolveBinding } from '../../agent/session/model-slots.js';
import { getEndpointSemaphore, withEndpointSemaphore } from '../../config/endpoint-semaphore.js';
import { createProviderPool } from './suggest-provider.js';
import { createSuggestCredentialResolver, type ResolveCredentialFn } from './suggest-credential.js';
import { resolveBoundTarget, sideCallHints, type BoundTarget, type SideCallSession } from './suggest-target.js';
import type { CompleteFn } from './suggest-types.js';

export interface SmallModelCompleterOptions {
  /** Injected completer (tests): returned verbatim for every model. */
  completeFn?: CompleteFn;
  resolveProviderFn?: (
    model: string | undefined,
    hints: ProviderRouteHints | undefined,
  ) => ModelProvider;
  resolveCredentialFn?: ResolveCredentialFn;
}

export interface SmallModelCompleter {
  /**
   * The completion function for `model`, or null when its provider cannot
   * complete. Throws when `model` is an unconfigured slot.
   */
  resolveComplete(model: string, session: SideCallSession): CompleteFn | null;
  /** Close every memoized provider. Best-effort; never throws. */
  closeAll(): void;
}

const LABEL = { tag: '[afk/side-call]', purpose: 'a REPL side call' };

/** One call to a bound target, held to the slot's endpoint concurrency cap. */
function completeBound({ maxConcurrency, ...target }: BoundTarget): CompleteFn {
  return ({ system, user, maxTokens, signal }) => withEndpointSemaphore(
    getEndpointSemaphore(target.binding.baseUrl, maxConcurrency),
    () => routedOneShotWithStop({ ...target, system, user, maxTokens, signal, label: LABEL }),
    signal,
  );
}

export function createSmallModelCompleter(opts: SmallModelCompleterOptions = {}): SmallModelCompleter {
  const providers = createProviderPool(opts.resolveProviderFn);
  const credentials = createSuggestCredentialResolver(opts.resolveCredentialFn);

  function resolveComplete(model: string, session: SideCallSession): CompleteFn | null {
    if (opts.completeFn) return opts.completeFn;
    const bound = resolveBoundTarget(model, session);
    if (bound !== null) return completeBound(bound);
    const hints = sideCallHints(model, session);
    const provider = providers.resolve(model, hints);
    // Prefer the stop-reason variant so a reply cut at maxTokens is detectable
    // (see ./suggest-reply); fall back to the text-only complete().
    const complete = typeof provider.completeWithStop === 'function'
      ? provider.completeWithStop.bind(provider)
      : typeof provider.complete === 'function' ? provider.complete.bind(provider) : null;
    if (complete === null) return null;
    // Invariant: the credential is resolved for the SMALL model's provider,
    // never borrowed from the session (see ./suggest-credential). cred carries
    // both apiKey and forceChatgptOAuth when the binding provider is
    // 'chatgpt-oauth', so the Responses wire is selected.
    const cred = credentials.resolve(model, hints);
    // Send the slot's concrete id: OpenAI-compatible endpoints get it verbatim.
    const id = resolveBinding(model).id;
    return (req) => complete({ ...req, model: id, ...cred });
  }

  return { resolveComplete, closeAll: () => providers.closeAll() };
}
