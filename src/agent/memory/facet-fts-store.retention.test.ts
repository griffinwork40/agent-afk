/** User-turn excerpts are deleted with their session file; the rest of the row stays. */
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFacetCacheDir, getMemoryDir, getSessionsDir } from '../../paths.js';
import { writeRecord } from '../outcomes/store.js';
import { sweepSessionSidecars } from '../session-sidecar-sweep.js';
import { FacetFtsStore } from './facet-fts-store.js';
import { reindexSessionFacet } from './facet-fts-store.reindex.js';
import { CLEAR_BATCH_ROWS } from './facet-fts-store.retention.js';
import { MemoryStore } from './memory-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const V3 = 'facets-fts.v4.db';
const sidecar = (id: string): string => join(getSessionsDir(), `${id}.json`);

function writeSidecar(id: string, turn: string, ageDays = 0): void {
  writeFileSync(sidecar(id), JSON.stringify({
    savedAt: Date.now() - ageDays * DAY_MS, cwd: 'kiwidir', turns: [{ user: 'hello' }, { user: turn }],
  }));
}

function writeOutcome(id: string): void {
  writeRecord({
    schema_version: 1, session_id: id, label: 'unknown', confidence: 0,
    state: 'provisional', settles_after: null, session_kind: 'mutating', self_report: 'none',
    artifacts: { commits: [], prs: [], repo: null }, votes: [], history: [],
    outcomes: {
      schemaVersion: 1, cwd: 'workspace', startHead: null, endHead: null,
      commits: [{ source: 'git_log', repo: 'workspace', sha: 'abcdef1', subject: 'Add quasarsubject' }],
      prs: [], filesChanged: [], filesChangedTruncated: false, schedules: [], services: [], terminalState: null,
    },
  });
}

/** Cache a facet and index it together with its session file. */
function indexSession(id: string, turn: string, ageDays = 0): void {
  writeSidecar(id, turn, ageDays);
  writeFileSync(join(getFacetCacheDir(), `${id}.json`), JSON.stringify({
    session_id: id, brief_summary: 'mangosummary', underlying_goal: 'papayagoal',
    decisions: ['lycheedecision'], evidence_pointers: ['src/fig-path.ts'],
  }));
  reindexSessionFacet(id);
}

function hits(query: string): (string | undefined)[] {
  const store = new FacetFtsStore(getMemoryDir());
  try {
    return store.search(query).map((r) => r.source_session);
  } finally {
    store.close();
  }
}

function withDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(join(getMemoryDir(), V3));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const heldExcerpts = (): number => withDb((db) =>
  db.prepare("SELECT count(*) FROM facets_index WHERE user_text <> ''").pluck().get() as number);

function expectErased(word: string): void {
  withDb((db) => {
    expect(JSON.stringify(db.prepare('SELECT * FROM facets_index').all())).not.toContain(word);
    db.exec('CREATE VIRTUAL TABLE temp.vocab USING fts5vocab(main, facets_fts, row)');
    expect(db.prepare('SELECT term FROM temp.vocab WHERE term = ?').all(word)).toEqual([]);
    // The FTS index still agrees with the content table.
    db.exec("INSERT INTO facets_fts(facets_fts, rank) VALUES ('integrity-check', 1)");
  });
}

