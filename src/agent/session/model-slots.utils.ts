/**
 * Shared low-level helpers used by both `model-slots.ts` (loader path) and
 * `model-slots.coerce.ts` (writer-path validation).
 *
 * Extracted to eliminate the private-helper duplication flagged in #4120.
 *
 * @module agent/session/model-slots.utils
 */

import type { SlotProvider } from './model-slots.js';
import { normalizeProviderId, type ProviderId } from '../providers/provider-id.js';

/** Routing id → slot-config vocabulary (slots spell openai-compatible `openai`). */
const SLOT_PROVIDER_FOR: Readonly<Record<ProviderId, SlotProvider>> = {
  anthropic: 'anthropic',
  'openai-compatible': 'openai',
  xai: 'xai',
  'xai-oauth': 'xai-oauth',
};

/**
 * Normalise a raw provider string to one of the canonical `SlotProvider`
 * values, or `undefined` when unrecognised. Delegates the shared provider
 * aliases (`anthropic-direct`, `openai-compatible`, `xai_oauth`, …) to the one
 * alias table in `providers/provider-id.ts`; only the slot-only
 * `chatgpt-oauth` spelling is handled here. `openai-codex` was never a valid
 * slot provider and stays rejected (it is a `--provider`-only legacy alias).
 */
export function normalizeSlotProvider(value: unknown): SlotProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const lowered = value.trim().toLowerCase();
  if (lowered === 'chatgpt-oauth' || lowered === 'chatgpt') return 'chatgpt-oauth';
  if (lowered === 'openai-codex') return undefined;
  const id = normalizeProviderId(lowered);
  return id === undefined ? undefined : SLOT_PROVIDER_FOR[id];
}

/**
 * Return the trimmed string value of `value`, or `''` when it is not a
 * string.
 */
export function parseStringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
