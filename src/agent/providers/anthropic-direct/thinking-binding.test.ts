/**
 * Pins which models get the `drop_block` prefix-binding policy. Opus 5.6 is
 * the default `opus` / `large` model and runs the prefix check, so compaction
 * would 400 every later turn without the policy (see thinking-binding.ts).
 */

import { describe, it, expect } from 'vitest';
import { isPrefixBoundThinkingModel, thinkingBlockBindingFor } from './thinking-binding.js';

const DROP = { prefix_mismatch_behavior: 'drop_block' };

describe('thinkingBlockBindingFor', () => {
  it.each([
    'claude-opus-5-6',
    'claude-opus-5-6-20261221',
    'claude-fable-5-1',
    'claude-fable-5-2',
  ])('sends drop_block for prefix-bound model %s on the default endpoint', (model) => {
    expect(isPrefixBoundThinkingModel(model)).toBe(true);
    expect(thinkingBlockBindingFor(model, undefined)).toEqual(DROP);
  });

  it.each([
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-opus-5-60',
    'claude-sonnet-5-6',
    'claude-fable-5',
    'claude-haiku-5-5',
  ])('sends no policy for %s, which does not run the prefix check', (model) => {
    expect(isPrefixBoundThinkingModel(model)).toBe(false);
    expect(thinkingBlockBindingFor(model, undefined)).toBeUndefined();
  });

  it('sends no policy to a custom baseUrl, even for a prefix-bound model', () => {
    expect(thinkingBlockBindingFor('claude-opus-5-6', 'https://proxy.example.test')).toBeUndefined();
    expect(thinkingBlockBindingFor('claude-fable-5-1', 'https://proxy.example.test')).toBeUndefined();
  });
});
