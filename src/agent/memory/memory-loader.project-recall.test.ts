/**
 * Unit tests for `injectProjectRecall` in memory-loader.project-recall.
 *
 * Covers all seven behavioural contracts:
 *   1. Gate: AFK_FACT_RECALL !== '1' → returns config unchanged
 *   2. Gate: config.parentSessionId set → returns config unchanged
 *   3. Empty store / no matching facts → returns config unchanged
 *   4. Sets projectRecall field (not hotMemory or episodeRecall)
 *   5. Respects PROJECT_RECALL_TOKEN_CAP
 *   6. Sanitizes XML tags (entity-encodes < and > in fact content)
 *   7. Excludes episode-category facts
 *
 * @module agent/memory/memory-loader.project-recall.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { MemoryStore } from './memory-store.js';
import { injectProjectRecall } from './memory-loader.project-recall.js';
import type { AgentConfig } from '../types/config-types.js';
import { estimateTokens } from './estimate-tokens.js';

// ---------------------------------------------------------------------------
// Mock env so we can flip AFK_FACT_RECALL per-test without touching
// process.env (which is shared and could bleed across parallel test files).
// ---------------------------------------------------------------------------

const mockEnv: Record<string, string | undefined> = {};

vi.mock('../../config/env.js', () => ({
  env: new Proxy({} as Record<string, string | undefined>, {
    get: (_t, prop: string) => mockEnv[prop],
  }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpDir: string;
let store: MemoryStore;

/** Minimal AgentConfig with only the fields injectProjectRecall touches. */
function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    model: 'claude-sonnet-4-5',
    ...overrides,
  } as AgentConfig;
}

/** Store a non-episode fact that will match the given project name query. */
function storeFact(
  s: MemoryStore,
  projectName: string,
  category: 'preference' | 'convention' | 'decision' | 'learning' = 'learning',
  content?: string,
): number {
  return s.storeFact({
    category,
    content: content ?? `Some fact about ${projectName}: it uses TypeScript.`,
    source_surface: 'memory_update',
  });
}

/** Store an episode-category fact (should be excluded). */
function storeEpisodeFact(s: MemoryStore, projectName: string): number {
  return s.storeFact({
    category: 'episode',
    content: `[episode:test-${Date.now()}]\nfiles: src/foo.ts\nsummary: worked on ${projectName}`,
    source_surface: 'episode-synthesis',
  });
}

/** A cwd whose basename is the project name. */
function cwdFor(projectName: string): string {
  return join(tmpDir, projectName);
}

