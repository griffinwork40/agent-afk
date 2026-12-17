/**
 * Shared small-model completer: provider pool + per-model credential resolver
 * behind one `resolveComplete(model, baseUrl)` call.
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
import { createProviderPool } from './suggest-provider.js';
import { createSuggestCredentialResolver, type ResolveCredentialFn } from './suggest-credential.js';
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
  /** The completion function for `model`, or null when its provider cannot complete. */
  resolveComplete(model: string, baseUrl: string | undefined): CompleteFn | null;
  /** Close every memoized provider. Best-effort; never throws. */
  closeAll(): void;
}

export function createSmallModelCompleter(opts: SmallModelCompleterOptions = {}): SmallModelCompleter {
  const providers = createProviderPool(opts.resolveProviderFn);
  const credentials = createSuggestCredentialResolver(opts.resolveCredentialFn);

  function resolveComplete(model: string, baseUrl: string | undefined): CompleteFn | null {
    if (opts.completeFn) return opts.completeFn;
    const hints: ProviderRouteHints | undefined = baseUrl ? { openaiBaseUrl: baseUrl } : undefined;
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
    return (req) => complete(cred !== undefined ? { ...req, ...cred } : req);
  }

  return { resolveComplete, closeAll: () => providers.closeAll() };
}
