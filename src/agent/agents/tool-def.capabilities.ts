/**
 * "cannot use" note for the agent-type listing: names which high-signal
 * capabilities a restricted agent type lacks, so a parent can see before
 * dispatch that e.g. research-agent cannot invoke `skill` or run `bash`.
 *
 * @module agent/agents/tool-def.capabilities
 */

import { resolveAgentToolAccess } from './resolve.js';
import type { RegisteredAgent } from './types.js';

/** Curated capabilities, in display order. A label lists the tools it needs. */
const CAPABILITIES: ReadonlyArray<{ label: string; tools: readonly string[] }> = [
  { label: 'skill', tools: ['skill'] },
  { label: 'bash', tools: ['bash'] },
  { label: 'file writes', tools: ['write_file', 'edit_file'] },
  { label: 'agent', tools: ['agent'] },
];

const CURATED_TOOLS: readonly string[] = CAPABILITIES.flatMap((c) => c.tools);

/**
 * Capability labels the agent type cannot use. Empty for a type that
 * inherits the full child surface (no `tools`/`disallowedTools`).
 *
 * Resolution reuses {@link resolveAgentToolAccess} — the same resolver the
 * fork path uses. The curated tools stand in for the inherit pool: the real
 * pool (`CHILD_ALLOWED_TOOLS`) contains all of them, and only their presence
 * is inspected here, so a disallow-only definition resolves identically.
 */
export function missingAgentCapabilities(agent: RegisteredAgent): string[] {
  const { allowedTools } = resolveAgentToolAccess(agent, CURATED_TOOLS);
  if (allowedTools === undefined) return [];
  const have = new Set(allowedTools);
  const missing: string[] = [];
  for (const cap of CAPABILITIES) {
    const absent = cap.tools.filter((t) => !have.has(t));
    if (absent.length === cap.tools.length) missing.push(cap.label);
    else if (absent.length > 0) missing.push(...absent);
  }
  return missing;
}
