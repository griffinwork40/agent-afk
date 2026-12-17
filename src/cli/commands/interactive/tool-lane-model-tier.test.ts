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
    'o3-mini',
    'o4-mini',
    'gpt-4o-mini',
    'gpt-4o-mini-2024-07-18',
    'grok-3',
    'grok-4-mini',
  ])('classifies %s as medium', (model) => {
    expect(resolveModelTier(model)).toBe('medium');
  });

  // Boundary: mini-suffix variants must NOT be classified as heavy
  it('o3-mini is medium, not heavy', () => {
    expect(resolveModelTier('o3-mini')).toBe('medium');
    expect(resolveModelTier('o3-mini-2025-01-31')).toBe('medium');
  });

  it('o4-mini is medium, not heavy', () => {
    expect(resolveModelTier('o4-mini')).toBe('medium');
    expect(resolveModelTier('o4-mini-2025-04-16')).toBe('medium');
  });

  it('grok-4-mini is medium, not heavy', () => {
    expect(resolveModelTier('grok-4-mini')).toBe('medium');
  });

  it('grok-4 (non-mini) is heavy', () => {
    expect(resolveModelTier('grok-4')).toBe('heavy');
    expect(resolveModelTier('grok-4.5')).toBe('heavy');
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
