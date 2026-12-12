/**
 * System-prompt assembly for {@link AnthropicDirectProvider.query}.
 *
 * The first-turn assembly (in `index.ts`) and the on-cwd-change re-assembly (in
 * `cwd-dependents.ts`) build the SAME structure via {@link assembleSystemPrompt}
 * so the two can never drift. Only the `# Environment` fragment varies with cwd.
 *
 * Invariant: top-level order is
 *   `[toolBase, userSystem?, memoryPrompt, workspacePrompt?, hotMemory?,
 *    goalPrompt?, <# Environment>, manifest?, agentTypeListing?]`.
 * The `# Agent AFK` doctrine + operator overlay travel in `userSystem` and are
 * placed EARLY — right after the tool/runtime conventions and before the
 * cross-session memory (instructions + hot-memory project context) and the
 * skill manifest — so the operating posture is established before the reference
 * material.
 *
 * @module agent/providers/anthropic-direct/query/system-prompt
 */

import { formatEnvironmentFragment, type RuntimeStateSource } from '../../../awareness/index.js';

/** The cwd-independent system-prompt parts feeding both assembly paths. */
export interface StableSystemPromptInputs {
  toolBase: string;
  memoryPrompt: string;
  /** Workspace usage instructions; empty string when workspace is disabled. */
  workspacePrompt: string;
  /**
   * `<cross-session-memory>` hot-memory block (project context); empty string
   * when none. Placed in the cross-session-memory region, after `memoryPrompt`.
   */
  hotMemory: string;
  /** Active goal fragment; empty string or absent when none. */
  goalPrompt?: string;
  /** Skill/agent manifest block; empty string when none. */
  manifest: string;
  /**
   * Dynamic "Available agent types" listing from {@link buildAgentTypeListing}.
   * Empty string (or omitted) when no named agents are registered.  Appended
   * after the skill manifest so it lands in the already-volatile tail of the
   * system prompt (after `# Environment`), keeping the prefix cache stable
   * across sessions that differ only in their agent sets (#4217).
   */
  agentTypeListing?: string;
  /**
   * Project-recall block (`<project-recall>`), placed in the volatile tail
   * after the manifest and before `episodeRecall` so the stable-prefix cache
   * is never invalidated by per-session fact sets. Empty string or absent when none.
   */
  projectRecall?: string;
  /**
   * Episode-recall block (`<recent-episodes>`), placed in the volatile tail
   * after `# Environment` and the manifest so the stable-prefix cache is never
   * invalidated by per-session episode sets. Empty string or absent when none.
   */
  episodeRecall?: string;
  /** Operator system-prompt overlay; empty string or null when none. */
  userSystem: string | null;
}

/**
 * The cwd-independent named parts, captured once and reused across every cwd
 * rebuild. The cwd-dependent `# Environment` fragment is deliberately NOT
 * included — {@link assembleSystemPrompt} splices it in on each cwd change
 * without rebuilding the stable parts.
 */
export type StableSystemParts = StableSystemPromptInputs;

/**
 * Capture the cwd-independent named parts. A thin normalizer today; kept as the
 * single construction point so the first-turn and cwd-rebuild paths share one
 * shape. Ordering of the parts is owned by {@link assembleSystemPrompt}.
 */
export function buildStableSystemPrefix(i: StableSystemPromptInputs): StableSystemParts {
  return i;
}

/**
 * Awareness identity fields interleaved into the `# Environment` fragment.
 * These are stable across cwd swaps (captured at session start); only `cwd`
 * itself changes on a `setCwd()`.
 */
export interface EnvironmentIdentity {
  surface: string;
  sessionId: string | undefined;
  depth: number | undefined;
  maxDepth: number | undefined;
  workspace: ReturnType<RuntimeStateSource['getWorkspace']>;
}

