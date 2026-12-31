/**
 * Regression tests for filterBreadcrumbItems() — the JSON-LD breadcrumb
 * filter introduced in fix(#6149).
 *
 * These tests are pure-TS and have zero dependency on Next.js or fumadocs so
 * they run in the standard root vitest suite (`pnpm test tests/breadcrumb-ld.test.ts`).
 *
 * Key invariant: every non-final ListItem in a BreadcrumbList MUST have an
 * `item` URL per Google's breadcrumb spec. Intermediate folder labels without
 * a linked landing page must be excluded; positions must remain contiguous
 * from 1.
 */

import { describe, expect, it } from 'vitest';

// Import only the pure helper — not the Next.js page module — so the test
// does not pull in fumadocs/next at all.
import { filterBreadcrumbItems, reactNodeToString, type BreadcrumbEntry } from '../website/lib/breadcrumb-ld.js';

describe('filterBreadcrumbItems', () => {
  it('passes through a list where every item has a URL', () => {
    const input: BreadcrumbEntry[] = [
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
      { name: 'Configuration', url: 'https://docs.agentafk.com/configuration' },
      { name: 'Models & Providers', url: 'https://docs.agentafk.com/configuration/models-providers' },
    ];
    expect(filterBreadcrumbItems(input)).toEqual(input);
  });

  it('removes intermediate items that have no URL — the #6149 regression case', () => {
    // "Configuration" is an unlinked folder label (url: undefined).
    // It must be dropped; positions must stay contiguous.
    const input: BreadcrumbEntry[] = [
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
      { name: 'Configuration', url: undefined },
      { name: 'Models & Providers', url: 'https://docs.agentafk.com/configuration/models-providers' },
    ];
    const result = filterBreadcrumbItems(input);
    expect(result).toEqual([
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
      { name: 'Models & Providers', url: 'https://docs.agentafk.com/configuration/models-providers' },
    ]);
    // Every non-final item must have a url.
    const nonFinal = result.slice(0, -1);
    for (const item of nonFinal) {
      expect(item.url).toBeDefined();
    }
  });

  it('keeps the final item even when it has no URL (spec allows omitting item on last)', () => {
    const input: BreadcrumbEntry[] = [
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
      { name: 'Current Page', url: undefined },
    ];
    const result = filterBreadcrumbItems(input);
    expect(result).toEqual([
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
      { name: 'Current Page', url: undefined },
    ]);
  });

  it('removes multiple consecutive intermediate items without URLs', () => {
    const input: BreadcrumbEntry[] = [
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
      { name: 'Section', url: undefined },
      { name: 'Sub-section', url: undefined },
      { name: 'Leaf Page', url: 'https://docs.agentafk.com/section/sub/leaf' },
    ];
    const result = filterBreadcrumbItems(input);
    expect(result).toEqual([
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
      { name: 'Leaf Page', url: 'https://docs.agentafk.com/section/sub/leaf' },
    ]);
    const nonFinal = result.slice(0, -1);
    for (const item of nonFinal) {
      expect(item.url).toBeDefined();
    }
  });

  it('handles an empty list', () => {
    expect(filterBreadcrumbItems([])).toEqual([]);
  });

  it('handles a single-item list (the page itself)', () => {
    const input: BreadcrumbEntry[] = [
      { name: 'Docs', url: 'https://docs.agentafk.com/' },
    ];
    expect(filterBreadcrumbItems(input)).toEqual(input);
  });
});

describe('reactNodeToString', () => {
  it('passes a plain string through unchanged', () => {
    expect(reactNodeToString('Models & Providers')).toBe('Models & Providers');
  });

  it('converts a number to its string representation', () => {
    expect(reactNodeToString(42)).toBe('42');
  });

  it('returns empty string for null (never emits [object Object])', () => {
    expect(reactNodeToString(null)).toBe('');
  });

  it('returns empty string for undefined', () => {
    expect(reactNodeToString(undefined)).toBe('');
  });

  it('returns empty string for boolean true', () => {
    expect(reactNodeToString(true)).toBe('');
  });

  it('returns empty string for boolean false', () => {
    expect(reactNodeToString(false)).toBe('');
  });
});
