/**
 * Tests for patch-validate.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { _setRealScratchRootsForTests, _resetScratchRootsCacheForTests } from './scratch-roots.js';
import { writeFile, mkdir, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomBytes, createHash } from 'crypto';
import { validatePatchChanges } from './patch-validate.js';
import type { PatchFileChange } from './patch-validate.js';
import { realpathSafe } from './_cwd-utils.js';

// Scratch directory outside the repo working tree.
const tempDir = path.join(
  os.tmpdir(),
  `afk-patch-validate-test-${process.pid}-${randomBytes(4).toString('hex')}`,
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

// Context that permits writes anywhere inside tempDir.
const makeCtx = () => ({
  resolveBase: tempDir,
  writeRoots: [tempDir],
  readRoots: [tempDir],
});

afterEach(async () => {
  try {
    await rm(tempDir, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

// This suite uses os.tmpdir() dirs as "outside every granted root". The OS
// temp dir is an implicit WRITE root (scratch-roots.ts), so disable that
// allowance here to keep testing granted-root containment, not temp policy.
beforeEach(() => _setRealScratchRootsForTests([]));
afterEach(() => _resetScratchRootsCacheForTests());

describe('validatePatchChanges', () => {
  it('passes for a valid content change', async () => {
    const filePath = await writeTemp('a.txt', 'hello\n');
    const changes: PatchFileChange[] = [{ path: filePath, content: 'world\n' }];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.fileContents.get(realpathSafe(filePath))).toBe('hello\n');
  });

  it('passes for a valid edit change', async () => {
    const filePath = await writeTemp('b.txt', 'foo bar baz\n');
    const changes: PatchFileChange[] = [
      { path: filePath, edits: [{ old: 'bar', new: 'qux' }] },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('passes hash verification when hash matches', async () => {
    const content = 'exact content\n';
    const filePath = await writeTemp('c.txt', content);
    const hash = sha256(content);
    const changes: PatchFileChange[] = [
      { path: filePath, expected_hash: `sha256:${hash}`, content: 'new\n' },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(true);
  });

  it('fails hash verification when file has changed', async () => {
    const filePath = await writeTemp('d.txt', 'current content\n');
    const staleHash = sha256('old content\n');
    const changes: PatchFileChange[] = [
      { path: filePath, expected_hash: `sha256:${staleHash}`, content: 'new\n' },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toBe('hash_mismatch');
    expect(result.errors[0]!.path).toBe(filePath);
  });

  it('fails when expected_hash has wrong format', async () => {
    const filePath = await writeTemp('e.txt', 'x\n');
    const changes: PatchFileChange[] = [
      { path: filePath, expected_hash: 'md5:abcdef', content: 'y\n' },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.error).toBe('invalid_hash_format');
  });

  it('fails when edit old-string has zero matches', async () => {
    const filePath = await writeTemp('f.txt', 'hello world\n');
    const changes: PatchFileChange[] = [
      { path: filePath, edits: [{ old: 'nothere', new: 'x' }] },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.error).toBe('edit_not_found');
    expect(result.errors[0]!.detail).toContain('Edit #1');
  });

  it('fails when edit old-string has more than one match', async () => {
    const filePath = await writeTemp('g.txt', 'foo foo foo\n');
    const changes: PatchFileChange[] = [
      { path: filePath, edits: [{ old: 'foo', new: 'bar' }] },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.error).toBe('edit_ambiguous');
    expect(result.errors[0]!.detail).toContain('3 locations');
  });

  it('rejects a change that has both edits and content', async () => {
    const filePath = await writeTemp('h.txt', 'x\n');
    const changes: PatchFileChange[] = [
      { path: filePath, edits: [{ old: 'x', new: 'y' }], content: 'z\n' },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.error).toBe('mutually_exclusive');
  });

  it('rejects a change that has neither edits nor content', async () => {
    const filePath = await writeTemp('i.txt', 'x\n');
    const changes: PatchFileChange[] = [{ path: filePath }];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors[0]!.error).toBe('no_change_specified');
  });

  it.each([undefined])('rejects empty edits with content %s directly', async (content) => {
    const filePath = await writeTemp('empty-edits.txt', 'unchanged\n');
    const result = await validatePatchChanges(
      [{ path: filePath, edits: [], content }], tempDir, makeCtx(),
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ error: 'no_change_specified' })]);
  });

  it('collects ALL errors across multiple files without short-circuiting', async () => {
    const file1 = await writeTemp('j1.txt', 'aaa\n');
    const file2 = await writeTemp('j2.txt', 'bbb\n');
    const file3 = await writeTemp('j3.txt', 'ccc ccc\n');
    const changes: PatchFileChange[] = [
      // file1: bad hash
      { path: file1, expected_hash: `sha256:${sha256('wrong')}`, content: 'x\n' },
      // file2: edit not found
      { path: file2, edits: [{ old: 'nothere', new: 'x' }] },
      // file3: ambiguous edit
      { path: file3, edits: [{ old: 'ccc', new: 'ddd' }] },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(3);
    const codes = result.errors.map((e) => e.error);
    expect(codes).toContain('hash_mismatch');
    expect(codes).toContain('edit_not_found');
    expect(codes).toContain('edit_ambiguous');
  });

  it('rejects write to denylist path', async () => {
    // Use a known denied system path; pass as absolute so containment is bypassed
    // but denylist fires.
    const deniedPath = '/etc/passwd';
    const changes: PatchFileChange[] = [{ path: deniedPath, content: 'evil\n' }];
    // allowAll=false (default), resolveBase tempDir.
    const result = await validatePatchChanges(changes, tempDir, {
      resolveBase: tempDir,
      writeRoots: [tempDir, '/etc'],   // grant containment so denylist is tested
      allowAll: false,
    });
    expect(result.valid).toBe(false);
    const errCodes = result.errors.map((e) => e.error);
    expect(errCodes).toContain('write_denied');
  });

  it('rejects path outside write roots', async () => {
    const filePath = await writeTemp('k.txt', 'x\n');
    // Restrict write roots to a completely different dir.
    const restrictedCtx = {
      resolveBase: '/some/other/dir',
      writeRoots: ['/some/other/dir'],
      readRoots: ['/some/other/dir'],
    };
    const changes: PatchFileChange[] = [{ path: filePath, content: 'y\n' }];
    const result = await validatePatchChanges(changes, '/some/other/dir', restrictedCtx);
    expect(result.valid).toBe(false);
    const errCodes = result.errors.map((e) => e.error);
    expect(errCodes).toContain('path_containment');
  });

  it('validates sequential edits against progressively-modified content', async () => {
    // First edit makes a change; second edit targets the NEW content, not original.
    const filePath = await writeTemp('l.txt', 'alpha beta gamma\n');
    const changes: PatchFileChange[] = [
      {
        path: filePath,
        edits: [
          { old: 'alpha', new: 'A' },     // valid: 'alpha' exists once
          { old: 'A beta', new: 'AB' },   // valid against modified: 'A beta' exists
        ],
      },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(true);
  });

  it('multi-file batch with denied path produces exactly one write_denied error (no spurious errors)', async () => {
    // changes[0] is valid; changes[1] targets a denied path.
    const validFile = await writeTemp('m.txt', 'hello\n');
    const deniedPath = '/etc/passwd';
    const changes: PatchFileChange[] = [
      { path: validFile, content: 'world\n' },          // valid
      { path: deniedPath, content: 'evil\n' },           // denied
    ];
    const result = await validatePatchChanges(changes, tempDir, {
      resolveBase: tempDir,
      writeRoots: [tempDir, '/etc'],  // grant containment so denylist is what fires
      allowAll: false,
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toBe('write_denied');
    expect(result.errors[0]!.path).toBe(deniedPath);
  });

  it('sets null sentinel for new file (content-only, no existing file)', async () => {
    const newFilePath = path.join(tempDir, 'new-sentinel.txt');
    // Don't create the file — validate a content-only change for a new file.
    const changes: PatchFileChange[] = [{ path: newFilePath, content: 'fresh\n' }];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(true);
    // Sentinel: null means the file did not exist before the patch.
    expect(result.fileContents.has(realpathSafe(newFilePath))).toBe(true);
    expect(result.fileContents.get(realpathSafe(newFilePath))).toBeNull();
  });

  it('edit_not_found stops further edit validation for that file', async () => {
    // If edit #1 is not found, edit #2 should NOT be validated (break, not continue).
    const filePath = await writeTemp('n.txt', 'hello world\n');
    const changes: PatchFileChange[] = [
      {
        path: filePath,
        edits: [
          { old: 'nothere', new: 'x' },    // #1: not found → should break
          { old: 'world', new: 'earth' },  // #2: would be valid, but should be skipped
        ],
      },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    // Only one error (edit #1); edit #2 should NOT generate an additional error.
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toBe('edit_not_found');
    expect(result.errors[0]!.detail).toContain('Edit #1');
  });

  it('hash_mismatch skips edit validation', async () => {
    const content = 'actual content\n';
    const filePath = await writeTemp('o.txt', content);
    const wrongHash = sha256('completely different\n');
    const changes: PatchFileChange[] = [
      {
        path: filePath,
        expected_hash: `sha256:${wrongHash}`,
        edits: [{ old: 'nothere', new: 'x' }],  // would also fail, but should be skipped
      },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    // Only hash_mismatch; no spurious edit_not_found error.
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toBe('hash_mismatch');
  });

  it('detects duplicate entries for the same absolute path', async () => {
    const filePath = await writeTemp('dup-abs.txt', 'hello\n');
    const changes: PatchFileChange[] = [
      { path: filePath, content: 'first\n' },
      { path: filePath, content: 'second\n' },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toBe('duplicate_path');
    expect(result.errors[0]!.path).toBe(filePath);
  });

  it('detects case-insensitive duplicates for not-yet-existing new files', async () => {
    // Do NOT pre-create the files — this exercises realpathSafe's nonexistent-file
    // branch (parent-resolve + basename lowercase) which is the actual bug vector.
    const lowerPath = path.join(tempDir, 'NewFileOnly.ts');
    const upperPath = path.join(tempDir, 'newfileonly.ts');

    // Probe case-sensitivity: write via the lowercase name and check the uppercase exists.
    await mkdir(tempDir, { recursive: true });
    const probe = path.join(tempDir, 'caseprobe.txt');
    await writeFile(probe, '', 'utf-8');
    const probeUpper = path.join(tempDir, 'CASEPROBE.TXT');
    const isCaseInsensitive = await (import('fs/promises'))
      .then((fsp) => fsp.access(probeUpper).then(() => true).catch(() => false));
    if (!isCaseInsensitive) return; // skip on case-sensitive FS

    const changes: PatchFileChange[] = [
      { path: lowerPath, content: 'lower\n' },
      { path: upperPath, content: 'upper\n' },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toBe('duplicate_path');
  });

  it('detects case-insensitive duplicates for new files on case-insensitive filesystems', async () => {
    // On case-insensitive filesystems (macOS APFS, Windows), "NewFile.ts" and
    // "newfile.ts" refer to the same inode.  realpathSafe normalises the parent
    // directory's real path so both entries collapse to the same dedup key.
    // On case-sensitive filesystems (Linux ext4) the two paths are genuinely
    // distinct — the test is skipped there to avoid a false positive.
    const lowerPath = path.join(tempDir, 'newfile.ts');
    const upperPath = path.join(tempDir, 'NewFile.ts');

    // Probe case-sensitivity: write via the lower name and check the upper exists.
    await mkdir(tempDir, { recursive: true });
    await writeTemp('newfile.ts', '');
    const isCaseInsensitive = (await import('fs/promises'))
      .access(upperPath)
      .then(() => true)
      .catch(() => false);

    if (!(await isCaseInsensitive)) return; // skip on case-sensitive FS

    const changes: PatchFileChange[] = [
      { path: lowerPath, content: 'lower\n' },
      { path: upperPath, content: 'upper\n' },
    ];
    const result = await validatePatchChanges(changes, tempDir, makeCtx());
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.error).toBe('duplicate_path');
  });
});
