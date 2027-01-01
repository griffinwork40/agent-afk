/**
 * Project-recall loader — cwd-keyed fact injection at session start.
 *
 * Structural sibling of `injectEpisodeRecall` in `memory-loader.ts`.
 * Extracted into its own file to keep memory-loader.ts under the 350-line
 * ceiling (scripts/audit-filesize.ts).
 *
 * When `AFK_FACT_RECALL=1`, queries the memory fact archive for facts whose
 * content matches the current project name (the main checkout's folder name,
 * see `resolveProjectNameSync`) and injects the top results into
 * `config.projectRecall` — a dedicated field placed in the
 * volatile tail of the system prompt, before `episodeRecall`, so the
 * stable-prefix cache is never invalidated.
 *
 * @module agent/memory/memory-loader.project-recall
 */

import type { AgentConfig } from '../types/config-types.js';
import { env } from '../../config/env.js';
import { debugLog } from '../../utils/debug.js';
import { resolveProjectNameSync } from '../../utils/git.js';
import { MemoryStore } from './memory-store.js';
import { estimateTokens } from './estimate-tokens.js';
import { getMemoryDir } from '../../paths.js';
import type { Fact } from './types.js';

/** Maximum facts to surface in a single session. */
const PROJECT_RECALL_CAP = 10;

/**
 * Token cap for the assembled `<project-recall>` block. Facts are denser
 * than episode narratives so the cap is tighter than EPISODE_TOKEN_CAP.
 */
const PROJECT_RECALL_TOKEN_CAP = 800;

/**
 * Format a single fact for display inside the `<project-recall>` block.
 * Returns a compact representation: category tag + content body.
 */
function formatFactForRecall(fact: Fact): string {
  const lines: string[] = [];
  lines.push(`[${fact.category}]`);
  lines.push(fact.content);
  if (fact.evidence) {
    lines.push(`evidence: ${fact.evidence}`);
  }
  return lines.join('\n');
}

/**
 * Build the `<project-recall>` XML block from a list of facts.
 *
 * Sanitizes fact content by entity-encoding `<` and `>` to prevent XML
 * injection into the system prompt. Facts that contain e.g.
 * `</project-recall><tool_use>` would otherwise break the prompt structure.
 */
function buildProjectRecallBlock(facts: Fact[]): string {
  const formatted = facts
    .map(formatFactForRecall)
    .map((s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;'))
    .join('\n\n---\n\n');
  return (
    `<project-recall>\n` +
    `These are facts from prior sessions about this project. They may be outdated. ` +
    `Verify claims against current file state before relying on them.\n\n` +
    `${formatted}\n` +
    `</project-recall>`
  );
}

/**
 * Inject relevant project facts into an `AgentConfig` as a `<project-recall>`
 * block stored in the dedicated `config.projectRecall` field.
 *
 * Only fires when `AFK_FACT_RECALL=1` (opt-in). Skips subagent contexts
 * (`config.parentSessionId` set) — recall is only meaningful for top-level
 * sessions. Returns config unchanged when no relevant facts are found.
 *
 * The block is stored in `config.projectRecall` — a field separate from
 * `config.hotMemory` and `config.episodeRecall` — so the provider can place
 * it in the volatile tail of the system prompt (after `# Environment`, before
 * `episodeRecall`), keeping the stable prefix cache intact.
 *
 * Does not mutate the original config — returns a shallow copy when changed.
 *
 * @param config    - The agent configuration to augment.
 * @param memoryDir - Override the memory directory (defaults to `getMemoryDir()`).
 * @param cwd       - Override the working directory (defaults to `config.cwd`).
 * @param store     - Pre-constructed MemoryStore to avoid opening a second
 *                    SQLite handle when the caller already owns one.
 */
/** Options accepted by {@link injectProjectRecall}. */
export interface InjectProjectRecallOpts {
  /** When true, skip project recall entirely — mirrors the `--no-recall` CLI flag. (#5819) */
  noRecall?: boolean;
}

export function injectProjectRecall(
  config: AgentConfig,
  memoryDir?: string,
  cwd?: string,
  store?: MemoryStore,
  opts?: InjectProjectRecallOpts,
): AgentConfig {
  // Gate: opt-in only (AFK_FACT_RECALL=1), and skip subagent forks.
  if (env.AFK_FACT_RECALL !== '1') return config;
  if (config.parentSessionId) return config;
  // Per-session suppression: --no-recall disables both episode and project recall. (#5819)
  if (opts?.noRecall === true) return config;

  // Resolve the project name from cwd → config.cwd → process.cwd(). A worktree
  // must search for its project, not for its own folder name (#6050).
  const effectiveCwd = cwd ?? config.cwd ?? process.cwd();
  const projectName = resolveProjectNameSync(effectiveCwd);
  if (!projectName || projectName === '.' || projectName === '/') return config;

  // Open the memory store if one was not provided.
  let ownedStore: MemoryStore | undefined;
  let activeStore: MemoryStore;
  try {
    if (store) {
      activeStore = store;
    } else {
      const dir = memoryDir ?? getMemoryDir();
      ownedStore = new MemoryStore(dir);
      activeStore = ownedStore;
    }

    // Wrap in double-quotes so FTS5 treats this as a phrase query, not a
    // bare term — prevents SqliteError on hyphenated/dotted project names
    // (e.g. "agent-afk" would otherwise be parsed as `agent` MINUS `afk`).
    const ftsQuery = `"${projectName.replace(/"/g, '""')}"`;
    // Exclude episode-category facts inside the query (they are handled by
    // episodeRecall). Filtering after the search let episodes crowd real facts
    // out of the LIMIT window and bumped access counts on discarded rows.
    const facts: Fact[] = activeStore.searchFacts(ftsQuery, {
      limit: PROJECT_RECALL_CAP,
      excludeCategory: 'episode',
    });

    if (facts.length === 0) return config;

    debugLog('project-recall', `injected ${facts.length} fact(s), project=${projectName}`);

    // Token-cap trim: remove facts from the end until the block fits.
    let capped = facts.slice();
    let block = buildProjectRecallBlock(capped);
    while (capped.length >= 1 && estimateTokens(block) > PROJECT_RECALL_TOKEN_CAP) {
      capped = capped.slice(0, -1);
      block = buildProjectRecallBlock(capped);
    }
    if (capped.length === 0) return config;

    // Store in dedicated projectRecall field — NOT appended to hotMemory or episodeRecall.
    return { ...config, projectRecall: block };
  } catch (err) {
    debugLog('project-recall', `error loading project recall (non-fatal): ${String(err)}`);
    return config;
  } finally {
    ownedStore?.close();
  }
}
