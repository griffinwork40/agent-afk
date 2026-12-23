/**
 * Tests for `truncationRecoveryMessage` and related exports from
 * `providers/shared/truncation-recovery.ts` (#5933).
 *
 * Covers:
 *  - Message always starts with TRUNCATION_RECOVERY_PREFIX (item 1).
 *  - Tool names are sanitised before appearing in the message (item 4).
 */

import { describe, it, expect } from 'vitest';
import {
  TRUNCATION_RECOVERY_PREFIX,
  truncationRecoveryMessage,
} from './truncation-recovery.js';

describe('TRUNCATION_RECOVERY_PREFIX', () => {
  it('is a non-empty string', () => {
    expect(typeof TRUNCATION_RECOVERY_PREFIX).toBe('string');
    expect(TRUNCATION_RECOVERY_PREFIX.length).toBeGreaterThan(0);
  });
});

describe('truncationRecoveryMessage', () => {
  it('always starts with TRUNCATION_RECOVERY_PREFIX (item 1 — prefix invariant)', () => {
    expect(truncationRecoveryMessage([])).toMatch(
      new RegExp('^' + TRUNCATION_RECOVERY_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
    expect(truncationRecoveryMessage(['write_file'], 2048)).toMatch(
      new RegExp('^' + TRUNCATION_RECOVERY_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
  });

  it('includes the token limit when provided', () => {
    const msg = truncationRecoveryMessage(['bash'], 4096);
    expect(msg).toContain('4096 tokens');
  });

  it('omits the token limit when not provided', () => {
    const msg = truncationRecoveryMessage(['bash']);
    expect(msg).not.toContain('tokens');
    expect(msg).toContain('the output limit');
  });

  it('uses generic wording when no tool names are provided (hidden call)', () => {
    const msg = truncationRecoveryMessage([]);
    expect(msg).toContain('The tool call you were writing');
    expect(msg).not.toContain('The unfinished');
  });

  it('names the tool when one is provided', () => {
    const msg = truncationRecoveryMessage(['write_file']);
    expect(msg).toContain('write_file');
  });

  it('deduplicates tool names', () => {
    const msg = truncationRecoveryMessage(['bash', 'bash', 'bash']);
    // 'bash' should appear only once after dedup
    const occurrences = (msg.match(/\bbash\b/g) ?? []).length;
    expect(occurrences).toBe(1);
  });

  it('sanitises tool names with unsafe characters (item 4)', () => {
    // Model-produced names with unusual characters must be clamped to [A-Za-z0-9_.-]
    const msg = truncationRecoveryMessage(['evil<script>', 'name with spaces', 'ok_name.ext-1']);
    // unsafe characters in names are gone
    expect(msg).not.toContain('<script>');
    expect(msg).not.toContain('<');
    expect(msg).not.toContain('>');
    // safe name passes through unchanged
    expect(msg).toContain('ok_name.ext-1');
    // spaces in names are replaced with underscores (the message prose still has spaces)
    expect(msg).toContain('name_with_spaces');
    // angle-bracket chars replaced with underscores
    expect(msg).toContain('evil_script_');
  });

  it('sanitised names are still present in the message after clamping (item 4)', () => {
    // ensure the sanitized form appears in the message text
    const msg = truncationRecoveryMessage(['a!@#b']);
    expect(msg).toContain('a___b');
  });
});
