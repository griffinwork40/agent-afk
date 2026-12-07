import { describe, it, expect } from 'vitest';
import { resolveModelTier, modelTierPaletteRole, type ModelTier } from './tool-lane-model-tier.js';

describe('resolveModelTier', () => {
  it('returns unknown for undefined', () => {
    expect(resolveModelTier(undefined)).toBe('unknown');
  });

  it('returns unknown for empty string', () => {
    expect(resolveModelTier('')).toBe('unknown');
  });

  // Heavy tier
  it.each([
    'claude-opus-4-5',
    'claude-opus-5-5',
    'o3-2025-04-16',
    'o4-mini',
    'gpt-4o',
    'gpt-4o-2024-11-20',
    'grok-4.5',
  ])('classifies %s as heavy', (model) => {
    expect(resolveModelTier(model)).toBe('heavy');
  });

  // Medium tier
  it.each([
    'claude-sonnet-4-5',
    'claude-sonnet-4-6',
    'gpt-4o-mini',
    'gpt-4o-mini-2024-07-18',
    'grok-3',
  ])('classifies %s as medium', (model) => {
    expect(resolveModelTier(model)).toBe('medium');
  });

  // Light tier
  it.each([
    'claude-haiku-5-5',
    'claude-3-5-haiku-20241022',
    'gpt-4.1-mini',
    'gpt-4.1-nano',
  ])('classifies %s as light', (model) => {
    expect(resolveModelTier(model)).toBe('light');
  });

  // Local tier
  it.each([
    'q36-hf',
    'griffin-cm',
    'llama-3.3-70b',
    'qwen-2.5-72b',
    'mistral-large',
    'gemma-2-27b',
    'phi-4',
    'deepseek-coder-v2',
  ])('classifies %s as local', (model) => {
    expect(resolveModelTier(model)).toBe('local');
  });

  // Priority: heavy before medium (gpt-4o vs gpt-4o-mini)
  it('gpt-4o is heavy, not medium (negative lookahead on -mini)', () => {
    expect(resolveModelTier('gpt-4o')).toBe('heavy');
    expect(resolveModelTier('gpt-4o-mini')).toBe('medium');
  });

  // Unknown fallback
  it('returns unknown for unrecognized model', () => {
    expect(resolveModelTier('some-custom-model-v3')).toBe('unknown');
  });
});

describe('modelTierPaletteRole', () => {
  it.each([
    ['heavy', 'modelTierHeavy'],
    ['medium', 'modelTierMedium'],
    ['light', 'modelTierLight'],
    ['local', 'modelTierLocal'],
  ] as [ModelTier, string][])('maps %s to %s', (tier, role) => {
    expect(modelTierPaletteRole(tier)).toBe(role);
  });

  it('returns null for unknown tier', () => {
    expect(modelTierPaletteRole('unknown')).toBeNull();
  });
});
