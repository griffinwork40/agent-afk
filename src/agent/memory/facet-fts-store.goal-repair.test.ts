/** Goals cut at 1,000 characters by facets cached before v17 are restored from the session file (#6089). */
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSessionsDir } from '../../paths.js';
import * as jsonFile from '../../utils/json-file.js';
import { deriveSessionFacet } from '../facets/derive.js';
import { FacetFtsStore } from './facet-fts-store.js';
import { MemoryStore } from './memory-store.js';

// Past the 2,048-character per-turn excerpt too, so only the goal can match "zebrafinch".
const PROMPT = `Migrate the billing service. ${'Keep every invoice intact. '.repeat(150)}Finish with zebrafinch.`;
const CUT = PROMPT.slice(0, 1000);

let root: string;
let memoryDir: string;
let cacheDir: string;
const sidecar = (id: string): string => join(getSessionsDir(), `${id}.json`);

/** A session file and the facet that a v16 binary cached for it. */
function writeSession(id: string): void {
  const session = {
    sessionId: id, model: 'test', startedAt: 1_700_000_000_000, savedAt: 1_700_000_060_000, totalTurns: 1,
    turns: [{ user: PROMPT, assistant: 'Working on it.' }],
  };
  writeFileSync(sidecar(id), JSON.stringify(session));
  writeFileSync(join(cacheDir, `${id}.json`), JSON.stringify({
    ...deriveSessionFacet(session, { sourceSessionPath: sidecar(id) }),
    facet_version: 16, underlying_goal: CUT, first_prompt: CUT,
  }));
}

/** Rows a binary without the repair indexed live, from both enrichment sources. */
function indexAsBefore(ids: string[], goal = CUT): void {
  const store = new FacetFtsStore(memoryDir);
  try {
    for (const id of ids) {
      store.indexFacet({
        session_id: id, brief_summary: 'billing summary', underlying_goal: goal, primary_success: 'live success',
        decisions: 'patched decision', start_time: '2024-01-02T03:04:05.000Z', cwd: 'live-only-cwd',
        extra_text: 'live-branch', outcome_text: 'live commit subject', user_text: 'live excerpt',
        sidecar_id: id, sources: 3,
      });
    }
  } finally {
    store.close();
  }
}

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(memoryDir, 'facets-fts.v3.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const row = (id: string): Record<string, unknown> => withDb((db) => {
  const { text_blob: _generated, ...rest } =
    db.prepare('SELECT * FROM facets_index WHERE session_id = ?').get(id) as Record<string, unknown>;
  return rest;
});

const open = (): void => new MemoryStore(memoryDir, cacheDir).close();

function hits(query: string): (string | undefined)[] {
  const store = new FacetFtsStore(memoryDir);
  try {
    return store.search(query).map((r) => r.source_session);
  } finally {
    store.close();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afk-goal-repair-'));
  memoryDir = join(root, 'memory');
  cacheDir = join(root, 'facets');
  for (const dir of [memoryDir, cacheDir, getSessionsDir()]) mkdirSync(dir, { recursive: true });
  vi.spyOn(performance, 'now').mockReturnValue(0); // The time budget must not depend on machine speed.
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('goals cut before facet v17', () => {
  it('are indexed whole when a cached v16 facet is first backfilled', () => {
    writeSession('s-new');
    open();
    expect(row('s-new')['underlying_goal']).toBe(PROMPT);
    expect(hits('zebrafinch')).toEqual(['s-new']);
  });

  it('are repaired in an existing index, changing nothing else in the row', () => {
    writeSession('s-old');
    indexAsBefore(['s-old']);
    const before = row('s-old');
    expect(hits('zebrafinch')).toEqual([]);
    open();
    expect(hits('zebrafinch')).toEqual(['s-old']);
    expect(row('s-old')).toEqual({ ...before, underlying_goal: PROMPT });
  });

  it('keep the old row when the session file is gone, and are not looked at again', () => {
    writeSession('s-gone');
    indexAsBefore(['s-gone']);
    rmSync(sidecar('s-gone'));
    open();
    // The excerpt goes with its session file (existing retention rule); the rest stays.
    expect(row('s-gone')).toMatchObject({
      underlying_goal: CUT, cwd: 'live-only-cwd', decisions: 'patched decision', outcome_text: 'live commit subject',
    });
    expect(hits('billing')).toEqual(['s-gone']);
    const read = vi.spyOn(jsonFile, 'readJsonFileLoose');
    open();
    expect(read).not.toHaveBeenCalled();
  });

  it('do not overwrite a row that was indexed again since', () => {
    writeSession('s-newer');
    indexAsBefore(['s-newer'], 'newer goal');
    open();
    expect(row('s-newer')['underlying_goal']).toBe('newer goal');
  });

  it('are checked once per file, at most one batch per open', () => {
    const ids = Array.from({ length: 250 }, (_, i) => `s-${i}`);
    ids.forEach(writeSession);
    indexAsBefore(ids);
    const cut = (): unknown => withDb((db) =>
      db.prepare('SELECT count(*) FROM facets_index WHERE underlying_goal = ?').pluck().get(CUT));
    const read = vi.spyOn(jsonFile, 'readJsonFileLoose');
    open();
    expect(cut()).toBe(50);
    open();
    expect(cut()).toBe(0);
    expect(read).toHaveBeenCalledTimes(500); // Each cached facet and its session file, once.
    read.mockClear();
    open();
    expect(read).not.toHaveBeenCalled();
  });
});
