/**
 * Provider id vocabulary — a dependency-free leaf so low-level modules
 * (config, CLI parsing) can normalize provider names without importing the
 * provider registry.
 *
 * @module agent/providers/provider-id
 */

/**
 * Contract: canonical provider ids. This is what routing RETURNS
 * ({@link providerForModel}, {@link normalizeProviderId}) and the only
 * vocabulary code may compare a routed provider against. `'anthropic'` is the
 * Anthropic Messages API provider (implemented in `./anthropic-direct/`).
 */
export type ProviderId = 'anthropic' | 'openai-compatible' | 'xai' | 'xai-oauth';

/**
 * Provider names ACCEPTED as input (`--provider`, `AFK_PROVIDER`, routing
 * hints): every {@link ProviderId} plus deprecated aliases. Only normalizers
 * take this type; they collapse it to a {@link ProviderId} via
 * {@link normalizeProviderId}.
 *
 *   - `'anthropic-direct'` — legacy routing id for `'anthropic'`.
 *   - `'openai-codex'` — deprecated alias for `'openai-compatible'` (the
 *     `@openai/codex-sdk` provider was removed in the 2026-05-18 refactor).
 */
export type ProviderInput = ProviderId | 'anthropic-direct' | 'openai-codex' | 'openai' | 'xai_oauth';

/**
 * @deprecated Use {@link ProviderId} for routed/compared values and
 * {@link ProviderInput} for accepted input. Kept as a public type alias so
 * existing SDK imports keep compiling.
 */
export type BundledProviderName = ProviderInput;

/**
 * The ONE provider alias table. Keys are lowercased input spellings; values
 * are canonical ids. Every other provider-name normalizer delegates here.
 */
const PROVIDER_ALIASES: Readonly<Record<string, ProviderId>> = {
  anthropic: 'anthropic',
  'anthropic-direct': 'anthropic', // legacy routing id, still accepted
  openai: 'openai-compatible',
  'openai-compatible': 'openai-compatible',
  'openai-codex': 'openai-compatible', // deprecated alias, still accepted
  xai: 'xai',
  'xai-oauth': 'xai-oauth',
  xai_oauth: 'xai-oauth',
};

/** Canonical ids first, then accepted aliases — for help and error text. */
export const PROVIDER_NAMES_HELP =
  'anthropic, openai-compatible (alias: openai), xai, xai-oauth ' +
  '(deprecated aliases: anthropic-direct, openai-codex)';

/**
 * Normalize any accepted provider spelling (any case, surrounding whitespace)
 * to its canonical {@link ProviderId}. Unknown / empty input → `undefined`.
 */
export function normalizeProviderId(input: string | undefined): ProviderId | undefined {
  if (!input) return undefined;
  const lowered = input.trim().toLowerCase();
  if (!lowered || !Object.prototype.hasOwnProperty.call(PROVIDER_ALIASES, lowered)) return undefined;
  return PROVIDER_ALIASES[lowered];
}
