/**
 * Tests for `createContextSampler` from bootstrap-context-sampler.ts (#5808).
 *
 * Exercises the `ContextSampler` returned by the real function: specifically
 * the `isSubscriptionWire` check (`tryCredentialSourceForModel →
 * 'openai:chatgpt-oauth'`) and the per-model memoisation that avoids repeated
 * keychain reads on the same model.
 *
 * We mock `tryCredentialSourceForModel` and `explicitProviderHints` so the
 * test never touches the OS keychain (noStoreRead is forwarded, but the mock
 * controls the return value).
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
import { explicitProviderHints } from '../../shared-helpers.js';
import { createContextSampler } from './bootstrap-context-sampler.js';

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

/** Minimal session stub — only the ContextSampler constructor uses it as a source. */
const fakeSession = { getContextUsage: async () => ({}) } as never;

const OAUTH_MODEL = 'gpt-6.3-astra';
const API_MODEL = 'claude-sonnet-4-5';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(tryCredentialSourceForModel).mockReturnValue(undefined);
});

describe('createContextSampler (bootstrap-context-sampler.ts #5808)', () => {
  it('returns true for isSubscriptionWire when credential source is openai:chatgpt-oauth', async () => {
    vi.mocked(tryCredentialSourceForModel).mockReturnValue('openai:chatgpt-oauth');
    const stats = makeStats(OAUTH_MODEL);
    const sampler = await createContextSampler(fakeSession, stats, undefined);
    expect(sampler.isSubscriptionWire(OAUTH_MODEL)).toBe(true);
  });

  it('returns false for isSubscriptionWire when credential source is not chatgpt-oauth', async () => {
    vi.mocked(tryCredentialSourceForModel).mockReturnValue('anthropic:api-key');
    const stats = makeStats(API_MODEL);
    const sampler = await createContextSampler(fakeSession, stats, undefined);
    expect(sampler.isSubscriptionWire(API_MODEL)).toBe(false);
  });

  it('memoises the credential lookup: tryCredentialSourceForModel is called once per model', async () => {
    vi.mocked(tryCredentialSourceForModel).mockReturnValue('openai:chatgpt-oauth');
    const stats = makeStats(OAUTH_MODEL);
    const sampler = await createContextSampler(fakeSession, stats, undefined);
    // Call three times with the same model — should only hit the credential store once.
    sampler.isSubscriptionWire(OAUTH_MODEL);
    sampler.isSubscriptionWire(OAUTH_MODEL);
    sampler.isSubscriptionWire(OAUTH_MODEL);
    expect(tryCredentialSourceForModel).toHaveBeenCalledTimes(1);
  });

  it('re-queries when the model changes (memo is model-keyed)', async () => {
    vi.mocked(tryCredentialSourceForModel)
      .mockReturnValueOnce('openai:chatgpt-oauth')   // OAUTH_MODEL
      .mockReturnValueOnce('anthropic:api-key');      // API_MODEL
    const stats = makeStats(OAUTH_MODEL);
    const sampler = await createContextSampler(fakeSession, stats, undefined);
    expect(sampler.isSubscriptionWire(OAUTH_MODEL)).toBe(true);
    expect(sampler.isSubscriptionWire(API_MODEL)).toBe(false);
    expect(tryCredentialSourceForModel).toHaveBeenCalledTimes(2);
  });

  it('passes noStoreRead: true to avoid keychain reads on every repaint', async () => {
    const stats = makeStats(OAUTH_MODEL);
    const sampler = await createContextSampler(fakeSession, stats, undefined);
    sampler.isSubscriptionWire(OAUTH_MODEL);
    expect(tryCredentialSourceForModel).toHaveBeenCalledWith(
      OAUTH_MODEL,
      expect.any(Array),
      { noStoreRead: true },
    );
  });

  it('forwards explicitProvider hint to tryCredentialSourceForModel', async () => {
    vi.mocked(explicitProviderHints).mockReturnValue(['openai'] as ReturnType<typeof explicitProviderHints>);
    const stats = makeStats(OAUTH_MODEL);
    const sampler = await createContextSampler(fakeSession, stats, 'openai');
    sampler.isSubscriptionWire(OAUTH_MODEL);
    expect(explicitProviderHints).toHaveBeenCalledWith('openai');
    expect(tryCredentialSourceForModel).toHaveBeenCalledWith(
      OAUTH_MODEL,
      ['openai'],
      { noStoreRead: true },
    );
  });
});
