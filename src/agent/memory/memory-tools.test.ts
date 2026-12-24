/**
 * Tests for the memory_update hot-memory handler — the truncation-covenant
 * budget signal.
 *
 * The store-level truncation behavior is covered in `memory-store.test.ts`;
 * this file pins the HANDLER contract: a normal hot write reports usage, a
 * write at/above the soft-warn threshold attaches a warning, and an over-cap
 * write succeeds (never throws) with a truncation note pointing at the fact
 * archive.
 *
 * @module agent/memory/memory-tools.test
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { MemoryStore } from './memory-store.js';
import { createMemoryHandlers } from './memory-tools.js';
import { GOAL_FIELD_CAP_BYTES } from '../tools/handlers/_output-cap.js';
import type { ToolHandler } from '../tools/types.js';

let tmpDir: string;
let store: MemoryStore;
let update: ToolHandler;

const signal = new AbortController().signal;

beforeEach(() => {
  tmpDir = join(
    tmpdir(),
    `afk-memory-tools-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(tmpDir, { recursive: true });
  store = new MemoryStore(tmpDir);
  update = createMemoryHandlers(store, 'sess-1', 'test').get('memory_update')!;
});

afterEach(() => {
  store.close();
  if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
});

async function hotSet(content: string): Promise<Record<string, unknown>> {
  const res = await update({ target: 'hot', action: 'set', content }, signal);
  expect(res.isError).toBeFalsy();
  return JSON.parse(res.content) as Record<string, unknown>;
}

describe('memory_update — hot memory budget signal', () => {
  it('reports usage on a normal hot write (no warning, no truncation)', async () => {
    const parsed = await hotSet('# identity: Griffin — prefers pnpm');
    expect(parsed['saved']).toBe(true);
    expect(parsed['target']).toBe('hot');
    const usage = parsed['usage'] as Record<string, unknown>;
    expect(usage['maxTokens']).toBe(1500);
    expect(typeof usage['pct']).toBe('number');
    expect(parsed['truncated']).toBeUndefined();
    expect(parsed['warning']).toBeUndefined();
  });

  it('attaches a soft warning at/above 80% of the cap', async () => {
    const parsed = await hotSet('a'.repeat(4500)); // ~86% of 5250
    const usage = parsed['usage'] as Record<string, unknown>;
    expect(parsed['truncated']).toBeUndefined();
    expect(usage['pct'] as number).toBeGreaterThanOrEqual(80);
    expect(typeof parsed['warning']).toBe('string');
    expect(parsed['warning'] as string).toContain('fact archive');
  });

  it('over-cap write succeeds (no throw) with a truncation note → fact archive', async () => {
    const parsed = await hotSet('a'.repeat(6000));
    expect(parsed['saved']).toBe(true);
    expect(parsed['truncated']).toBe(true);
    expect(parsed['note'] as string).toContain('target:"fact"');
    expect(store.loadHot()!.length).toBeLessThanOrEqual(5250);
  });

  it('rejects a hot write with action other than "set"', async () => {
    const res = await update(
      { target: 'hot', action: 'supersede', content: 'x' },
      signal,
    );
    expect(res.isError).toBe(true);
  });
});

// ── memory_search — goal-field cap (#6020) ─────────────────────────

describe('memory_search — goal-field cap', () => {
  let capStore: MemoryStore;
  let capDir: string;
  let search: ToolHandler;
  const sig = new AbortController().signal;

  beforeEach(() => {
    capDir = join(tmpdir(), `afk-search-cap-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(capDir, { recursive: true });
    capStore = new MemoryStore(capDir);
    search = createMemoryHandlers(capStore, 'sess-cap', 'test').get('memory_search')!;
  });

  afterEach(() => {
    capStore.close();
    if (existsSync(capDir)) rmSync(capDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('caps content of a type:session result to GOAL_FIELD_CAP_BYTES (gate off)', async () => {
    const bigContent = 'S'.repeat(GOAL_FIELD_CAP_BYTES + 500);
    vi.spyOn(capStore, 'search').mockReturnValue([
      { type: 'session', content: bigContent, created_at: '2026-01-01T00:00:00.000Z', confidence: 1 },
    ]);
    const res = await search({ query: 'anything' }, sig);
    const results = JSON.parse(res.content) as Array<{ content: string }>;
    expect(Buffer.byteLength(results[0]!.content, 'utf8')).toBeLessThanOrEqual(GOAL_FIELD_CAP_BYTES);
    expect(results[0]!.content).toContain('bytes truncated');
  });

  it('caps content of a category:episode fact to GOAL_FIELD_CAP_BYTES (gate off)', async () => {
    const bigContent = `[episode:x]\ngoal: ${'E'.repeat(GOAL_FIELD_CAP_BYTES + 500)}`;
    vi.spyOn(capStore, 'search').mockReturnValue([
      { type: 'fact', category: 'episode', content: bigContent, created_at: '2026-01-01T00:00:00.000Z', confidence: 1 },
    ]);
    const res = await search({ query: 'anything' }, sig);
    const results = JSON.parse(res.content) as Array<{ content: string }>;
    expect(Buffer.byteLength(results[0]!.content, 'utf8')).toBeLessThanOrEqual(GOAL_FIELD_CAP_BYTES);
  });

  it('leaves a non-episode fact content untouched regardless of size (gate off)', async () => {
    const content = 'P'.repeat(GOAL_FIELD_CAP_BYTES + 500);
    vi.spyOn(capStore, 'search').mockReturnValue([
      { type: 'fact', category: 'preference', content, created_at: '2026-01-01T00:00:00.000Z', confidence: 1 },
    ]);
    const res = await search({ query: 'anything' }, sig);
    const results = JSON.parse(res.content) as Array<{ content: string }>;
    // preference content is NOT capped
    expect(results[0]!.content).toBe(content);
  });

  it('caps session rows and episode facts when the evidence gate is on', async () => {
    const evidence = await import('./memory-evidence.js');
    vi.spyOn(evidence, 'evidenceGateEnabled').mockReturnValue(true);
    const content = 'G'.repeat(GOAL_FIELD_CAP_BYTES + 200);
    const row = { content, created_at: '2026-01-01T00:00:00.000Z', confidence: 1 };
    vi.spyOn(capStore, 'search').mockReturnValue([
      { type: 'session', ...row },
      { type: 'fact', category: 'episode', ...row },
    ]);
    const res = await search({ query: 'anything' }, sig);
    const results = JSON.parse(res.content) as Array<{ content: string; verification?: string }>;
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.verification).toBeDefined(); // present only when the gate is on
      expect(Buffer.byteLength(r.content, 'utf8')).toBeLessThanOrEqual(GOAL_FIELD_CAP_BYTES);
    }
  });
});

describe('memory_update — degraded store (schema too new)', () => {
  let degradedDir: string;
  let degradedStore: MemoryStore;
  let degradedUpdate: ToolHandler;

  beforeEach(() => {
    degradedDir = join(
      tmpdir(),
      `afk-memory-degraded-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(degradedDir, { recursive: true });
    // Stamp user_version = 7 (above SCHEMA_VERSION = 6) so the store
    // treats the DB as written by a newer build and enters degraded mode.
    const seed = new Database(join(degradedDir, 'memory.db'));
    seed.pragma('user_version = 7');
    seed.close();
    degradedStore = new MemoryStore(degradedDir);
    degradedUpdate = createMemoryHandlers(degradedStore, 'sess-degraded', 'test').get('memory_update')!;
  });

  afterEach(() => {
    degradedStore.close();
    if (existsSync(degradedDir)) rmSync(degradedDir, { recursive: true, force: true });
  });

  it('isDegraded is true after schema-version mismatch', () => {
    expect(degradedStore.isDegraded).toBe(true);
    expect(degradedStore.schemaVersionWarning).toContain('restart');
  });

  it('storeFact via handler returns isError:true in degraded mode', async () => {
    const res = await degradedUpdate(
      { target: 'fact', action: 'set', category: 'preference', content: 'test fact' },
      signal,
    );
    expect(res.isError).toBe(true);
    expect(res.content).toContain('restart');
  });

  it('supersedeFact via handler returns isError:true in degraded mode', async () => {
    const res = await degradedUpdate(
      { target: 'fact', action: 'supersede', supersedes: 1, content: 'updated fact' },
      signal,
    );
    expect(res.isError).toBe(true);
    expect(res.content).toContain('restart');
  });

  it('removeFact via handler returns isError:true in degraded mode', async () => {
    const res = await degradedUpdate(
      { target: 'fact', action: 'remove', id: 1 },
      signal,
    );
    expect(res.isError).toBe(true);
    expect(res.content).toContain('restart');
  });
});
