import { providerForModel, type ProviderId } from '../providers/index.js';

/**
 * True iff `key` is an Anthropic-shaped credential — an API key
 * (`sk-ant-api…`) or a Claude Code OAuth token (`sk-ant-oat…`). Both share the
 * `sk-ant-` prefix. Used to gate the fork-time parent-credential fallback so an
 * OpenAI-shaped parent credential never reaches an Anthropic child.
 */
export function isAnthropicCredential(key: string | undefined): key is string {
  return typeof key === 'string' && key.startsWith('sk-ant-');
}

/**
 * Contract: resolve the effective credential for a dispatched child
 * (`agent` / `skill` fork), applying a fork-time fallback to the parent's
 * bootstrap-captured credential.
 *
 * Per-model resolution (PR #640) is primary: `resolved` is keyed to the
 * child's own provider, which preserves the cross-provider anti-leak
 * invariant. But for Anthropic children that resolver routes through the
 * *sync* keychain reader (`loadClaudeCodeOauthToken`), which returns
 * `undefined` the instant the Claude Code OAuth token is past `expiresAt` —
 * with no refresh attempt. That starves the child at the provider pre-flight
 * (`AnthropicDirectProvider: requires config.apiKey`) even though the parent,
 * holding a bootstrap-captured token, keeps working via its request-time 401
 * refresher (`anthropic-direct/index.ts`).
 *
 * Fallback: when `resolved` is empty for a *same-provider* (Anthropic) child,
 * reuse `parentApiKey` IFF it is Anthropic-shaped. The child then has a token
 * to attempt with, and its own 401 refresher self-heals — instead of dying
 * before any request. This restores the pre-#640 token-inheritance safety net
 * for the keychain-auth path without re-introducing the cross-provider leak
 * #640 fixed:
 *
 *   - non-empty `resolved`  → returned unchanged (no fallback needed).
 *   - non-Anthropic child   → returns `resolved` unchanged (never inherits an
 *     Anthropic parent credential; covers openai-compatible, xai, xai-oauth).
 *     #6097: grok-* routes to 'xai', not 'openai-compatible', so a guard
 *     limited to openai-compatible was insufficient.
 *   - Anthropic parent cred → forwarded only when Anthropic-shaped, else the
 *     child is left credential-less (correct: no Anthropic credential exists).
 */
export function applyParentCredentialFallback(args: {
  childModel: string;
  resolved: string | undefined;
  parentApiKey: string | undefined;
}): string | undefined {
  const { childModel, resolved, parentApiKey } = args;
  if (resolved !== undefined && resolved.length > 0) return resolved;
  // Fallback is ONLY for Anthropic children: forward the parent's sk-ant-…
  // token so an expired-keychain child can still bootstrap its own 401
  // refresher. All other providers (openai-compatible, xai, xai-oauth) must
  // resolve their own credentials — an Anthropic key sent to those endpoints
  // causes a 401 at best and a credential leak at worst (#6097: grok-4.5
  // routes to 'xai', not 'openai-compatible', so the former openai-compatible
  // guard was insufficient).
  if (providerForModel(childModel) !== 'anthropic') return resolved;
  return isAnthropicCredential(parentApiKey) ? parentApiKey : resolved;
}

