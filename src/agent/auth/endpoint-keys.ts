/**
 * Ties a session's per-model key resolver to the session's own
 * Anthropic-compatible endpoint.
 *
 * Contract: `afk web` and ACP run every Anthropic-routed model of a session on
 * `AFK_LOCAL_BASE_URL`, children included, and that endpoint never receives the
 * ambient Anthropic key. First attempts already follow the resolver. A child
 * that retries on another model (`subagent/fork-model-fallback.ts`) resolves
 * its key again, and a nested manager does not know the endpoint at all, so
 * both read it from here. The resolver is the carrier because every executor
 * already hands it down by reference; do not wrap it on the way.
 *
 * Other surfaces pass an unbound resolver, and their retries are unchanged.
 *
 * @module agent/auth/endpoint-keys
 */
export type ApiKeyResolver = (model: string) => string | undefined;

/** The endpoint a session's Anthropic-routed models use, and the keys that go with it. */
export interface EndpointKeys {
  baseUrl: string;
  resolve: ApiKeyResolver;
}

const bound = new WeakMap<ApiKeyResolver, string>();

export function bindKeysToEndpoint(resolve: ApiKeyResolver, baseUrl: string): ApiKeyResolver {
  bound.set(resolve, baseUrl);
  return resolve;
}

/** Spreadable: an unbound or absent resolver adds no key at all. */
export function endpointKeysOpt(resolve: ApiKeyResolver | undefined): { endpointKeys?: EndpointKeys } {
  const baseUrl = resolve !== undefined ? bound.get(resolve) : undefined;
  return resolve !== undefined && baseUrl !== undefined ? { endpointKeys: { baseUrl, resolve } } : {};
}
