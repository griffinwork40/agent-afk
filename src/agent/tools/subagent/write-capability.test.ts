/**
 * Tests for `isChildWriteCapable`.
 *
 * L4-07 (#5546): `patch_apply` must be treated as a write tool so an agent
 * whose only write tool is `patch_apply` is not silently classified as
 * read-only and does not have its requested worktree isolation skipped.
 *
 * @module agent/tools/subagent/write-capability.test
 */

import { describe, it, expect } from 'vitest';
import { isChildWriteCapable } from './write-capability.js';

describe('isChildWriteCapable', () => {
  it('returns true when allowedTools is undefined (inherit-all)', () => {
    expect(isChildWriteCapable(undefined, false)).toBe(true);
  });

  it('returns true for write_file', () => {
    expect(isChildWriteCapable(['read_file', 'write_file'], false)).toBe(true);
  });

  it('returns true for edit_file', () => {
    expect(isChildWriteCapable(['read_file', 'edit_file'], false)).toBe(true);
  });

  // L4-07 (#5546): patch_apply can mutate files and must trigger isolation.
  it('returns true for patch_apply alone (L4-07)', () => {
    expect(isChildWriteCapable(['read_file', 'grep', 'patch_apply'], false)).toBe(true);
  });

  it('returns true for unrestricted bash (no readOnlyBash)', () => {
    expect(isChildWriteCapable(['bash', 'read_file'], false)).toBe(true);
  });

  it('returns false for bash when readOnlyBash is true', () => {
    expect(isChildWriteCapable(['bash', 'read_file'], true)).toBe(false);
  });

  it('returns false when only read tools are present', () => {
    expect(isChildWriteCapable(['read_file', 'grep', 'glob'], false)).toBe(false);
  });

  it('returns false for an empty allowlist', () => {
    expect(isChildWriteCapable([], false)).toBe(false);
  });

  it('returns false for read-only tools with readOnlyBash true', () => {
    expect(isChildWriteCapable(['read_file', 'bash'], true)).toBe(false);
  });

  it('returns true when patch_apply and other write tools are present', () => {
    expect(isChildWriteCapable(['patch_apply', 'write_file'], false)).toBe(true);
  });
});