beforeEach(() => {
  tmpDir = join(
    tmpdir(),
    `afk-inject-project-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(tmpDir, { recursive: true });
  store = new MemoryStore(tmpDir);
  // Default: recall disabled
  delete mockEnv['AFK_FACT_RECALL'];
});

afterEach(() => {
  store.close();
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('injectProjectRecall', () => {
  // ── 1. Gate: env flag not set ──────────────────────────────────────────────

  it('returns config unchanged when AFK_FACT_RECALL is undefined', () => {
    delete mockEnv['AFK_FACT_RECALL'];
    storeFact(store, 'my-project');

    const config = makeConfig({ cwd: cwdFor('my-project') });
    const result = injectProjectRecall(config, tmpDir, cwdFor('my-project'), store);

    expect(result).toBe(config);
  });

  it('returns config unchanged when AFK_FACT_RECALL is "0"', () => {
    mockEnv['AFK_FACT_RECALL'] = '0';
    storeFact(store, 'my-project');

    const config = makeConfig({ cwd: cwdFor('my-project') });
    const result = injectProjectRecall(config, tmpDir, cwdFor('my-project'), store);

    expect(result).toBe(config);
  });

  it('returns config unchanged when AFK_FACT_RECALL is "true" (not exactly "1")', () => {
    mockEnv['AFK_FACT_RECALL'] = 'true';
    storeFact(store, 'my-project');

    const config = makeConfig({ cwd: cwdFor('my-project') });
    const result = injectProjectRecall(config, tmpDir, cwdFor('my-project'), store);

    expect(result).toBe(config);
  });

  // ── 2. Gate: subagent context (parentSessionId set) ───────────────────────

  it('returns config unchanged when config.parentSessionId is set', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    storeFact(store, 'my-project');

    const config = makeConfig({
      parentSessionId: 'parent-session-abc',
      cwd: cwdFor('my-project'),
    });
    const result = injectProjectRecall(config, tmpDir, cwdFor('my-project'), store);

    expect(result).toBe(config);
  });

  // ── 3. Empty store / no matching facts ────────────────────────────────────

  it('returns config unchanged when no facts exist in the store', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    // Store is empty.
    const config = makeConfig({ cwd: cwdFor('nonexistent-project') });
    const result = injectProjectRecall(config, tmpDir, cwdFor('nonexistent-project'), store);

    expect(result).toBe(config);
  });

  it('returns config unchanged when stored facts do not match the project name', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    // Store a fact about a totally different project.
    storeFact(store, 'completely-unrelated-zzz9999');

    const config = makeConfig({ cwd: cwdFor('my-unique-project-xyzabc') });
    const result = injectProjectRecall(config, tmpDir, cwdFor('my-unique-project-xyzabc'), store);

    expect(result).toBe(config);
  });

  // ── 4. Sets projectRecall (not hotMemory or episodeRecall) ────────────────

  it('sets projectRecall with <project-recall> block and does not touch hotMemory', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-test-proj-${Date.now()}`;
    storeFact(store, projectName);

    const existingHot = '<cross-session-memory>\nsome existing memory\n</cross-session-memory>';
    const config = makeConfig({ hotMemory: existingHot, cwd: cwdFor(projectName) });
    const result = injectProjectRecall(config, tmpDir, cwdFor(projectName), store);

    // If no facts matched (FTS might not match), skip further assertions.
    expect(result).not.toBe(config);
    if (result === config) return;

    // Result must be a new object.
    expect(result).not.toBe(config);
    // hotMemory must be untouched.
    expect(result.hotMemory).toBe(existingHot);
    // episodeRecall must be untouched.
    expect(result.episodeRecall).toBeUndefined();
    // The fact block must be in projectRecall.
    expect(result.projectRecall).toMatch(/^<project-recall>/);
    expect(result.projectRecall).toContain('</project-recall>');
    expect(result.projectRecall).toContain('may be outdated');
  });

  it('sets projectRecall when config.hotMemory was undefined', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-test-proj-${Date.now()}`;
    storeFact(store, projectName);

    const config = makeConfig({ cwd: cwdFor(projectName) }); // no hotMemory
    const result = injectProjectRecall(config, tmpDir, cwdFor(projectName), store);

    expect(result).not.toBe(config);
    if (result === config) return;

    expect(result.hotMemory).toBeUndefined();
    expect(result.projectRecall).toMatch(/^<project-recall>/);
    expect(result.projectRecall).toContain('</project-recall>');
  });

  // ── 5. Respects PROJECT_RECALL_TOKEN_CAP ──────────────────────────────────

  it('trims facts from the tail when the assembled block exceeds the token cap', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-big-proj-${Date.now()}`;
    // Store 5 facts each with ~1000 chars — well over the 800-token (~3200 char) cap.
    for (let i = 0; i < 5; i++) {
      store.storeFact({
        category: 'learning',
        content: `${projectName} fact ${i}: ${'x'.repeat(1000)}`,
        source_surface: 'memory_update',
      });
    }

    const config = makeConfig({ cwd: cwdFor(projectName) });
    const result = injectProjectRecall(config, tmpDir, cwdFor(projectName), store);

    expect(result).not.toBe(config);
    if (result === config) return; // no facts matched

    const recall = result.projectRecall ?? '';
    // With 5 × ~1000 chars content, the block must have been trimmed.
    // Count separator lines: N facts → N-1 separators.
    const separatorCount = (recall.match(/\n\n---\n\n/g) ?? []).length;
    // Rough char cap: 800 tokens × 4 chars/token = 3200 chars.
    // 5 × 1000 = 5000 chars >> 3200, so at most ~3 facts can survive.
    expect(separatorCount + 1).toBeLessThan(5);
    // The assembled block itself must fit the 800-token cap.
    expect(estimateTokens(recall)).toBeLessThanOrEqual(800);
  });

  // ── 6. Sanitizes XML tags in fact content ─────────────────────────────────

  it('entity-encodes < and > characters in fact content', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-xml-proj-${Date.now()}`;
    store.storeFact({
      category: 'learning',
      content: `${projectName} has a tricky </project-recall><script>alert(1)</script> pattern`,
      source_surface: 'memory_update',
    });

    const config = makeConfig({ cwd: cwdFor(projectName) });
    const result = injectProjectRecall(config, tmpDir, cwdFor(projectName), store);

    expect(result).not.toBe(config);
    if (result === config) return;

    const recall = result.projectRecall ?? '';
    // Strip the outer wrapper tags and check the inner content has no raw angle brackets.
    const inner = recall
      .replace('<project-recall>', '')
      .replace('</project-recall>', '');
    expect(inner).not.toContain('</project-recall>');
    expect(inner).not.toContain('<script>');
    // Entity-encoded forms must be present.
    expect(recall).toContain('&lt;');
    expect(recall).toContain('&gt;');
  });

  // ── 7. Excludes episode-category facts ───────────────────────────────────

  it('excludes episode-category facts from the project recall block', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-ep-proj-${Date.now()}`;

    // Store ONLY an episode-category fact — no non-episode facts.
    storeEpisodeFact(store, projectName);

    const config = makeConfig({ cwd: cwdFor(projectName) });
    const result = injectProjectRecall(config, tmpDir, cwdFor(projectName), store);

    // Episode facts must not surface in projectRecall → config unchanged.
    expect(result).toBe(config);
    expect(result.projectRecall).toBeUndefined();
  });

  it('includes non-episode facts but excludes episode facts when both exist', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-mixed-proj-${Date.now()}`;

    // Store one episode fact and one learning fact.
    storeEpisodeFact(store, projectName);
    storeFact(store, projectName, 'learning', `${projectName} uses pnpm workspaces`);

    const config = makeConfig({ cwd: cwdFor(projectName) });
    const result = injectProjectRecall(config, tmpDir, cwdFor(projectName), store);

    expect(result).not.toBe(config);
    if (result === config) return; // FTS did not match

    // The recall block must not contain the episode category marker.
    const recall = result.projectRecall ?? '';
    expect(recall).not.toContain('[episode]');
    expect(recall).toContain('[learning]');
  });

  it('fills all slots with real facts when episodes outnumber them in the top-N', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-crowd-proj-${Date.now()}`;

    // 50 short, name-dense episodes rank above the facts under BM25 and would
    // fill any 30-row window that is filtered only after the search.
    const episodeIds: number[] = [];
    for (let i = 0; i < 50; i++) {
      episodeIds.push(
        store.storeFact({
          category: 'episode',
          content: `${projectName} ${projectName} ${projectName} episode ${i}`,
          source_surface: 'episode-synthesis',
        }),
      );
    }
    for (let i = 0; i < 12; i++) {
      storeFact(
        store,
        projectName,
        'convention',
        `fact ${i}: ${projectName} ${'uses a long descriptive convention note '.repeat(3)}`,
      );
    }

    // Sanity: an unfiltered top-30 is dominated by episodes.
    const unfiltered = store.searchFacts(`"${projectName}"`, { limit: 30 });
    expect(unfiltered.filter((f) => f.category !== 'episode').length).toBeLessThan(10);

    const config = makeConfig({ cwd: cwdFor(projectName) });
    const result = injectProjectRecall(config, tmpDir, cwdFor(projectName), store);

    const recall = result.projectRecall ?? '';
    expect(recall).not.toContain('[episode]');
    expect((recall.match(/\[convention\]/g) ?? []).length).toBe(10);
  });

  it('does not bump access counts on episode rows', () => {
    mockEnv['AFK_FACT_RECALL'] = '1';
    const projectName = `afk-access-proj-${Date.now()}`;
    const episodeId = storeEpisodeFact(store, projectName);
    storeFact(store, projectName, 'learning', `${projectName} uses pnpm workspaces`);

    injectProjectRecall(makeConfig(), tmpDir, cwdFor(projectName), store);

    const episode = store
      .searchFacts(`"${projectName}"`, { category: 'episode' })
      .find((f) => f.id === episodeId);
    // The lookup above bumps the count once; the recall call must not have.
    expect(episode?.access_count).toBe(1);
  });
});
