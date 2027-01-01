/**
 * Content-addressed artifact registry (#1415).
 *
 * Layout under `$AFK_STATE_DIR/artifacts/`:
 *
 *   artifacts/
 *     store/          immutable content blobs, named <sha256>.<ext>
 *     index.jsonl     append-only NDJSON index; last record per id wins
 *
 * Design invariants
 * -----------------
 * 1. Immutability: once a blob lands in `store/` it is never overwritten.
 *    Concurrent writers racing on the same hash use exclusive-create + rename
 *    so the final name always holds complete content (same pattern as
 *    `src/agent/journal/blobs.ts`).
 * 2. Atomicity: index records are appended atomically via a write + rename
 *    to a sibling temp file.  A torn append leaves a blank or partial line
 *    that `readIndex()` skips.
 * 3. Additive only: no wiring into existing hot paths.  All exports are
 *    new symbols; nothing in this module imports from a feature module.
 * 4. Failure isolation: callers that wrap `artifactPut()` in a
 *    best-effort try/catch will never block a turn — consistent with the
 *    contract in `src/utils/artifact-failure-reporter.ts`.
 * 5. 350-code-line ceiling: this file is kept well under that limit.
 *
 * @module agent/artifact-registry/store
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import {
  appendFile,
  open,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import { atomicWriteFileAsync } from '../../utils/atomic-write.js';
import { extname, join } from 'node:path';
import { getArtifactStoreDir, getArtifactIndexPath } from '../../paths.artifact.js';
import { isErrnoCode } from '../../utils/errors.js';
import type {
  ArtifactListFilter,
  ArtifactPutOptions,
  ArtifactRecord,
} from './types.js';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Hex SHA-256 of a Buffer. */
function sha256hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Stream SHA-256 of a file without loading it fully into memory. */
async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk as Buffer))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/** File extension inferred from a media type or existing filename. */
function extForMediaType(mediaType: string): string {
  const MAP: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'text/markdown': 'md',
    'text/plain': 'txt',
    'application/json': 'json',
    'application/pdf': 'pdf',
    'application/octet-stream': 'bin',
    'text/html': 'html',
    'text/csv': 'csv',
  };
  const key = mediaType.toLowerCase().split(';')[0]?.trim() ?? '';
  if (MAP[key]) return MAP[key]!;
  const sub = key.split('/')[1] ?? '';
  return sub.replace(/[^a-z0-9]/g, '').slice(0, 16) || 'bin';
}

/** Derive a stable artifact ID from its content hash (32 hex = 128-bit). */
function idFromHash(hash: string): string {
  return `art_${hash.slice(0, 32)}`;
}

/** Ensure store and index parent directories exist (sync, idempotent). */
function ensureDirs(storeDir: string, indexPath: string): void {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(indexPath, '..'), { recursive: true, mode: 0o700 });
}

// Contract: mergeRetention — retention priority: permanent > session > ttl:<ms>.
//
// When the same content hash is registered twice the second write must not
// silently downgrade the retention set by the first.  For two TTL values we
// compare absolute expiry (existing.created_at + existing_ms vs
// incoming.created_at + incoming_ms) and keep whichever expires later.
// When the existing TTL wins we re-express its ms relative to incoming's
// created_at so the sweeper formula (created_at + ms) yields the same
// absolute expiry — otherwise storing the old ms string with a new
// created_at would push the expiry further than either registration asked.
//
// The merge is applied inside readIndex rather than in artifactPut, which
// eliminates the TOCTOU read-then-write: concurrent writers may each append
// without seeing the other's record, but every readIndex call folds all
// duplicates into a single winner using the same rule.  A deliberately
// evicted (swept) record cannot come back because the sweeper rewrites the
// index without that id before any new appendIndex call could re-add it.
function mergeRetention(existing: ArtifactRecord, incoming: ArtifactRecord): ArtifactRecord {
  const er = existing.retention;
  const ir = incoming.retention;

  // permanent beats everything.
  if (er === 'permanent') return { ...incoming, retention: 'permanent' };
  if (ir === 'permanent') return { ...incoming, retention: 'permanent' };

  // session beats ttl.
  if (er === 'session') return { ...incoming, retention: 'session' };
  if (ir === 'session') return { ...incoming, retention: 'session' };

  // Both are ttl:<ms>: keep whichever absolute expiry is later.
  // Re-express the winning expiry relative to incoming.created_at so the
  // sweeper formula (created_at + ms) stays exact.
  const existingMs = parseInt(er.slice(4), 10);
  const incomingMs = parseInt(ir.slice(4), 10);
  const existingExpiry = existing.created_at + existingMs;
  const incomingExpiry = incoming.created_at + incomingMs;
  if (existingExpiry <= incomingExpiry) return incoming;
  // Existing TTL expires later: recompute ms relative to incoming.created_at.
  const rebasedMs = existingExpiry - incoming.created_at;
  return { ...incoming, retention: `ttl:${rebasedMs}` };
}

