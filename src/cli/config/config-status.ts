/**
 * Contract: the ONE view-model behind `afk config` (text + `--format json`) and
 * `/config view`. Both surfaces used to re-derive API-key presence, thinking,
 * effort and permission mode on their own, and their wording drifted.
 * `resolveConfigStatus()` resolves everything once into a plain, serializable
 * object; each surface only RENDERS it (no env reads, no resolution).
 *
 * Rules:
 *   - Pure data: no printing, no palette, no secret values (key presence and
 *     the env var NAME that supplied it only; base URLs are redacted).
 *   - Resolution is delegated to the runtime's own resolvers
 *     (`effectiveModelView`, `resolveCliPermissionMode`,
 *     `readDisabledToolsByTier`, `computeSlotBindings`) — never re-derived.
 *
 * Extension point: to show a new section, add a field to `ConfigStatus` (and
 * fill it in `resolveConfigStatus`), then add one render line per surface:
 * `renderConfigStatusText` (afk config), `renderConfigStatusView` (/config
 * view) and, if it belongs in the JSON, `configStatusJson` (additions only —
 * existing JSON keys and types are a public contract).
 *
 * @module cli/config/config-status
 */

import { env } from '../../config/env.js';
import type { ProviderId } from '../../agent/providers/index.js';
import type { PermissionMode } from '../../agent/types/sdk-types.js';
import { resolveCliPermissionMode } from '../config.js';
import { effectiveModelView, type EffectiveModelView } from './model-display.js';
import { readDisabledToolsByTier } from './tools-disabled.js';
import { resolveSlotStatuses, type SlotStatus } from './config-status.slots.js';
import { slotForInput, computeSlotBindings } from '../../agent/session/model-slots.js';
import { loadJsonConfig } from './json-tier.js';

export type { SlotStatus } from './config-status.slots.js';
export { redactBaseUrl } from './config-status.slots.js';

/** Which credential env var supplied the active provider's key. */
export type ApiKeySource =
  | 'ANTHROPIC_API_KEY'
  | 'CLAUDE_CODE_OAUTH_TOKEN'
  | 'OPENAI_API_KEY'
  | 'CODEX_API_KEY'
  | 'XAI_API_KEY';

export interface ApiKeyStatus {
  readonly present: boolean;
  /** The env var that supplied the key, or null when none is set. */
  readonly source: ApiKeySource | null;
  /** Every candidate env var for this provider, in precedence order. */
  readonly candidates: readonly ApiKeySource[];
  /** What the runtime falls back to when no key is set. */
  readonly fallbackNote: string;
}

export interface ConfigStatus {
  readonly model: EffectiveModelView;
  readonly provider: ProviderId;
  readonly apiKey: ApiKeyStatus;
  /** `AFK_THINKING`, or null when unset (SDK default). */
  readonly thinking: string | null;
  /** `AFK_EFFORT`, or null when unset (SDK default). */
  readonly effort: string | null;
  readonly permissionMode: { readonly mode: PermissionMode; readonly bypass: boolean };
  /** Union of `tools.disabled` across config tiers, first-seen order. */
  readonly disabledTools: readonly string[];
  /** Model slot table in canonical `SLOT_NAMES` order. */
  readonly slots: readonly SlotStatus[];
}

const ANTHROPIC_KEYS: readonly ApiKeySource[] = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
const OPENAI_KEYS: readonly ApiKeySource[] = ['OPENAI_API_KEY', 'CODEX_API_KEY'];
const XAI_KEYS: readonly ApiKeySource[] = ['XAI_API_KEY'];

/** First truthy candidate wins — same `||` chain the surfaces always used. */
function keySource(candidates: readonly ApiKeySource[]): ApiKeySource | null {
  for (const name of candidates) if (env[name]) return name;
  return null;
}

/**
 * Key status for the active provider: the Anthropic chain for `anthropic`,
 * `XAI_API_KEY` for the xAI family, and the OpenAI/Codex chain for everything
 * else (openai-compatible routes).
 *
 * For `xai-oauth` (forced OAuth, never reads `XAI_API_KEY`), the env key is
 * irrelevant — a set `XAI_API_KEY` is never consumed, so it is reported as not
 * present to avoid a misleading `✓ set` display.
 *
 * History: both surfaces compared against `'anthropic'` while the router
 * returned `'anthropic-direct'`, so a Claude default model reported the
 * OpenAI/Codex key chain. The router now returns the canonical `'anthropic'`
 * ({@link ProviderId}), and the compiler rejects comparisons against an alias.
 */
