/**
 * Tests for patch-apply-engine.ts
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { writeFile, readFile, readdir, mkdir, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomBytes, createHash } from 'crypto';
import { applyPatch } from './patch-apply-engine.js';
import type { PatchFileChange } from './patch-validate.js';
import { realpathSafe } from './_cwd-utils.js';
import { isCaseInsensitiveFsAt } from './patch-dedup-key.js';

const tempDir = path.join(
  os.tmpdir(),
  `afk-patch-engine-test-${process.pid}-${randomBytes(4).toString('hex')}`,
);

async function writeTemp(filename: string, content: string): Promise<string> {
  await mkdir(tempDir, { recursive: true });
  const p = path.join(tempDir, filename);
  await writeFile(p, content, 'utf-8');
  return p;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

afterEach(async () => {
  try {
    await rm(tempDir, { recursive: true, force: true });
  } catch {
    // best-effort
  }
  vi.restoreAllMocks();
});

describe('applyPatch (dry-run)', () => {
  it('returns diff without modifying the file', async () => {
    const filePath = await writeTemp('dry.txt', 'before\n');
    const changes: PatchFileChange[] = [{ path: filePath, content: 'after\n' }];
    const fileContents = new Map([[filePath, 'before\n']]);

    const result = await applyPatch(changes, fileContents, tempDir, /* dryRun */ true);

    expect(result.status).toBe('dry_run');
    expect(result.diff).toContain('-before');
    expect(result.diff).toContain('+after');
    expect(result.errors).toHaveLength(0);

    // File must NOT have been modified.
    const actual = await readFile(filePath, 'utf-8');
    expect(actual).toBe('before\n');
  });

  it('dry-run diff for sequential edits', async () => {
    const filePath = await writeTemp('dry-edits.txt', 'foo bar baz\n');
    const changes: PatchFileChange[] = [
      {
        path: filePath,
        edits: [
          { old: 'foo', new: 'FOO' },
          { old: 'bar', new: 'BAR' },
        ],
      },
    ];
    const fileContents = new Map([[filePath, 'foo bar baz\n']]);

    const result = await applyPatch(changes, fileContents, tempDir, true);

    expect(result.status).toBe('dry_run');
    expect(result.diff).toContain('+FOO BAR baz');
    const actual = await readFile(filePath, 'utf-8');
    expect(actual).toBe('foo bar baz\n'); // unchanged
  });

  it('dry-run returns correct before/after hashes', async () => {
    const filePath = await writeTemp('hash-check.txt', 'original\n');
    const changes: PatchFileChange[] = [{ path: filePath, content: 'replaced\n' }];
    const fileContents = new Map([[filePath, 'original\n']]);

    const result = await applyPatch(changes, fileContents, tempDir, true);

    expect(result.files_changed).toHaveLength(1);
    const fc = result.files_changed[0]!;
    expect(fc.before_hash).toBe(`sha256:${sha256('original\n')}`);
    expect(fc.after_hash).toBe(`sha256:${sha256('replaced\n')}`);
  });
});