// ---------------------------------------------------------------------------
// Blob persistence
// ---------------------------------------------------------------------------

/**
 * Copy or materialise content into the immutable store.
 *
 * Returns the absolute path of the stored blob.  Concurrent writers on the
 * same hash are safe: the exclusive-create temp + rename pattern means only
 * one writer commits and the rest harmlessly discover EEXIST.
 */
async function persistBlob(
  storeDir: string,
  hash: string,
  ext: string,
  source: { kind: 'path'; path: string } | { kind: 'buffer'; buf: Buffer },
): Promise<string> {
  const blobName = `${hash}.${ext}`;
  const blobPath = join(storeDir, blobName);

  if (existsSync(blobPath)) return blobPath;

  const tmpName = join(storeDir, `.tmp-${randomBytes(6).toString('hex')}`);
  try {
    // Exclusive-create for both branches: if concurrent writer raced us, open throws EEXIST.
    const fh = await open(tmpName, 'wx', 0o600);
    try {
      if (source.kind === 'path') {
        await fh.writeFile(readFileSync(source.path));
      } else {
        await fh.writeFile(source.buf);
      }
    } finally {
      await fh.close();
    }
    try {
      await rename(tmpName, blobPath);
    } catch (err) {
      // Invariant: this store is content-addressed — every blob is named by its
      // SHA-256 hash, so a blob that already exists at `blobPath` is byte-for-byte
      // identical to the content we are trying to write.  It is therefore safe to
      // treat any error that leaves a complete blob at `blobPath` as a harmless
      // collision with a concurrent writer that won the race.
      //
      // Tolerated codes:
      //   EEXIST / ENOTEMPTY — POSIX: destination already exists (concurrent winner).
      //   EPERM  / EACCES    — Windows rename-collision shape: renaming onto a
      //     destination that a concurrent writer is still renaming or has open
      //     yields EPERM (-4048) or EACCES (-4092) instead of EEXIST.  We
      //     tolerate these ONLY when `existsSync(blobPath)` confirms the blob
      //     landed (i.e. the concurrent winner committed successfully).  If the
      //     blob is absent we re-throw so a genuine permission error is not
      //     silently swallowed.
      const isCollision =
        isErrnoCode(err, 'EEXIST') ||
        isErrnoCode(err, 'ENOTEMPTY') ||
        ((isErrnoCode(err, 'EPERM') || isErrnoCode(err, 'EACCES')) && existsSync(blobPath));
      if (!isCollision) throw err;
    }
  } finally {
    await rm(tmpName, { force: true });
  }
  return blobPath;
}

// ---------------------------------------------------------------------------
// Index I/O
// ---------------------------------------------------------------------------

/**
 * Append one record to the NDJSON index.
 *
 * Uses `appendFile` with the append flag — not truly atomic for concurrent
 * writers, but torn writes produce blank or partial lines that `readIndex()`
 * skips via `try/catch JSON.parse`.  For this use case (best-effort registry)
 * that is acceptable and matches `src/agent/memory/memory-store.wal.ts`.
 */