export function resolveApiKeyStatus(provider: ProviderId): ApiKeyStatus {
  if (provider === 'anthropic') {
    return keyStatus(ANTHROPIC_KEYS, 'falls back to OAuth / keychain');
  }
  if (provider === 'xai-oauth') {
    // Forced OAuth: XAI_API_KEY is never read by the runtime, so showing it
    // as "set" would be misleading. Report it as not applicable.
    return {
      present: false,
      source: null,
      candidates: XAI_KEYS,
      fallbackNote: 'forced OAuth — XAI_API_KEY is not used',
    };
  }
  if (provider === 'xai') {
    return keyStatus(XAI_KEYS, 'without key: OAuth token used in auto/oauth mode; forced-apikey fails');
  }
  return keyStatus(OPENAI_KEYS, 'falls back to `codex login` state');
}

function keyStatus(candidates: readonly ApiKeySource[], fallbackNote: string): ApiKeyStatus {
  const source = keySource(candidates);
  return { present: source !== null, source, candidates, fallbackNote };
}

/**
 * When the effective model is a slot alias (e.g. `AFK_MODEL=local`) and that
 * slot has its own `apiKey` set, the global-credential check in
 * `resolveApiKeyStatus` returns `present: false` even though the runtime WILL
 * find a key (the per-slot one). Overlay `present: true` with the slot's own
 * source label so the top-level key line is accurate.
 */
function overlaySlotApiKey(
  base: ApiKeyStatus,
  modelInput: string,
  slots: readonly SlotStatus[],
): ApiKeyStatus {
  if (base.present) return base; // global key already found — no overlay needed
  const { modelsPartial } = loadJsonConfig();
  const bindings = computeSlotBindings(modelsPartial);
  const slotName = slotForInput(modelInput, bindings);
  if (!slotName) return base;
  // Forced-OAuth providers never read a per-slot key; overlay would be misleading.
  if (bindings[slotName]?.provider === 'xai-oauth' || bindings[slotName]?.provider === 'chatgpt-oauth') return base;
  const slotRow = slots.find((s) => s.slot === slotName);
  if (!slotRow?.apiKeySet) return base;
  // Per-slot key is set. Report it as present; source is the slot env var or
  // config file label (never the raw key value).
  return {
    present: true,
    source: null, // ApiKeySource is global-env-only; per-slot key has no entry
    candidates: base.candidates,
    fallbackNote: `per-slot key (${slotRow.source})`,
  };
}

/** Resolve the full config status. Side-effect free apart from file reads. */
export function resolveConfigStatus(): ConfigStatus {
  const model = effectiveModelView();
  const mode = resolveCliPermissionMode();
  const slots = resolveSlotStatuses();
  const apiKey = overlaySlotApiKey(
    resolveApiKeyStatus(model.provider),
    model.model,
    slots,
  );
  return {
    model,
    provider: model.provider,
    apiKey,
    thinking: env.AFK_THINKING || null,
    effort: env.AFK_EFFORT || null,
    permissionMode: { mode, bypass: mode === 'bypassPermissions' },
    disabledTools: [...new Set(readDisabledToolsByTier().flatMap((t) => t.entries))],
    slots,
  };
}

/**
 * The `afk config --format json` payload. Every pre-existing key keeps its name
 * and type; `slots` and `disabledTools` are additive.
 */
export function configStatusJson(s: ConfigStatus): Record<string, unknown> {
  return {
    model: s.model.model,
    model_source: s.model.sourceLabel,
    ...(s.model.shadowedValue !== undefined ? { model_shadowed_value: s.model.shadowedValue } : {}),
    provider: s.provider,
    apiKey: { present: s.apiKey.present, source: s.apiKey.source },
    thinking: s.thinking,
    effort: s.effort,
    permissionMode: s.permissionMode.mode,
    bypass: s.permissionMode.bypass,
    disabledTools: s.disabledTools,
    slots: s.slots,
    raw_env: {
      AFK_MODEL: env.AFK_MODEL ?? null,
      AFK_THINKING: env.AFK_THINKING ?? null,
      AFK_EFFORT: env.AFK_EFFORT ?? null,
      ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ? 'set' : 'unset',
      CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN ? 'set' : 'unset',
      OPENAI_API_KEY: env.OPENAI_API_KEY ? 'set' : 'unset',
      CODEX_API_KEY: env.CODEX_API_KEY ? 'set' : 'unset',
      XAI_API_KEY: env.XAI_API_KEY ? 'set' : 'unset',
    },
  };
}
