import { listNavItems } from './nav-registry';

/**
 * The palette item value for a view whose name the query matches exactly
 * (case-insensitive, by label or id), or undefined.
 *
 * Contract: the palette scores an exact view name highest (1.0, above a slash
 * command's 0.99 and a session-title prefix's 0.95), but cmdk 1.1.1 does not
 * reorder GROUPS by score, only items inside a group. Enter therefore goes to
 * the first matching item of the first group in the DOM (Sessions), not to
 * the best match. The palette uses this to select the view itself.
 */
export function exactNavValue(query: string): string | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  const hit = listNavItems().find((item) => item.label.toLowerCase() === q || item.id.toLowerCase() === q);
  return hit ? `nav:${hit.id}` : undefined;
}