/**
 * Contract: resolve the effective `apiKey` for a child forked by
 * `SubagentManager.forkSubagent`, guarding the manager-level
 * parent-credential fallback against the cross-provider leak — in BOTH
 * directions.
 *
 * The manager's historical fallback was `config.apiKey || parentApiKey` —
 * provider-blind. That reintroduced the parent's credential even when an
 * upstream executor (subagent-executor.ts, skill-executor.ts,
 * compose-executor.ts) had *deliberately* cleared `apiKey` for a
 * cross-provider child, shipping the wrong credential to a foreign endpoint:
 * an Anthropic `sk-ant-…` token to an OpenAI-shaped endpoint, or an OpenAI
 * `sk-proj-…` token to `api.anthropic.com` (401 at best; both auth resolvers
 * treat an explicit config key as Tier-1 — see openai-compatible/auth.ts).
 *
 * The source of truth is `parentProvider`, which the manager derives ONCE
 * (in its constructor) from the parent model via `providerForModel` — not a
 * guess from the key's shape, which is format-fragile (legacy bare `sk-`
 * OpenAI keys have no distinguishing prefix). Rules (in order):
 *   - explicit non-empty `configApiKey` → returned unchanged (caller wins).
 *   - no `parentApiKey` → `undefined` (nothing to inherit).
 *   - provider-identity gate: inherit `parentApiKey` IFF the child's provider
 *     (`providerForModel(childModel)`) equals the parent's provider; otherwise
 *     `undefined` (never cross the provider boundary). This preserves
 *     legitimate same-provider inheritance — including non-`sk-ant` keys used
 *     by local Anthropic-shim setups, since those route to `anthropic`.
 *
 * Fallback when `parentProvider` is absent (legacy callers / direct
 * construction that didn't pass `parentModel`): infer `'anthropic'`
 * from an `sk-ant-` key so the forward Anthropic-inheritance path still holds;
 * for any other key the parent provider is unknowable, so FAIL CLOSED — do not
 * inherit (#438). The pre-#438 fallback inherited here on key-shape, which
 * silently disabled the reverse-direction (openai→anthropic) leak guard for any
 * fork whose manager was built without `parentModel`. Refusing instead makes
 * that guard hold unconditionally; a caller wanting same-provider inheritance
 * in the unknown-key case must supply `parentModel`.
 *
 * Invariant: `parentProvider` and `providerForModel(childModel)` are both
 * canonical provider ids (`'anthropic'` / `'openai-compatible'`), so
 * the `===` comparison is exact — the manager only ever supplies a
 * `providerForModel()` result.
 */
export function applyManagerApiKeyFallback(args: {
  childModel: string | undefined;
  configApiKey: string | undefined;
  parentApiKey: string | undefined;
  parentProvider?: ProviderId | undefined;
}): string | undefined {
  const { childModel, configApiKey, parentApiKey, parentProvider } = args;
  if (configApiKey !== undefined && configApiKey.length > 0) return configApiKey;
  if (parentApiKey === undefined) return undefined;
  const effectiveParent =
    parentProvider ?? (isAnthropicCredential(parentApiKey) ? 'anthropic' : undefined);
  // Fail closed (#438): provider identity unknowable (no `parentModel`, and a
  // non-`sk-ant` key whose shape reveals nothing) → do NOT inherit. Returning
  // `parentApiKey` here (the pre-#438 behavior) silently disabled the
  // reverse-direction (openai→anthropic) leak guard for any manager built
  // without `parentModel`; refusing leaves the child credential-less (a loud
  // pre-flight failure) rather than risk shipping a foreign-provider key.
  if (effectiveParent === undefined) return undefined;
  const childProvider = providerForModel(childModel);
  // Invariant: an Anthropic-shaped credential (sk-ant-…) must never reach a
  // non-Anthropic child regardless of what parentProvider claims. This backstop
  // catches misconfigured callers that supply parentProvider='openai-compatible'
  // while holding an Anthropic token (e.g. compose-executor before the
  // credentialModel wiring fix). One direction only: no corresponding guard for
  // non-Anthropic keys reaching Anthropic children, which are handled by the
  // sameCredentialFamily gate below and the fail-closed path above.
  if (isAnthropicCredential(parentApiKey) && !sameCredentialFamily(childProvider, 'anthropic')) {
    return undefined;
  }
  return sameCredentialFamily(childProvider, effectiveParent) ? parentApiKey : undefined;
}

/**
 * Credential families for inheritance. `xai` and `xai-oauth` share the SuperGrok
 * store / XAI_API_KEY surface. Inputs are canonical {@link ProviderId}s, so
 * the deprecated input aliases never reach this comparison.
 */
export function sameCredentialFamily(
  a: ProviderId,
  b: ProviderId,
): boolean {
  const norm = (n: ProviderId): string => {
    if (n === 'xai-oauth') return 'xai';
    return n;
  };
  return norm(a) === norm(b);
}
