import { providerForModel } from '../agent/providers/index.js';
import {
  normalizeProviderId,
  PROVIDER_NAMES_HELP,
  type ProviderId,
} from '../agent/providers/provider-id.js';

/** `--provider` spellings: canonical ids first, then accepted aliases. */
const VALID_PROVIDERS: readonly string[] = [
  'anthropic', 'openai-compatible', 'openai', 'xai', 'xai-oauth',
  'anthropic-direct', 'openai-codex', // deprecated aliases, still accepted
];

export interface CliProviderContext {
  model?: string;
  openaiBaseUrl?: string;
}

/**
 * Pure selection shared by provider construction and the startup credential gate.
 * Undefined preserves the caller's fully-wired Anthropic fallback. In particular,
 * the legacy openai-codex flag still returns undefined from parseProvider; do not
 * silently change that construction behavior while fixing the credential gate.
 */
export function selectCliProvider(
  raw: string | undefined,
  opts?: CliProviderContext,
): string | undefined {
  let effective = raw;
  if (effective === undefined && opts?.model !== undefined) {
    const routed = providerForModel(opts.model, {
      ...(opts.openaiBaseUrl !== undefined ? { openaiBaseUrl: opts.openaiBaseUrl } : {}),
    });
    if (routed !== 'anthropic') effective = routed;
  }
  if (effective !== undefined && !VALID_PROVIDERS.includes(effective)) {
    throw new Error(`Invalid --provider value: ${effective}. Expected one of: ${PROVIDER_NAMES_HELP}`);
  }
  return effective;
}

/** Actual family constructed by parseProvider + its caller's fallback. */
export function cliProviderFamily(
  raw: string | undefined,
  opts?: CliProviderContext,
): ProviderId {
  const selected = selectCliProvider(raw, opts);
  return normalizeProviderId(selected) ?? 'anthropic';
}
