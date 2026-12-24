/**
 * Claude Opus 5.6 (released 2026-12-21) onboarding contract, and the `opus`
 * alias bump from claude-opus-5-5.
 *
 * Every table in the harness is keyed by exact model id, and several Opus
 * regexes were written against `opus-5-5` specifically. These tests pin each
 * entry so the alias bump cannot silently fall back to the generic Opus 5
 * profile (`max` effort, disabled thinking allowed below xhigh), Fast-tier
 * routing, or the 200k / 64k unknown-model limits.
 *
 * Sources (verified 2026-12-22):
 *  - https://platform.claude.com/docs/en/models/opus-5-6/overview
 *    (1M context, 128K output, adaptive thinking always on, default effort medium)
 *  - https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
 *    (wire id `claude-opus-5-6`; same prices as Opus 5.5; disabled /
 *    between_tools / budget_tokens → 400; omit sampling params; Fast mode only
 *    on Google Cloud, so `speed: "fast"` errors on the Claude API)
 */

import { describe, it, expect } from 'vitest';
import {
  isNonDefaultSamplingForbiddenModel,
  isOpus56,
  resolveEffort,
  resolveThinkingParam,
} from './resolve-params.js';
import { deriveCallCostUsd } from './pricing.js';
import { starterModels } from './query-options.js';
import { autoCompactLimitFor, contextLimitFor, maxOutputTokensFor } from '../../model-limits.js';
import {
  CLAUDE_OPUS_55_ID,
  CLAUDE_OPUS_ID,
  DEFAULT_SLOT_BINDINGS,
  DIRECT_MODEL_ALIASES,
} from '../../session/model-slots.js';
import { resolveFastModeStatus, type FastModeContext } from '../../fast-mode.js';

const ID = 'claude-opus-5-6';
const DATED = 'claude-opus-5-6-20261221';
const M = 1_000_000;

describe('opus alias → Claude Opus 5.6', () => {
  it('points the opus aliases and the large tier default at claude-opus-5-6', () => {
    expect(CLAUDE_OPUS_ID).toBe(ID);
    expect(DIRECT_MODEL_ALIASES['opus']).toBe(ID);
    expect(DIRECT_MODEL_ALIASES['opus_1m']).toBe(ID);
    expect(DEFAULT_SLOT_BINDINGS.large.id).toBe(ID);
  });

  it('keeps the pinned opus-5.5 aliases on claude-opus-5-5', () => {
    expect(CLAUDE_OPUS_55_ID).toBe('claude-opus-5-5');
    expect(DIRECT_MODEL_ALIASES['opus-5.5']).toBe('claude-opus-5-5');
    expect(DIRECT_MODEL_ALIASES['opus-5.5_1m']).toBe('claude-opus-5-5');
  });

  it('lists claude-opus-5-6 in the /model starter list', () => {
    expect(starterModels().map((m) => m.value)).toContain(ID);
  });
});

describe('Opus 5.6 limits', () => {
  it('reports a native 1M window, 128k output, and the 200k base auto-compact budget', () => {
    expect(contextLimitFor(ID)).toBe(M);
    expect(maxOutputTokensFor(ID)).toBe(128_000);
    expect(autoCompactLimitFor(ID)).toBeLessThanOrEqual(200_000);
  });
});

describe('Opus 5.6 thinking and effort', () => {
  it('matches only Opus 5.6 ids', () => {
    expect(isOpus56(ID)).toBe(true);
    expect(isOpus56(DATED)).toBe(true);
    expect(isOpus56('claude-opus-5-5')).toBe(false);
    expect(isOpus56('claude-opus-5')).toBe(false);
    expect(isOpus56('claude-opus-5-60')).toBe(false);
  });

  it('defaults effort to high (server default is medium), not the generic Opus 5 max', () => {
    expect(resolveEffort(undefined, ID)).toBe('high');
    expect(resolveEffort(undefined, DATED)).toBe('high');
    expect(resolveEffort('max', ID)).toBe('max');
    expect(resolveEffort('low', ID)).toBe('low');
  });

  it('rejects disabled thinking at every effort level', () => {
    for (const effort of [undefined, 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(() => resolveThinkingParam({ type: 'disabled' }, 64_000, ID, effort)).toThrow(/cannot be disabled/);
    }
  });

  it('promotes enabled thinking to adaptive without a budget', () => {
    const p = resolveThinkingParam({ type: 'enabled', budgetTokens: 60_000 }, 64_000, ID) as {
      type: string;
      budget_tokens?: number;
    };
    expect(p.type).toBe('adaptive');
    expect(p.budget_tokens).toBeUndefined();
  });

  it('forbids non-default sampling params', () => {
    expect(isNonDefaultSamplingForbiddenModel(ID)).toBe(true);
  });
});

describe('Opus 5.6 pricing and Fast tier', () => {
  it('bills the Opus 5.5 rates: $4 / $20, $0.20 cache read', () => {
    expect(deriveCallCostUsd(ID, M, M, 0, 0)).toBeCloseTo(24.0, 8);
    expect(deriveCallCostUsd(ID, 0, 0, M, 0)).toBeCloseTo(0.2, 8);
  });

  it('is not Fast-eligible on the Claude API: a fast request bills standard rates', () => {
    expect(deriveCallCostUsd(ID, M, M, 0, 0, undefined, { requestSpeed: 'fast' })).toBeCloseTo(24.0, 8);
  });

  it('fast mode resolves to unsupported-model for Opus 5.6', () => {
    const ctx: FastModeContext = {
      resolvedModelId: ID, providerFamily: 'anthropic',
      hasCustomEndpoint: false, executionPath: 'top-level',
    };
    expect(resolveFastModeStatus('on', ctx)).toMatchObject({ effective: false, reason: 'unsupported-model' });
    // Control: the same context on Opus 5.5 is Fast-eligible.
    expect(resolveFastModeStatus('on', { ...ctx, resolvedModelId: 'claude-opus-5-5' }).effective).toBe(true);
  });
});
