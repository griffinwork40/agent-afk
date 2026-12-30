/**
 * Shared small-model completer behind one `resolveComplete(model, session)`
 * call, used by the ghost-text engine and the live narration line
 * (src/cli/narration/). Each builds its own instance.
 *
 * All routing lives in ./suggest-target; this module only sends the call
 * through the stateless one-shot router.
 *
 * @module cli/input/suggest-completer
 */

import { loadAnthropicCredential } from '../../agent/auth/credential-resolver.js';
import { routedOneShotWithStop } from '../../agent/providers/shared/one-shot-router.js';
import { getEndpointSemaphore } from '../../config/endpoint-semaphore.js';
import { resolveSideCall, type SideCallSession } from './suggest-target.js';
import type { CompleteFn } from './suggest-types.js';

export interface SmallModelCompleter {
  /**
   * The completion function for `model`, or null when it cannot complete.
   * Throws when no safe call exists (see ./suggest-target).
   */
  resolveComplete(model: string, session: SideCallSession): CompleteFn | null;
}

const LABEL = { tag: '[afk/side-call]', purpose: 'a REPL side call' };

/** @param completeFn Injected completer (tests): returned for every model. */
export function createSmallModelCompleter(completeFn?: CompleteFn): SmallModelCompleter {
  // Read once per instance: this can read the OS keychain, which must not run
  // per keystroke. Only calls to api.anthropic.com ever ask for it.
  let ambient: { key: string | undefined } | undefined;
  const anthropicKey = (): string | undefined => (ambient ??= { key: loadAnthropicCredential() }).key;

  return {
    resolveComplete(model, session) {
      if (completeFn) return completeFn;
      const { maxConcurrency, ...target } = resolveSideCall(model, session, anthropicKey);
      return async ({ system, user, maxTokens, signal }) => {
        // Invariant: never queue. A waiting side call would take the slot
        // between two rounds of the main turn and delay it.
        const slot = getEndpointSemaphore(target.binding.baseUrl, maxConcurrency);
        if (slot !== null && !slot.tryAcquire()) throw new Error('side call skipped: endpoint at capacity');
        try {
          return await routedOneShotWithStop({ ...target, system, user, maxTokens, signal, label: LABEL, quiet: true });
        } finally {
          slot?.release();
        }
      };
    },
  };
}
