/**
 * Unit tests for the content-addressed artifact registry (#1415).
 *
 * All tests run under an isolated temp directory — no real ~/.afk writes.
 *
 * @module agent/artifact-registry/store.test
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  artifactPut,
  artifactGet,
  artifactList,
  artifactRead,
  artifactCount,
  compactIndex,
  listStoreBlobs,
  sweepExpiredArtifactBlobs,
} from './store.js';
import {
  getArtifactStoreDir,
  getArtifactIndexPath,
} from '../../paths.artifact.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpDir: string;
let storeDir: string;
let indexPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(os.tmpdir(), 'afk-artifact-'));
  storeDir = getArtifactStoreDir(tmpDir);
  indexPath = getArtifactIndexPath(tmpDir);
  mkdirSync(storeDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// artifactPut — inline content
// ---------------------------------------------------------------------------

describe('artifactPut — inline content', () => {
  it('returns a record with correct fields for Buffer content', async () => {
    const content = Buffer.from('hello artifact');
    const rec = await artifactPut(
      { content, media_type: 'text/plain', retention: 'session' },
      storeDir,
      indexPath,
    );

    expect(rec.id).toMatch(/^art_[0-9a-f]{32}$/);
    expect(rec.hash).toBe(sha256(content));
    expect(rec.size).toBe(content.length);
    expect(rec.media_type).toBe('text/plain');
    expect(rec.retention).toBe('session');
    expect(rec.inputs).toEqual([]);
    expect(rec.tags).toEqual({});
    expect(typeof rec.created_at).toBe('number');
    expect(rec.uri).toContain(storeDir);
    expect(existsSync(rec.uri)).toBe(true);
  });

  it('returns a record for string content', async () => {
    const rec = await artifactPut(
      { content: '# Report\n\nHello', media_type: 'text/markdown' },
      storeDir,
      indexPath,
    );
    expect(rec.media_type).toBe('text/markdown');
    expect(readFileSync(rec.uri, 'utf8')).toBe('# Report\n\nHello');
  });

  it('stores the blob with hash-based filename', async () => {
    const buf = Buffer.from('blob content');
    const rec = await artifactPut(
      { content: buf, media_type: 'text/plain' },
      storeDir,
      indexPath,
    );
    const expectedName = `${sha256(buf)}.txt`;
    expect(rec.uri).toContain(expectedName);
    expect(existsSync(rec.uri)).toBe(true);
  });

  it('is idempotent for identical content', async () => {
    const buf = Buffer.from('same bytes');
    const rec1 = await artifactPut(
      { content: buf, media_type: 'text/plain' },
      storeDir,
      indexPath,
    );
    const rec2 = await artifactPut(
      { content: buf, media_type: 'text/plain' },
      storeDir,
      indexPath,
    );
    expect(rec1.id).toBe(rec2.id);
    expect(rec1.hash).toBe(rec2.hash);
    expect(rec1.uri).toBe(rec2.uri);
    // Both writes recorded in index.
    expect(artifactCount(indexPath)).toBe(1); // last-write-wins dedup
  });

  it('accepts producer metadata', async () => {
    const rec = await artifactPut(
      {
        content: Buffer.from('x'),
        media_type: 'text/plain',
        producer: { session_id: 'sess-abc', tool_name: 'browser_screenshot' },
      },
      storeDir,
      indexPath,
    );
    expect(rec.producer.session_id).toBe('sess-abc');
    expect(rec.producer.tool_name).toBe('browser_screenshot');
  });

  it('stores inputs and tags', async () => {
    const dep = await artifactPut(
      { content: Buffer.from('dep'), media_type: 'text/plain' },
      storeDir,
      indexPath,
    );
    const rec = await artifactPut(
      {
        content: Buffer.from('derived'),
        media_type: 'text/plain',
        inputs: [dep.id],
        tags: { env: 'test', kind: 'report' },
      },
      storeDir,
      indexPath,
    );
    expect(rec.inputs).toEqual([dep.id]);
    expect(rec.tags).toEqual({ env: 'test', kind: 'report' });
  });

  it('applies permanent retention', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('keep me'), media_type: 'text/plain', retention: 'permanent' },
      storeDir,
      indexPath,
    );
    expect(rec.retention).toBe('permanent');
  });

  it('applies ttl retention', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('ttl me'), media_type: 'text/plain', retention: 'ttl:86400000' },
      storeDir,
      indexPath,
    );
    expect(rec.retention).toBe('ttl:86400000');
  });
});

// ---------------------------------------------------------------------------
// artifactPut — file path
// ---------------------------------------------------------------------------

describe('artifactPut — file path', () => {
  it('registers an existing file and copies content into the store', async () => {
    const src = join(tmpDir, 'source.txt');
    writeFileSync(src, 'file content');

    const rec = await artifactPut(
      { path: src, media_type: 'text/plain' },
      storeDir,
      indexPath,
    );

    expect(rec.size).toBe(12);
    expect(readFileSync(rec.uri, 'utf8')).toBe('file content');
    // Original file untouched.
    expect(readFileSync(src, 'utf8')).toBe('file content');
  });

  it('infers media type from file extension when not supplied', async () => {
    const src = join(tmpDir, 'screenshot.png');
    writeFileSync(src, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const rec = await artifactPut({ path: src }, storeDir, indexPath);
    // Falls back to raw ext when media_type is absent
    expect(rec.media_type).toBe('png');
  });
});

// ---------------------------------------------------------------------------
// artifactGet
// ---------------------------------------------------------------------------

describe('artifactGet', () => {
  it('retrieves a record by id', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('get me'), media_type: 'text/plain' },
      storeDir,
      indexPath,
    );
    const fetched = artifactGet(rec.id, indexPath);
    expect(fetched).toBeDefined();
    expect(fetched!.id).toBe(rec.id);
    expect(fetched!.hash).toBe(rec.hash);
  });

  it('returns undefined for an unknown id', () => {
    expect(artifactGet('art_0000000000000000', indexPath)).toBeUndefined();
  });

  it('returns undefined when the index does not exist', () => {
    expect(artifactGet('art_anything', join(tmpDir, 'nonexistent.jsonl'))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// artifactList
// ---------------------------------------------------------------------------

describe('artifactList', () => {
  it('returns all records when no filter is applied', async () => {
    await artifactPut({ content: Buffer.from('a'), media_type: 'text/plain' }, storeDir, indexPath);
    await artifactPut({ content: Buffer.from('b'), media_type: 'text/plain' }, storeDir, indexPath);
    await artifactPut({ content: Buffer.from('c'), media_type: 'text/plain' }, storeDir, indexPath);
    expect(artifactList(undefined, indexPath)).toHaveLength(3);
  });

  it('filters by session_id', async () => {
    await artifactPut(
      { content: Buffer.from('s1'), media_type: 'text/plain', producer: { session_id: 'sess-1' } },
      storeDir,
      indexPath,
    );
    await artifactPut(
      { content: Buffer.from('s2'), media_type: 'text/plain', producer: { session_id: 'sess-2' } },
      storeDir,
      indexPath,
    );
    const results = artifactList({ session_id: 'sess-1' }, indexPath);
    expect(results).toHaveLength(1);
    expect(results[0]!.producer.session_id).toBe('sess-1');
  });

  it('filters by media_type', async () => {
    await artifactPut({ content: Buffer.from('img'), media_type: 'image/png' }, storeDir, indexPath);
    await artifactPut({ content: Buffer.from('txt'), media_type: 'text/plain' }, storeDir, indexPath);
    const results = artifactList({ media_type: 'image/png' }, indexPath);
    expect(results).toHaveLength(1);
    expect(results[0]!.media_type).toBe('image/png');
  });

  it('filters by retention', async () => {
    await artifactPut({ content: Buffer.from('perm'), media_type: 'text/plain', retention: 'permanent' }, storeDir, indexPath);
    await artifactPut({ content: Buffer.from('sess'), media_type: 'text/plain', retention: 'session' }, storeDir, indexPath);
    expect(artifactList({ retention: 'permanent' }, indexPath)).toHaveLength(1);
    expect(artifactList({ retention: 'session' }, indexPath)).toHaveLength(1);
  });

  it('filters by since / until', async () => {
    const before = Date.now();
    await artifactPut({ content: Buffer.from('x'), media_type: 'text/plain' }, storeDir, indexPath);
    const after = Date.now();
    const results = artifactList({ since: before, until: after }, indexPath);
    expect(results).toHaveLength(1);
    expect(artifactList({ since: after + 1 }, indexPath)).toHaveLength(0);
  });

  it('filters by tag', async () => {
    await artifactPut(
      { content: Buffer.from('tagged'), media_type: 'text/plain', tags: { kind: 'report' } },
      storeDir,
      indexPath,
    );
    await artifactPut(
      { content: Buffer.from('other'), media_type: 'text/plain', tags: { kind: 'log' } },
      storeDir,
      indexPath,
    );
    const results = artifactList({ tag: { key: 'kind', value: 'report' } }, indexPath);
    expect(results).toHaveLength(1);
  });

  it('respects the limit option', async () => {
    for (let i = 0; i < 5; i++) {
      await artifactPut({ content: Buffer.from(`item-${i}`), media_type: 'text/plain' }, storeDir, indexPath);
    }
    expect(artifactList({ limit: 3 }, indexPath)).toHaveLength(3);
  });

  it('returns results sorted by created_at ascending', async () => {
    for (let i = 0; i < 3; i++) {
      await artifactPut({ content: Buffer.from(`ord-${i}`), media_type: 'text/plain' }, storeDir, indexPath);
    }
    const results = artifactList(undefined, indexPath);
    for (let i = 1; i < results.length; i++) {
      expect(results[i]!.created_at).toBeGreaterThanOrEqual(results[i - 1]!.created_at);
    }
  });

  it('returns empty array when index does not exist', () => {
    expect(artifactList(undefined, join(tmpDir, 'no.jsonl'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// artifactRead
// ---------------------------------------------------------------------------

describe('artifactRead', () => {
  it('returns the artifact content as a Buffer', async () => {
    const content = Buffer.from('read me back');
    const rec = await artifactPut({ content, media_type: 'text/plain' }, storeDir, indexPath);
    const back = await artifactRead(rec.id, indexPath);
    expect(back).toEqual(content);
  });

  it('throws for an unknown id', async () => {
    await expect(artifactRead('art_0000000000000000', indexPath)).rejects.toThrow(
      'Artifact not found: art_0000000000000000',
    );
  });
});

// ---------------------------------------------------------------------------
// artifactCount
// ---------------------------------------------------------------------------

describe('artifactCount', () => {
  it('returns 0 when the index does not exist', () => {
    expect(artifactCount(join(tmpDir, 'empty.jsonl'))).toBe(0);
  });

  it('returns the number of unique artifacts', async () => {
    await artifactPut({ content: Buffer.from('one'), media_type: 'text/plain' }, storeDir, indexPath);
    await artifactPut({ content: Buffer.from('two'), media_type: 'text/plain' }, storeDir, indexPath);
    expect(artifactCount(indexPath)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// compactIndex
// ---------------------------------------------------------------------------

describe('compactIndex', () => {
  it('rewrites the index keeping one record per id', async () => {
    const buf = Buffer.from('compact me');
    // Write same content twice to get two index lines for the same id.
    await artifactPut({ content: buf, media_type: 'text/plain' }, storeDir, indexPath);
    await artifactPut({ content: buf, media_type: 'text/plain' }, storeDir, indexPath);

    const rawBefore = readFileSync(indexPath, 'utf8').trim().split('\n');
    expect(rawBefore.length).toBe(2); // two lines (same id, two appends)

    await compactIndex(indexPath);

    const rawAfter = readFileSync(indexPath, 'utf8').trim().split('\n');
    expect(rawAfter.length).toBe(1); // compacted to one
    expect(JSON.parse(rawAfter[0]!).id).toBe(`art_${sha256(buf).slice(0, 32)}`);
  });

  it('is a no-op on an empty index', async () => {
    writeFileSync(indexPath, '');
    await compactIndex(indexPath);
    expect(readFileSync(indexPath, 'utf8')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// listStoreBlobs
// ---------------------------------------------------------------------------

describe('listStoreBlobs', () => {
  it('returns empty array when store dir does not exist', () => {
    expect(listStoreBlobs(join(tmpDir, 'nonexistent'))).toEqual([]);
  });

  it('returns blob filenames after puts', async () => {
    await artifactPut({ content: Buffer.from('blob1'), media_type: 'text/plain' }, storeDir, indexPath);
    await artifactPut({ content: Buffer.from('blob2'), media_type: 'text/plain' }, storeDir, indexPath);
    const blobs = listStoreBlobs(storeDir);
    expect(blobs).toHaveLength(2);
    expect(blobs.every((b) => /^[a-f0-9]{64}\.txt$/.test(b))).toBe(true);
  });

  it('does not include temp files', async () => {
    await artifactPut({ content: Buffer.from('real'), media_type: 'text/plain' }, storeDir, indexPath);
    // Simulate a leftover temp file.
    writeFileSync(join(storeDir, '.tmp-abcdef'), 'partial');
    const blobs = listStoreBlobs(storeDir);
    expect(blobs.every((b) => !b.startsWith('.'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// artifactPut — error paths
// ---------------------------------------------------------------------------

describe('artifactPut — error paths', () => {
  it('rejects when source path does not exist', async () => {
    await expect(
      artifactPut({ path: join(tmpDir, 'nonexistent.txt') }, storeDir, indexPath),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// artifactPut — retention preservation on re-registration (#6195)
// ---------------------------------------------------------------------------

describe('artifactPut — retention preservation on re-registration (#6195)', () => {
  it('keeps permanent retention when re-registered with a shorter ttl', async () => {
    const buf = Buffer.from('retention-overwrite-test-permanent');
    // First registration: permanent.
    const rec1 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'permanent' },
      storeDir,
      indexPath,
    );
    expect(rec1.retention).toBe('permanent');

    // Second registration of the identical bytes with a short TTL (simulates
    // browser-screenshot re-registering an artifact that was manually saved as
    // permanent).  artifactPut returns the caller's stated retention; the index
    // record (read via artifactGet) must reflect 'permanent' because readIndex
    // merges duplicates by longest-lived retention.
    const rec2 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:1000' },
      storeDir,
      indexPath,
    );
    expect(rec2.id).toBe(rec1.id);

    // The index record must reflect 'permanent' so the sweeper never expires it.
    const live = artifactGet(rec1.id, indexPath);
    expect(live?.retention).toBe('permanent');
  });

  it('keeps permanent retention when re-registered with session', async () => {
    const buf = Buffer.from('retention-overwrite-test-perm-vs-session');
    await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'permanent' },
      storeDir,
      indexPath,
    );
    const rec2 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'session' },
      storeDir,
      indexPath,
    );
    expect(artifactGet(rec2.id, indexPath)?.retention).toBe('permanent');
  });

  it('keeps session retention when re-registered with a ttl', async () => {
    const buf = Buffer.from('retention-overwrite-test-session-vs-ttl');
    await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'session' },
      storeDir,
      indexPath,
    );
    const rec2 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:5000' },
      storeDir,
      indexPath,
    );
    expect(artifactGet(rec2.id, indexPath)?.retention).toBe('session');
  });

  it('keeps the later-expiring ttl when both registrations are ttl', async () => {
    const buf = Buffer.from('retention-overwrite-test-ttl-vs-ttl');
    // First: ttl:10000 (expires at now + 10 s from its created_at).
    const rec1 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:10000' },
      storeDir,
      indexPath,
    );
    // Simulate a second registration 1 ms later with a shorter ttl.
    // The surviving retention should be ttl:10000 (longer expiry).
    const rec2 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:1000' },
      storeDir,
      indexPath,
    );
    expect(rec2.id).toBe(rec1.id);
    // The winning retention must be the one that expires later (rec1's ttl:10000).
    expect(artifactGet(rec1.id, indexPath)?.retention).toMatch(/^ttl:/);
    const live = artifactGet(rec1.id, indexPath)!;
    // The surviving record must not expire before rec1's absolute expiry.
    const survivingExpiry = live.created_at + parseInt(live.retention.slice(4), 10);
    const rec1Expiry = rec1.created_at + 10000;
    expect(survivingExpiry).toBeGreaterThanOrEqual(rec1Expiry);
  });

  it('keeps the incoming ttl when it expires later than the existing one', async () => {
    const buf = Buffer.from('retention-overwrite-test-ttl-longer-incoming');
    const rec1 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:1000' },
      storeDir,
      indexPath,
    );
    const rec2 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:99999' },
      storeDir,
      indexPath,
    );
    expect(rec2.id).toBe(rec1.id);
    // The index record must carry a ttl that expires no earlier than ttl:99999
    // from rec2's created_at (incoming wins because 99999 >> 1000).
    const live = artifactGet(rec1.id, indexPath)!;
    const liveMs = parseInt(live.retention.slice(4), 10);
    expect(live.created_at + liveMs).toBeGreaterThanOrEqual(rec2.created_at + 99999);
  });

  it('the sweeper never expires a permanent record re-registered with a ttl', async () => {
    const buf = Buffer.from('sweep-guard-permanent');
    await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'permanent' },
      storeDir,
      indexPath,
    );
    // Re-register the same bytes with an already-expired TTL.
    await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:1' },
      storeDir,
      indexPath,
    );
    // Even with a far-future "now" the record must survive.
    const sweepResult = await sweepExpiredArtifactBlobs(storeDir, indexPath, Date.now() + 999_999_999);
    expect(sweepResult.expiredEvicted).toBe(0);
    const live = artifactGet(`art_${createHash('sha256').update(buf).digest('hex').slice(0, 32)}`, indexPath);
    expect(live).toBeDefined();
    expect(live?.retention).toBe('permanent');
  });

  it('ttl expiry is exact: sweeper uses the rebased ms and does not push expiry forward', async () => {
    // Use a fixed fake "now" so time-dependent behaviour is deterministic.
    const t0 = 1_000_000;
    const t1 = t0 + 1; // 1 ms later — simulates a second registration

    // Register at t0 with ttl:5000 (expires at t0+5000 = 1_005_000).
    const buf = Buffer.from('ttl-rebase-exact-expiry-test');
    const rec1 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:5000' },
      storeDir,
      indexPath,
    );
    // Manually patch created_at to t0 so arithmetic is deterministic.
    const rawIndex = readFileSync(indexPath, 'utf8');
    writeFileSync(indexPath, rawIndex.replace(`"created_at":${rec1.created_at}`, `"created_at":${t0}`));

    // Register the same bytes again at t1 with ttl:1000 (expires at t1+1000 = 1_001_001).
    // ttl:5000 from t0 expires later (1_005_000 > 1_001_001) so it must win.
    const rec2 = await artifactPut(
      { content: buf, media_type: 'text/plain', retention: 'ttl:1000' },
      storeDir,
      indexPath,
    );
    // Patch rec2's created_at to t1.
    const raw2 = readFileSync(indexPath, 'utf8');
    writeFileSync(indexPath, raw2.replace(`"created_at":${rec2.created_at}`, `"created_at":${t1}`));

    const live = artifactGet(rec1.id, indexPath)!;
    expect(live).toBeDefined();
    // The surviving retention must be a ttl string.
    expect(live.retention).toMatch(/^ttl:/);
    const survivingMs = parseInt(live.retention.slice(4), 10);
    // Absolute expiry must equal t0+5000 exactly (no drift).
    expect(live.created_at + survivingMs).toBe(t0 + 5000);

    // Sweeper at t0+4999 must keep the record.
    const early = await sweepExpiredArtifactBlobs(storeDir, indexPath, t0 + 4999);
    expect(early.expiredEvicted).toBe(0);
    expect(artifactGet(rec1.id, indexPath)).toBeDefined();

    // Sweeper at t0+5000 must evict it.
    const atExpiry = await sweepExpiredArtifactBlobs(storeDir, indexPath, t0 + 5000);
    expect(atExpiry.expiredEvicted).toBe(1);
    expect(artifactGet(rec1.id, indexPath)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// artifactPut — concurrent identical content
// ---------------------------------------------------------------------------

describe('artifactPut — concurrent identical content', () => {
  it('produces a single blob and a single deduplicated index entry', async () => {
    const buf = Buffer.from('concurrent content');
    const opts = { content: buf, media_type: 'text/plain' } as const;
    const [r1, r2, r3] = await Promise.all([
      artifactPut({ ...opts }, storeDir, indexPath),
      artifactPut({ ...opts }, storeDir, indexPath),
      artifactPut({ ...opts }, storeDir, indexPath),
    ]);
    // All return the same id and blob path.
    expect(r1.id).toBe(r2.id);
    expect(r2.id).toBe(r3.id);
    expect(r1.uri).toBe(r2.uri);
    // Single blob on disk.
    const blobs = listStoreBlobs(storeDir);
    expect(blobs).toHaveLength(1);
    // Deduplicated index: readIndex last-write-wins → 1 entry.
    expect(artifactCount(indexPath)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// sweepExpiredArtifactBlobs (#1415 — retention enforcement)
// ---------------------------------------------------------------------------

describe('sweepExpiredArtifactBlobs', () => {
  it('returns zero counts when no artifacts exist', async () => {
    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath);
    expect(result.expiredEvicted).toBe(0);
    expect(result.orphansRemoved).toBe(0);
  });

  it('does not evict permanent artifacts', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('keep forever'), media_type: 'text/plain', retention: 'permanent' },
      storeDir,
      indexPath,
    );
    // Use a far-future "now" — permanent records must never be touched.
    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath, Date.now() + 999_999_999);
    expect(result.expiredEvicted).toBe(0);
    expect(artifactGet(rec.id, indexPath)).toBeDefined();
    expect(existsSync(rec.uri)).toBe(true);
  });

  it('does not evict session artifacts', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('session scoped'), media_type: 'text/plain', retention: 'session' },
      storeDir,
      indexPath,
    );
    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath, Date.now() + 999_999_999);
    expect(result.expiredEvicted).toBe(0);
    expect(artifactGet(rec.id, indexPath)).toBeDefined();
    expect(existsSync(rec.uri)).toBe(true);
  });

  it('evicts a ttl-expired artifact and removes its blob', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('short lived'), media_type: 'text/plain', retention: 'ttl:1000' },
      storeDir,
      indexPath,
    );
    expect(existsSync(rec.uri)).toBe(true);

    // Simulate time having passed beyond the TTL.
    const now = rec.created_at + 2000;
    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath, now);

    expect(result.expiredEvicted).toBe(1);
    expect(artifactGet(rec.id, indexPath)).toBeUndefined();
    expect(existsSync(rec.uri)).toBe(false);
  });

  it('does not evict a ttl artifact whose TTL has not elapsed', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('still fresh'), media_type: 'text/plain', retention: 'ttl:86400000' },
      storeDir,
      indexPath,
    );
    // "now" is just 1 ms after creation — not yet expired.
    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath, rec.created_at + 1);
    expect(result.expiredEvicted).toBe(0);
    expect(artifactGet(rec.id, indexPath)).toBeDefined();
    expect(existsSync(rec.uri)).toBe(true);
  });

  it('evicts only the expired ttl artifact when mixed retention types are present', async () => {
    const perm = await artifactPut(
      { content: Buffer.from('permanent one'), media_type: 'text/plain', retention: 'permanent' },
      storeDir,
      indexPath,
    );
    const sess = await artifactPut(
      { content: Buffer.from('session one'), media_type: 'text/plain', retention: 'session' },
      storeDir,
      indexPath,
    );
    const ttl = await artifactPut(
      { content: Buffer.from('ttl one'), media_type: 'text/plain', retention: 'ttl:500' },
      storeDir,
      indexPath,
    );

    const now = ttl.created_at + 1000;
    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath, now);

    expect(result.expiredEvicted).toBe(1);
    expect(artifactGet(perm.id, indexPath)).toBeDefined();
    expect(artifactGet(sess.id, indexPath)).toBeDefined();
    expect(artifactGet(ttl.id, indexPath)).toBeUndefined();
    expect(existsSync(perm.uri)).toBe(true);
    expect(existsSync(sess.uri)).toBe(true);
    expect(existsSync(ttl.uri)).toBe(false);
  });

  it('removes orphaned blobs not referenced by any index entry', async () => {
    // Write a blob file directly into the store (simulates a crashed write).
    mkdirSync(storeDir, { recursive: true });
    const orphanPath = join(storeDir, 'deadbeef.txt');
    writeFileSync(orphanPath, 'orphan content');

    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath);
    expect(result.orphansRemoved).toBe(1);
    expect(existsSync(orphanPath)).toBe(false);
  });

  it('does not remove blobs that are referenced by live index entries', async () => {
    const rec = await artifactPut(
      { content: Buffer.from('live artifact'), media_type: 'text/plain', retention: 'session' },
      storeDir,
      indexPath,
    );
    const result = await sweepExpiredArtifactBlobs(storeDir, indexPath);
    expect(result.orphansRemoved).toBe(0);
    expect(existsSync(rec.uri)).toBe(true);
  });
});
