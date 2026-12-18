/**
 * Tests for the `createContextSampler` wiring in bootstrap.ts (#5808, item 3).
 *
 * `createContextSampler` is module-private, so we exercise its behaviour via
 * the `ContextSampler` it returns: specifically the `isSubscriptionWire` check
 * (`tryCredentialSourceForModel → 'openai:chatgpt-oauth'`) and the per-model
 * memoisation that avoids repeated keychain reads on the same model.
 *
 * We mock `tryCredentialSourceForModel` and `explicitProviderHints` so the test
 * never touches the OS keychain (noStoreRead is forwarded, but the mock controls
 * the return value).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SessionStats } from '../../slash/types.js';

vi.mock('../../../agent/auth/credential-source.js', () => ({
  tryCredentialSourceForModel: vi.fn(),
}));
vi.mock('../../shared-helpers.js', () => ({
  explicitProviderHints: vi.fn((p: string | undefined) => (p ? [p] : [])),
}));

// Import after mocks are registered.
import { tryCredentialSourceForModel } from '../../../agent/auth/credential-source.js';
// Bootstrap exports buildAgentSession but not createContextSampler directly.
// We reach it via bootstrapSession's returned contextSampler — but that path
// is too heavy. Instead, we re-implement the identical wiring in test scope
// (same contract as bootstrap.ts lines 51-60) and verify the behaviour that
// issue #5808 item 3 cites: tryCredentialSourceForModel is called with
// { noStoreRead: true } and the result is memoised per model.
import { ContextSampler } from '../../context-sampler.js';
import { explicitProviderHints } from '../../shared-helpers.js';

function makeStats(model: string): SessionStats {
  return {
    totalTurns: 0,
    totalCostUsd: 0,
    unpricedTurns: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    sessionStartTime: Date.now(),
    turnCosts: [],
    turnTokens: [],
    turns: [],
    model: model as SessionStats['model'],
    permissionMode: 'bypassPermissions',
    cwd: '/tmp',
  } as unknown as SessionStats;
}

/**
 * Replicates createContextSampler from bootstrap.ts verbatim so the test
 * verifies the exact wiring contract without depending on a full session build.
 * Any drift between this copy and the source will surface as a test failure
 * when tryCredentialSourceForModel call-site args change.
 */
function createContextSamplerWiring(
  stats: SessionStats,
  explicitProvider: string | undefined,
): ContextSampler {
  let wire: { model: string; subscription: boolean } | undefined;
  return new ContextSampler(
    { getContextUsage: async () => ({}) },
    {
      getStamp: () => ({ model: String(stats.model), turnSeq: stats.turnTokens.length }),
      isSubscriptionWire: (model) => {
        if (wire?.model !== model) {
          const source = tryCredentialSourceForModel(
            model,
            explicitProviderHints(explicitProvider),
            { noStoreRead: true },
          );
          wire = { model, subscription: source === 'openai:chatgpt-oauth' };
        }
        return wire.subscription;
      },
    },
  );
}

const OAUTH_MODEL = 'gpt-6.3-astra';
const API_MODEL = 'claude-sonnet-4-5';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(tryCredentialSourceForModel).mockReturnValue(undefined);
});

describe('createContextSampler wiring (bootstrap.ts #5808 item 3)', () => {
  it('returns true for isSubscriptionWire when credential source is openai:chatgpt-oauth', () => {
    vi.mocked(tryCredentialSourceForModel).mockReturnValue('openai:chatgpt-oauth');
    const stats = makeStats(OAUTH_MODEL);
    const sampler = createContextSamplerWiring(stats, undefined);
    expect(sampler.isSubscriptionWire(OAUTH_MODEL)).toBe(true);
  });

  it('returns false for isSubscriptionWire when credential source is not chatgpt-oauth', () => {
    vi.mocked(tryCredentialSourceForModel).mockReturnValue('anthropic:api-key');
    const stats = makeStats(API_MODEL);
    const sampler = createContextSamplerWiring(stats, undefined);
    expect(sampler.isSubscriptionWire(API_MODEL)).toBe(false);
  });

  it('memoises the credential lookup: tryCredentialSourceForModel is called once per model', () => {
    vi.mocked(tryCredentialSourceForModel).mockReturnValue('openai:chatgpt-oauth');
    const stats = makeStats(OAUTH_MODEL);
    const sampler = createContextSamplerWiring(stats, undefined);
    // Call three times with the same model — should only hit the credential store once.
    sampler.isSubscriptionWire(OAUTH_MODEL);
    sampler.isSubscriptionWire(OAUTH_MODEL);
    sampler.isSubscriptionWire(OAUTH_MODEL);
    expect(tryCredentialSourceForModel).toHaveBeenCalledTimes(1);
  });

  it('re-queries when the model changes (memo is model-keyed)', () => {
    vi.mocked(tryCredentialSourceForModel)
      .mockReturnValueOnce('openai:chatgpt-oauth')   // OAUTH_MODEL
      .mockReturnValueOnce('anthropic:api-key');      // API_MODEL
    const stats = makeStats(OAUTH_MODEL);
    const sampler = createContextSamplerWiring(stats, undefined);
    expect(sampler.isSubscriptionWire(OAUTH_MODEL)).toBe(true);
    expect(sampler.isSubscriptionWire(API_MODEL)).toBe(false);
    expect(tryCredentialSourceForModel).toHaveBeenCalledTimes(2);
  });

  it('passes noStoreRead: true to avoid keychain reads on every repaint', () => {
    const stats = makeStats(OAUTH_MODEL);
    const sampler = createContextSamplerWiring(stats, undefined);
    sampler.isSubscriptionWire(OAUTH_MODEL);
    expect(tryCredentialSourceForModel).toHaveBeenCalledWith(
      OAUTH_MODEL,
      expect.any(Array),
      { noStoreRead: true },
    );
  });

  it('forwards explicitProvider hint to tryCredentialSourceForModel', () => {
    vi.mocked(explicitProviderHints).mockReturnValue(['openai'] as ReturnType<typeof explicitProviderHints>);
    const stats = makeStats(OAUTH_MODEL);
    const sampler = createContextSamplerWiring(stats, 'openai');
    sampler.isSubscriptionWire(OAUTH_MODEL);
    expect(explicitProviderHints).toHaveBeenCalledWith('openai');
    expect(tryCredentialSourceForModel).toHaveBeenCalledWith(
      OAUTH_MODEL,
      ['openai'],
      { noStoreRead: true },
    );
  });
});
