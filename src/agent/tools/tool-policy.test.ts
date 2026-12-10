/**
 * Unit tests for the pure cage-composition rules in `tool-policy.ts`.
 * The end-to-end research-agent → git-investigator path is covered by
 * `subagent/scoped-delegation.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import { narrowToCage, scopedDelegateCage } from './tool-policy.js';

describe('narrowToCage', () => {
  it('intersects when both sides are set, preserving tool order', () => {
    expect(narrowToCage(['bash', 'read_file', 'grep'], ['grep', 'read_file'])).toEqual(['read_file', 'grep']);
  });

  it('returns the cage when the tool list is absent', () => {
    const cage = ['read_file'];
    expect(narrowToCage(undefined, cage)).toBe(cage);
  });

  it('returns the tool list when the cage is absent', () => {
    const tools = ['bash'];
    expect(narrowToCage(tools, undefined)).toBe(tools);
  });

  it('is unrestricted when both sides are absent', () => {
    expect(narrowToCage(undefined, undefined)).toBeUndefined();
  });

  it('yields an empty list when nothing overlaps (fail-closed)', () => {
    expect(narrowToCage(['bash'], ['read_file'])).toEqual([]);
  });
});

describe('scopedDelegateCage', () => {
  const parent = ['read_file', 'grep', 'agent'];
  const target = ['bash', 'read_file', 'grep', 'glob'];

  it('adds the tools the target declares when there is no ceiling above', () => {
    expect(scopedDelegateCage(parent, target, { tools: undefined })).toEqual([
      'read_file', 'grep', 'agent', 'bash', 'glob',
    ]);
  });

  it('never widens past the ceiling', () => {
    const ceiling = { tools: ['read_file', 'grep', 'glob', 'agent'] };
    const cage = scopedDelegateCage(parent, target, ceiling);
    expect(cage).not.toContain('bash');
    expect(cage).toEqual(['read_file', 'grep', 'agent', 'glob']);
  });

  it('does not widen without a ceiling object (unwired executor stays narrowed)', () => {
    expect(scopedDelegateCage(parent, target, undefined)).toBe(parent);
  });

  it('does not widen for an inherit-all target (no declared tools)', () => {
    expect(scopedDelegateCage(parent, undefined, { tools: undefined })).toBe(parent);
  });

  it('leaves an unrestricted parent unrestricted', () => {
    expect(scopedDelegateCage(undefined, target, { tools: undefined })).toBeUndefined();
  });

  it('does not mutate the parent cage', () => {
    const p = [...parent];
    scopedDelegateCage(p, target, { tools: undefined });
    expect(p).toEqual(parent);
  });
});