/**
 * Assemble the full system prompt from the cwd-independent parts plus the
 * cwd-dependent `# Environment` fragment, joined by blank lines.
 *
 * Order (see the module Invariant):
 *   1. `toolBase`          — tool/runtime conventions
 *   2. `userSystem`        — `# Agent AFK` doctrine + operator overlay + directives
 *   3. `memoryPrompt`      — cross-session-memory instructions
 *   4. `workspacePrompt`   — shared-workspace usage instructions (when enabled)
 *   5. `hotMemory`         — `<cross-session-memory>` project-context block
 *  5b. `goalPrompt`        — `<active-goal>` persistent objective (when set)
 *   6. `# Environment`     — cwd/session/workspace (recomputed per cwd)
 *   7. `manifest`          — skill/agent catalog
 *   8. `agentTypeListing`  — dynamic agent-type listing (#4217, volatile tail)
 *   9. `episodeRecall`     — `<recent-episodes>` block (#4680, volatile tail)
 * Optional parts (`userSystem`, `hotMemory`, `manifest`, `agentTypeListing`,
 * `episodeRecall`) are skipped when empty.  `agentTypeListing` and
 * `episodeRecall` are placed AFTER `manifest` so they land in the
 * already-volatile tail of the system prompt alongside the `# Environment`
 * block, keeping the prefix cache stable across sessions that differ only in
 * their agent sets or episode sets.
 *
 * `formatEnvironmentFragment` always emits `- Working directory: <cwd>`,
 * conditionally appends `- Session: <id> (...)` when an identity field is
 * known, and conditionally appends `- Workspace: <branch> @ <sha> (...)` when
 * git state is available. Used by the first-turn path (`index.ts`) and by every
 * cwd rebuild (`cwd-dependents.ts`) so the two never diverge.
 */
export function assembleSystemPrompt(
  parts: StableSystemParts,
  cwd: string,
  identity: EnvironmentIdentity,
): string {
  const environment = formatEnvironmentFragment({
    cwd,
    ...(identity.sessionId !== undefined ? { sessionId: identity.sessionId } : {}),
    surface: identity.surface,
    ...(identity.depth !== undefined ? { depth: identity.depth } : {}),
    ...(identity.maxDepth !== undefined ? { maxDepth: identity.maxDepth } : {}),
    workspace: identity.workspace,
  });
  // toolBase is '' for unnamed workers (TOOL_SYSTEM_PROMPT_BASE already embedded
  // in their systemPrompt via UNNAMED_SUBAGENT_WORKER_PROMPT — #3359). Skip so
  // the join does not produce a leading blank line.
  const ordered: string[] = [];
  if (parts.toolBase.length > 0) ordered.push(parts.toolBase);
  if (parts.userSystem) ordered.push(parts.userSystem);
  ordered.push(parts.memoryPrompt);
  if (parts.workspacePrompt.length > 0) ordered.push(parts.workspacePrompt);
  if (parts.hotMemory.length > 0) ordered.push(parts.hotMemory);
  if (parts.goalPrompt && parts.goalPrompt.length > 0) ordered.push(parts.goalPrompt);
  ordered.push(environment);
  if (parts.manifest.length > 0) ordered.push(parts.manifest);
  // Agent-type listing is placed after manifest in the volatile tail so
  // agent-set differences between sessions never break the prefix cache (#4217).
  if (parts.agentTypeListing && parts.agentTypeListing.length > 0) ordered.push(parts.agentTypeListing);
  // Project recall is placed before episode recall in the volatile tail so
  // per-session fact sets never invalidate the stable-prefix cache.
  if (parts.projectRecall && parts.projectRecall.length > 0) ordered.push(parts.projectRecall);
  // Episode recall is placed last in the volatile tail so per-session episode
  // sets never invalidate the stable-prefix cache (#4680).
  if (parts.episodeRecall && parts.episodeRecall.length > 0) ordered.push(parts.episodeRecall);
  return ordered.join('\n\n');
}