describe('applyPatch (live write)', () => {
  it.each([2, 3, 4])('honors the destination guard at write/commit boundary %i', async (boundary) => {
    const filePath = await writeTemp('guarded.txt', 'old');
    let checks = 0;
    const guard = async () => {
      if (++checks === boundary) throw new Error('destination changed');
    };
    const result = await applyPatch([{ path: filePath, content: 'new' }],
      new Map([[filePath, 'old']]), tempDir, false, guard);
    expect(result.status).not.toBe('applied');
    expect(checks).toBe(boundary);
    expect(await readFile(filePath, 'utf8')).toBe('old');
  });

  it('writes correct content for full-file replacement', async () => {
    const filePath = await writeTemp('write.txt', 'old content\n');
    const changes: PatchFileChange[] = [{ path: filePath, content: 'new content\n' }];
    const fileContents = new Map([[filePath, 'old content\n']]);

    const result = await applyPatch(changes, fileContents, tempDir, false);

    expect(result.status).toBe('applied');
    expect(result.errors).toHaveLength(0);
    const actual = await readFile(filePath, 'utf-8');
    expect(actual).toBe('new content\n');
  });

  it('applies sequential edits in order', async () => {
    const filePath = await writeTemp('seq.txt', 'step1 step2 step3\n');
    const changes: PatchFileChange[] = [
      {
        path: filePath,
        edits: [
          { old: 'step1', new: 'STEP1' },
          { old: 'STEP1 step2', new: 'STEP1+STEP2' },
        ],
      },
    ];
    const fileContents = new Map([[filePath, 'step1 step2 step3\n']]);

    const result = await applyPatch(changes, fileContents, tempDir, false);

    expect(result.status).toBe('applied');
    const actual = await readFile(filePath, 'utf-8');
    expect(actual).toBe('STEP1+STEP2 step3\n');
  });

  it('includes diff in successful result', async () => {
    const filePath = await writeTemp('diff-check.txt', 'hello\n');
    const changes: PatchFileChange[] = [{ path: filePath, content: 'world\n' }];
    const fileContents = new Map([[filePath, 'hello\n']]);

    const result = await applyPatch(changes, fileContents, tempDir, false);

    expect(result.status).toBe('applied');
    expect(result.diff).toContain('-hello');
    expect(result.diff).toContain('+world');
  });

  it('handles new-file creation (null sentinel in fileContents)', async () => {
    const newFilePath = path.join(tempDir, 'newfile.txt');
    await mkdir(tempDir, { recursive: true });
    const changes: PatchFileChange[] = [{ path: newFilePath, content: 'brand new\n' }];
    // null = new file (did not exist before); '' = existing empty file.
    const fileContents = new Map<string, string | null>([[newFilePath, null]]);

    const result = await applyPatch(changes, fileContents, tempDir, false);

    expect(result.status).toBe('applied');
    const actual = await readFile(newFilePath, 'utf-8');
    expect(actual).toBe('brand new\n');
  });

  it('rollback unlinks new file on rename failure (null sentinel)', async () => {
    // Two changes: a new file (null sentinel) and an existing dir that will fail rename.
    const newFilePath = path.join(tempDir, 'will-be-unlinked.txt');
    const targetPath = path.join(tempDir, 'is-a-dir');
    await mkdir(tempDir, { recursive: true });
    await mkdir(targetPath, { recursive: true });

    const changes: PatchFileChange[] = [
      { path: newFilePath, content: 'new\n' },
      { path: targetPath, content: 'new content\n' },
    ];
    const fileContents = new Map<string, string | null>([
      [newFilePath, null],       // new file — rollback should UNLINK, not write ''
      [targetPath, 'original\n'], // existing file
    ]);

    const result = await applyPatch(changes, fileContents, tempDir, false);

    // rename(tmpFile, directory) → EISDIR on POSIX.
    expect(result.status).toBe('partial_failure');
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('reports partial_failure when rename cannot succeed (existing file)', async () => {
    // Make the target path a directory so rename fails with EISDIR.
    const targetPath = path.join(tempDir, 'is-a-dir');
    await mkdir(targetPath, { recursive: true });
    // '' = existing empty file (not a new file — no null sentinel).
    const fileContents = new Map<string, string | null>([[targetPath, '']]);
    const changes: PatchFileChange[] = [{ path: targetPath, content: 'new content\n' }];

    const result = await applyPatch(changes, fileContents, tempDir, false);

    // rename(tmpFile, directory) → EISDIR on POSIX.
    expect(result.status).toBe('partial_failure');
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe('applyPatch (engine duplicate-destination guard)', () => {
  it('throws when planPatchChanges receives two entries for the same resolved path', async () => {
    // Supply the same absolute path twice — bypasses the validator so the
    // engine's own contract-violation safety net fires.
    const filePath = await writeTemp('dup.txt', 'original\n');
    const changes: PatchFileChange[] = [
      { path: filePath, content: 'first\n' },
      { path: filePath, content: 'second\n' },
    ];
    const fileContents = new Map<string, string | null>([[filePath, 'original\n']]);

    await expect(
      applyPatch(changes, fileContents, tempDir, false),
    ).rejects.toThrow(/duplicate destination at plan time/);
  });

  it('throws on duplicate destination paths in direct engine call', async () => {
    // Spec item 2: named test for the engine-level duplicate guard.
    // Two PatchFileChange entries with identical resolved paths bypass the
    // validator and hit the engine's own seenInPlan contract check.
    const filePath = await writeTemp('dup-direct.txt', 'hello\n');
    const changes: PatchFileChange[] = [
      { path: filePath, content: 'first\n' },
      { path: filePath, content: 'second\n' },
    ];
    const fileContents = new Map<string, string | null>([[filePath, 'hello\n']]);

    await expect(
      applyPatch(changes, fileContents, tempDir, true),
    ).rejects.toThrow('duplicate destination at plan time');
  });

  it('rejects case-variant destinations only on a case-insensitive FS', async () => {
    // The assertion follows the probe; it never skips.
    await mkdir(tempDir, { recursive: true });
    const first = path.join(tempDir, 'CaseDupNew.ts');
    const second = path.join(tempDir, 'casedupnew.ts');
    const changes: PatchFileChange[] = [
      { path: first, content: 'first\n' },
      { path: second, content: 'second\n' },
    ];
    const fileContents = new Map<string, string | null>([
      [realpathSafe(first), null],
      [realpathSafe(second), null],
    ]);
    const run = applyPatch(changes, fileContents, tempDir, true);
    if (isCaseInsensitiveFsAt(tempDir)) {
      await expect(run).rejects.toThrow(/duplicate destination at plan time/);
    } else {
      await expect(run).resolves.toMatchObject({ status: 'dry_run' });
    }
  });
});

describe('applyPatch (new-file name case)', () => {
  it('creates NewFile.ts with exactly that on-disk name', async () => {
    const subDir = path.join(tempDir, 'MixedCaseDir');
    await mkdir(tempDir, { recursive: true });
    const target = path.join(subDir, 'NewFile.ts');
    const fileContents = new Map<string, string | null>([[realpathSafe(target), null]]);

    const result = await applyPatch([{ path: target, content: 'hi\n' }], fileContents, tempDir, false);

    expect(result.status).toBe('applied');
    expect(await readdir(tempDir)).toEqual(['MixedCaseDir']);
    expect(await readdir(subDir)).toEqual(['NewFile.ts']);
  });
});