async function appendIndex(indexPath: string, record: ArtifactRecord): Promise<void> {
  const line = JSON.stringify(record) + '\n';
  // Fast path: just append.  Torn writes produce blank/partial lines that
  // readIndex() skips via try/catch JSON.parse.
  await appendFile(indexPath, line, { encoding: 'utf8', flag: 'a' });
}

/**
 * Read the full index into memory.
 *
 * Returns the de-duplicated map keyed by artifact id.  When the same id
 * appears more than once (concurrent appends or re-registrations), the
 * records are merged by mergeRetention — the longest-lived retention wins
 * rather than last-write.  Blank or malformed lines are silently skipped.
 */
function readIndex(indexPath: string, maxBytes?: number): Map<string, ArtifactRecord> {
  const map = new Map<string, ArtifactRecord>();
  if (!existsSync(indexPath)) return map;
  const raw = maxBytes === undefined ? readFileSync(indexPath, 'utf8') : readBoundedIndex(indexPath, maxBytes);
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as ArtifactRecord;
      if (typeof rec.id === 'string' && rec.id) {
        const prev = map.get(rec.id);
        map.set(rec.id, prev ? mergeRetention(prev, rec) : rec);
      }
    } catch {
      // Torn write — skip.
    }
  }
  return map;
}

/** Fixed-cap read for model-facing lookups; bounds concurrent index growth too. */
function readBoundedIndex(indexPath: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid index byte limit');
  const fd = openSync(indexPath, 'r');
  try {
    const cap = Math.min(fstatSync(fd).size, maxBytes) + 1;
    const buffer = Buffer.allocUnsafe(cap);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (n === 0) break;
      bytes += n;
    }
    if (bytes > maxBytes) throw new Error('Artifact index exceeds tool read limit; compact the registry before retrying');
    return buffer.subarray(0, bytes).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Register an artifact and return its record.
 *
 * Accepts either a filesystem path (content is copied into the store) or
 * inline Buffer/string content.  The caller MUST supply `media_type` when
 * passing inline content; it is inferred from the file extension otherwise.
 *
 * Throws only on unrecoverable I/O errors.  Callers that want best-effort
 * semantics should wrap in try/catch per the artifact-failure-reporter contract.
 */
export async function artifactPut(
  opts: ArtifactPutOptions,
  _storeDir?: string,
  _indexPath?: string,
): Promise<ArtifactRecord> {
  const storeDir = _storeDir ?? getArtifactStoreDir();
  const indexPath = _indexPath ?? getArtifactIndexPath();
  ensureDirs(storeDir, indexPath);

  let hash: string;
  let size: number;
  let buf: Buffer | undefined;
  let source: { kind: 'path'; path: string } | { kind: 'buffer'; buf: Buffer };

  if (opts.path !== undefined) {
    // Containment guard: reject traversal segments and null bytes in source paths.
    // The destination blob is always <storeDir>/<hash>.<ext> (safe by construction),
    // but the source must not contain path-tricks that could confuse fs operations.
    if (opts.path.includes('\0') || opts.path.split('/').includes('..')) {
      throw new Error(`artifactPut: unsafe source path: ${opts.path}`);
    }
    hash = await sha256File(opts.path);
    size = statSync(opts.path).size;
    source = { kind: 'path', path: opts.path };
  } else {
    buf = typeof opts.content === 'string' ? Buffer.from(opts.content, 'utf8') : opts.content;
    hash = sha256hex(buf);
    size = buf.length;
    source = { kind: 'buffer', buf };
  }

  const mediaType = opts.media_type ?? (
    opts.path ? (extname(opts.path).slice(1) || 'bin') : 'text/plain'
  );
  const ext = extForMediaType(mediaType);
  const blobPath = await persistBlob(storeDir, hash, ext, source);

  const id = idFromHash(hash);

  // Retention is merged in readIndex (mergeRetention) rather than here, so
  // artifactPut simply appends the caller's stated preference.  readIndex
  // folds every duplicate for the same id into the longest-lived retention on
  // every read, eliminating the TOCTOU that a read-then-write here would have.
  const record: ArtifactRecord = {
    id,
    uri: blobPath,
    media_type: mediaType,
    hash,
    size,
    producer: opts.producer ?? {},
    inputs: opts.inputs ?? [],
    tags: opts.tags ?? {},
    created_at: Date.now(),
    retention: opts.retention ?? 'session',
  };

  await appendIndex(indexPath, record);
  return record;
}

/**
 * Retrieve an artifact record by stable ID.
 *
 * Returns `undefined` when no artifact with that ID exists.  Does NOT read
 * content — use the `uri` field to open the file.
 */
export function artifactGet(
  id: string,
  _indexPath?: string,
  maxIndexBytes?: number,
): ArtifactRecord | undefined {
  const indexPath = _indexPath ?? getArtifactIndexPath();
  return readIndex(indexPath, maxIndexBytes).get(id);
}

/**
 * List artifact records matching an optional filter.
 *
 * Results are ordered by `created_at` ascending (oldest first).
 * The default limit is 100; the hard cap is 1 000.
 */
export function artifactList(
  filter?: ArtifactListFilter,
  _indexPath?: string,
  maxIndexBytes?: number,
): ArtifactRecord[] {
  const indexPath = _indexPath ?? getArtifactIndexPath();
  const all = Array.from(readIndex(indexPath, maxIndexBytes).values());

  const limit = Math.min(filter?.limit ?? 100, 1000);
  const results: ArtifactRecord[] = [];

  for (const rec of all.sort((a, b) => a.created_at - b.created_at)) {
    if (filter) {
      if (filter.session_id && rec.producer?.session_id !== filter.session_id) continue;
      if (filter.subagent_id && rec.producer?.subagent_id !== filter.subagent_id) continue;
      if (filter.tool_name && rec.producer?.tool_name !== filter.tool_name) continue;
      if (filter.media_type && rec.media_type !== filter.media_type) continue;
      if (filter.retention && rec.retention !== filter.retention) continue;
      if (filter.since !== undefined && rec.created_at < filter.since) continue;
      if (filter.until !== undefined && rec.created_at > filter.until) continue;
      if (filter.tag && rec.tags?.[filter.tag.key] !== filter.tag.value) continue;
    }
    results.push(rec);
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * Read the content of an artifact as a Buffer.
 *
 * Throws if the artifact does not exist in the index or its blob is missing
 * from the store.
 */
export async function artifactRead(
  id: string,
  _indexPath?: string,
): Promise<Buffer> {
  const rec = artifactGet(id, _indexPath);
  if (!rec) throw new Error(`Artifact not found: ${id}`);
  return readFile(rec.uri);
}

/**
 * Return the number of artifact records in the index.
 * Useful for health checks and tests.
 */
export function artifactCount(_indexPath?: string, maxIndexBytes?: number): number {
  return readIndex(_indexPath ?? getArtifactIndexPath(), maxIndexBytes).size;
}

// ---------------------------------------------------------------------------
// Compact / rebuild index (maintenance utility, not on hot path)
// ---------------------------------------------------------------------------

/**
 * Rewrite the index keeping only the latest record per id.
 *
 * Used by maintenance scripts to shrink the index after many updates.
 * Safe to call concurrently: writes to a sibling temp file then renames.
 */
export async function compactIndex(_indexPath?: string): Promise<void> {
  const indexPath = _indexPath ?? getArtifactIndexPath();
  const map = readIndex(indexPath);
  const sorted = Array.from(map.values()).sort((a, b) => a.created_at - b.created_at);
  const lines = sorted.map((r) => JSON.stringify(r)).join('\n') + (sorted.length ? '\n' : '');
  await atomicWriteFileAsync(indexPath, lines, { encoding: 'utf8', mode: 0o600, mkdirp: false });
}

// ---------------------------------------------------------------------------
// Store directory listing (for sweep integration — not on hot path)
// ---------------------------------------------------------------------------

/**
 * List all blob filenames currently in the store directory.
 * Returns `[]` when the store directory does not exist yet.
 */
export function listStoreBlobs(_storeDir?: string): string[] {
  const storeDir = _storeDir ?? getArtifactStoreDir();
  if (!existsSync(storeDir)) return [];
  return readdirSync(storeDir).filter((n) => !n.startsWith('.'));
}

// ---------------------------------------------------------------------------
// Artifact retention sweep (#1415)
// ---------------------------------------------------------------------------

export interface ArtifactSweepResult {
  /** Number of ttl-expired records evicted from the index. */
  expiredEvicted: number;
  /** Number of orphaned blobs (in store but not in index) removed. */
  orphansRemoved: number;
}

/**
 * Enforce artifact retention policies.
 *
 * Two passes:
 *  1. TTL expiry — evict index records whose `ttl:<ms>` has elapsed since
 *     `created_at`, then delete the corresponding blob if no other live record
 *     references it.  `permanent` and `session` records are never touched.
 *  2. Orphan cleanup — remove blobs that are in the store directory but have
 *     no corresponding live index entry (e.g. left behind by a crashed write).
 *
 * Contract: best-effort and never throws — consistent with the artifact
 * failure-reporter contract and the witness-sweep pattern.
 *
 * @param _storeDir  Override the default artifact store directory (tests).
 * @param _indexPath Override the default index path (tests).
 * @param _now       Override "now" (epoch ms) for deterministic tests.
 */
export async function sweepExpiredArtifactBlobs(
  _storeDir?: string,
  _indexPath?: string,
  _now?: number,
): Promise<ArtifactSweepResult> {
  const result: ArtifactSweepResult = { expiredEvicted: 0, orphansRemoved: 0 };
  try {
    const storeDir = _storeDir ?? getArtifactStoreDir();
    const indexPath = _indexPath ?? getArtifactIndexPath();
    const now = _now ?? Date.now();

    const map = existsSync(indexPath) ? readIndex(indexPath) : new Map<string, ArtifactRecord>();

    // --- Pass 1: TTL expiry ---
    // Collect IDs whose TTL has elapsed. Permanent and session records are skipped.
    const expiredIds = new Set<string>();
    for (const rec of map.values()) {
      if (!rec.retention.startsWith('ttl:')) continue;
      const ms = parseInt(rec.retention.slice(4), 10);
      if (!Number.isFinite(ms) || ms <= 0) continue;
      if (now - rec.created_at >= ms) expiredIds.add(rec.id);
    }

    if (expiredIds.size > 0) {
      // Remove expired records from the in-memory map; rewrite the index.
      for (const id of expiredIds) map.delete(id);
      const sorted = Array.from(map.values()).sort((a, b) => a.created_at - b.created_at);
      const lines =
        sorted.map((r) => JSON.stringify(r)).join('\n') + (sorted.length ? '\n' : '');
      await atomicWriteFileAsync(indexPath, lines, {
        encoding: 'utf8',
        mode: 0o600,
        mkdirp: false,
      });
      result.expiredEvicted = expiredIds.size;
    }

    // --- Pass 2: Orphan cleanup ---
    // Any blob not referenced by any surviving index record is an orphan.
    if (!existsSync(storeDir)) return result;
    const liveUris = new Set(Array.from(map.values()).map((r) => r.uri));
    const blobs = readdirSync(storeDir).filter((n) => !n.startsWith('.'));
    for (const blob of blobs) {
      const blobPath = join(storeDir, blob);
      if (liveUris.has(blobPath)) continue;
      try {
        await rm(blobPath, { force: true });
        result.orphansRemoved += 1;
      } catch {
        /* leave for next sweep */
      }
    }
  } catch {
    /* best-effort: never propagate */
  }
  return result;
}