beforeEach(() => {
  for (const dir of [getMemoryDir(), getSessionsDir(), getFacetCacheDir()]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('excerpts are deleted when cleanup deletes the session file', () => {
  it.each(['age', 'count'] as const)('by %s, keeping the rest of the row', async (route) => {
    if (route === 'count') vi.stubEnv('AFK_SESSION_MAX_COUNT', '1');
    writeOutcome('s-old');
    indexSession('s-old', 'pulsarturn', route === 'age' ? 40 : 2);
    indexSession('s-new', 'cometturn', 1);
    expect(hits('pulsarturn')).toEqual(['s-old']);

    const result = await sweepSessionSidecars({ force: true });

    expect([result.evictedAge, result.evictedCount]).toEqual(route === 'age' ? [1, 0] : [0, 1]);
    expect(hits('pulsarturn')).toEqual([]);
    expectErased('pulsarturn');
    expect(hits('cometturn')).toEqual(['s-new']);
    for (const kept of ['mangosummary', 'papayagoal', 'lycheedecision', 'fig-path', 'kiwidir', 'quasarsubject']) {
      expect(hits(kept), kept).toContain('s-old');
    }
  });

  it('leaves no copy of the text in the database files', async () => {
    const words = Array.from({ length: 400 }, (_, i) => `zq${(i * 7919 + 46656).toString(36)}pulsar`);
    // The -shm file holds no page content, and reading it fails on Windows while it is locked.
    const bytes = (): string => readdirSync(getMemoryDir()).filter((f) => /\.db(-wal)?$/.test(f))
      .map((f) => readFileSync(join(getMemoryDir(), f)).toString('latin1')).join('\n');
    // Keep a connection open, so the WAL is not simply removed by the last close.
    const reader = new FacetFtsStore(getMemoryDir());
    try {
      indexSession('s-old', words.join(' '), 40);
      expect(bytes()).toContain(words[10]);
      await sweepSessionSidecars({ force: true });
      const left = bytes();
      expect(words.filter((w) => left.includes(w))).toEqual([]);
    } finally {
      reader.close();
    }
  });
});

describe('excerpts whose session file is already gone', () => {
  it('are cleared by later opens, at most one batch each', () => {
    const total = CLEAR_BATCH_ROWS + 1;
    for (let i = 0; i < total; i++) {
      indexSession(`s-${i}`, 'pulsarturn');
      rmSync(sidecar(`s-${i}`));
    }
    expect(heldExcerpts()).toBe(total);
    new MemoryStore().close();
    expect(heldExcerpts()).toBe(1);
    new MemoryStore().close();
    expect(heldExcerpts()).toBe(0);
    expectErased('pulsarturn');
  });

  it('are kept when the session directory cannot be read', () => {
    indexSession('s-kept', 'pulsarturn');
    rmSync(getSessionsDir(), { recursive: true });
    writeFileSync(getSessionsDir(), ''); // Listing it fails with ENOTDIR.
    try {
      new MemoryStore().close();
      expect(hits('pulsarturn')).toEqual(['s-kept']);
    } finally {
      rmSync(getSessionsDir());
    }
  });
});

describe('indexing after excerpts are cleared', () => {
  async function sweptSession(): Promise<void> {
    writeOutcome('s-old');
    indexSession('s-old', 'pulsarturn', 40);
    await sweepSessionSidecars({ force: true });
  }

  it('neither a re-index nor a backfill restores them or loses outcome text', async () => {
    await sweptSession();
    reindexSessionFacet('s-old');
    withDb((db) => db.exec('DELETE FROM facets_backfilled'));
    const memory = new MemoryStore();
    try {
      memory.indexFacet({ session_id: 's-old', brief_summary: 'thin' });
    } finally {
      memory.close();
    }
    expect(hits('pulsarturn')).toEqual([]);
    for (const kept of ['quasarsubject', 'kiwidir', 'mangosummary']) expect(hits(kept), kept).toEqual(['s-old']);
  });

  it('a resumed session is indexed again, even before its outcome record is readable', async () => {
    await sweptSession();
    // sources: 2 is a projection that saw the new session file but no outcome record.
    const store = new FacetFtsStore(getMemoryDir());
    try {
      store.indexFacet({
        session_id: 's-old', brief_summary: 'resumed', underlying_goal: '', primary_success: '', decisions: '',
        user_text: 'cometturn', sidecar_id: 's-old', sources: 2,
      });
    } finally {
      store.close();
    }
    expect(hits('cometturn')).toEqual(['s-old']);
    expect(hits('quasarsubject')).toEqual(['s-old']);
    // Its new session file keeps the new excerpts alive.
    writeSidecar('s-old', 'cometturn');
    new MemoryStore().close();
    expect(hits('cometturn')).toEqual(['s-old']);
  });
});

describe('index failures never break the sweep', () => {
  it('a locked index is skipped and cleared by a later open', async () => {
    indexSession('s-old', 'pulsarturn', 40);
    const db = new Database(join(getMemoryDir(), V3));
    try {
      db.exec('BEGIN IMMEDIATE');
      expect(await sweepSessionSidecars({ force: true })).toMatchObject({ skipped: false, evictedAge: 1 });
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
    expect(hits('pulsarturn')).toEqual(['s-old']);
    new MemoryStore().close();
    expect(hits('pulsarturn')).toEqual([]);
  });

  it('an index that cannot be opened does not change the sweep result', async () => {
    mkdirSync(join(getMemoryDir(), V3)); // A directory where the database file belongs.
    writeSidecar('s-old', 'pulsarturn', 40);
    expect(await sweepSessionSidecars({ force: true })).toMatchObject({ evictedAge: 1, remaining: 0 });
    expect(existsSync(sidecar('s-old'))).toBe(false);
  });
});
