import type { SessionStats } from '../../slash/types.js';
import { tryCredentialSourceForModel } from '../../../agent/auth/credential-source.js';
import { explicitProviderHints } from '../../shared-helpers.js';
import { ContextSampler } from '../../context-sampler.js';
import type { buildAgentSession } from './bootstrap-session-builder.js';

/**
 * Build the {@link ContextSampler} for a REPL session.
 *
 * Contract: do NOT call sampler.refresh() here even for resumed sessions.
 * ProviderRouter.getContextUsage() returns {} until lane() sets `active`
 * (which happens during waitForInitialization()). An early refresh always
 * reads nothing and leaves the footer showing 'ctx ?' on first paint.
 * The post-init refresh in loop-iteration.ts fires after waitForInitialization()
 * resolves and correctly populates the sampler for all session types.
 *
 * The stamp ties each reading to the model and turn it was taken for, so a
 * window sampled before `/model` is never paired with the new model (#5798).
 * The auth signal is the same provenance id the session records at startup;
 * noStoreRead keeps repaints off the keychain, and the memo re-resolves only
 * when `/model` changes the model.
 */
export async function createContextSampler(
  session: ReturnType<typeof buildAgentSession>,
  stats: SessionStats,
  explicitProvider: string | undefined,
): Promise<ContextSampler> {
  let wire: { model: string; subscription: boolean } | undefined;
  return new ContextSampler(session, {
    getStamp: () => ({ model: String(stats.model), turnSeq: stats.turnTokens.length }),
    isSubscriptionWire: (model) => {
      if (wire?.model !== model) {
        const source = tryCredentialSourceForModel(model, explicitProviderHints(explicitProvider), { noStoreRead: true });
        wire = { model, subscription: source === 'openai:chatgpt-oauth' };
      }
      return wire.subscription;
    },
  });
}
