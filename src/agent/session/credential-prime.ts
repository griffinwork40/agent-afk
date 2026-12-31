/**
 * Session-start priming of the Claude Code login credential tier.
 *
 * Contract: CLI surfaces await `preloadClaudeKeychainOAuth` before a session
 * exists, so an expired stored access token is refreshed (and written back)
 * before the synchronous credential read at query time. A library session
 * built with `new AgentSession(...)` or `query()` has no such entry point; the
 * `ProviderRouter` awaits {@link primeSessionCredential} immediately before it
 * builds an inner provider, which is the first point where the session is
 * already asynchronous and before any provider request.
 *
 * The prime is skipped, with no credential store or network I/O, whenever the
 * stored login is not the credential the inner will use: a forked subagent
 * (inherits the parent's key), an explicit `config.apiKey`, a non-Anthropic
 * model, a local / `baseUrl` endpoint, a model slot carrying its own key or
 * endpoint, or an env credential (checked inside `preloadClaudeKeychainOAuth`).
 *
 * Concurrent primes and 401 retries share one in-flight refresh (see
 * `refreshClaudeCodeOauthTokenWithStatus`), so refresh-token rotation is never
 * raced; a stored token that is still valid causes no network request.
 *
 * @module agent/session/credential-prime
 */

import { providerForModel } from '../providers/index.js';
import { preloadClaudeKeychainOAuth } from '../auth/credential-resolver.js';
import { applySlotCredentials, preSlotCredentials, type SlotCredentialTarget } from './slot-credentials.js';
import type { AgentConfig } from '../types/config-types.js';
import type { ClaudeLoginRefreshResult } from '../auth/claude-login-status.js';

// Symbol property for the session-scoped prime result. Stored directly on the
// AgentConfig so it survives the `{ ...baseConfig }` shallow copy that
// ProviderRouter.resolveInner() creates — a WeakMap keyed by object identity
// would miss on the copy and fall back to the process-global.
const PRIME_RESULT: unique symbol = Symbol('primeLoginResult');

/** Augment AgentConfig with the symbol property (module-private). */
type ConfigWithPrime = AgentConfig & { [PRIME_RESULT]?: ClaudeLoginRefreshResult };

/**
 * The result of the most recent {@link primeSessionCredential} call for
 * `config`, or `undefined` if the prime was skipped or not yet run. Never
 * touches the credential store; purely a session-local memo.
 *
 * Works on both the original config AND shallow copies (e.g. the innerConfig
 * created by `ProviderRouter.resolveInner`) because the result is stored as a
 * Symbol own-property that spread copies along with the rest.
 */
export function getSessionPrimeLoginResult(
  config: AgentConfig,
): ClaudeLoginRefreshResult | undefined {
  return (config as ConfigWithPrime)[PRIME_RESULT];
}

/** Whether a session inner built for `model` would read the stored login. */
export function sessionNeedsStoredLogin(config: AgentConfig, model: string | undefined): boolean {
  if (config.isSubagentFork === true) return false;
  // Mirrors ProviderRouter.resolveInner: a switch starts from the pre-slot values.
  const base = preSlotCredentials(config);
  if (base.baseUrl !== undefined && base.baseUrl.length > 0) return false;
  const startupModel = typeof config.model === 'string' ? config.model : undefined;
  const effective = model ?? startupModel;
  if (effective === undefined) return false;
  if (providerForModel(effective) !== 'anthropic') return false;
  // As in ProviderRouter.resolveInner, the session's key is used only for the
  // family it was resolved for, so it rules the stored login out only when
  // the session started on the Anthropic family.
  const hasKey = base.apiKey !== undefined && base.apiKey.length > 0;
  if (hasKey && providerForModel(startupModel) === 'anthropic') return false;
  // A model slot may carry its own key or endpoint; then the stored login is
  // not the credential in play. Scratch target: never mutate the session config.
  const probe: SlotCredentialTarget = { model: effective };
  applySlotCredentials(probe);
  if (probe.apiKey !== undefined || probe.baseUrl !== undefined) return false;
  return true;
}

/**
 * Refresh the stored login before the first provider request when the session
 * depends on it. Never throws; a failure leaves the store untouched and the
 * provider reports the recorded login status in its "no credential" error.
 *
 * Stores the refresh result as a module-private Symbol own-property
 * (`PRIME_RESULT`) on the `config` object. Unlike a WeakMap keyed by object
 * identity, this survives shallow copies (e.g. ProviderRouter's
 * `innerConfig = { ...this.baseConfig }`). The provider reads it back via
 * `getSessionPrimeLoginResult` to build a diagnostic error from THIS session's
 * own prime rather than from the process-global `lastClaudeLoginStatus()`
 * (which is overwritten by every other session's refresh in a multi-session
 * process).
 */
export async function primeSessionCredential(config: AgentConfig, model: string | undefined): Promise<void> {
  if (!sessionNeedsStoredLogin(config, model)) return;
  try {
    const result = await preloadClaudeKeychainOAuth('anthropic');
    if (result !== undefined) (config as ConfigWithPrime)[PRIME_RESULT] = result;
  } catch {
    /* preload never throws; defensive so priming can never break a session */
  }
}
