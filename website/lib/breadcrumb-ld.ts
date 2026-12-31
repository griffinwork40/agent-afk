/**
 * Contract: A BreadcrumbList ListItem may only omit `item` on the final
 * element (Google's breadcrumb spec). Intermediate items without a URL are
 * excluded entirely so positions are always contiguous from 1. The current
 * page (last element) always has a URL and is never filtered.
 * See: https://developers.google.com/search/docs/appearance/structured-data/breadcrumb#listitem
 */
import type { ReactNode } from 'react';

export interface BreadcrumbEntry {
  name: string;
  url: string | undefined;
}

/**
 * Safely convert a ReactNode label to a plain string suitable for JSON-LD.
 *
 * fumadocs folder/page names are always primitive strings or numbers in
 * practice, but the fumadocs-core type is `ReactNode`. We handle the common
 * primitives explicitly and fall back to an empty string for anything complex
 * (e.g. JSX elements) rather than risking `[object Object]` in the output.
 */
export function reactNodeToString(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  // boolean, null, undefined, symbol, bigint, or any React element/fragment
  return '';
}

/**
 * Filter a raw breadcrumb list so every non-final item has a URL, then
 * recompute contiguous 1-based positions. The final item (current page) is
 * always kept regardless of URL status.
 */
export function filterBreadcrumbItems(
  items: BreadcrumbEntry[],
): BreadcrumbEntry[] {
  if (items.length === 0) return [];
  const last = items[items.length - 1]!;
  const intermediates = items.slice(0, -1).filter((item) => item.url !== undefined);
  return [...intermediates, last];
}

/** Build a BreadcrumbList JSON-LD string from a filtered item list. */
export function buildBreadcrumbLdFromItems(items: BreadcrumbEntry[]): string {
  const filtered = filterBreadcrumbItems(items);
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: filtered.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      ...(item.url !== undefined ? { item: item.url } : {}),
    })),
  });
}
