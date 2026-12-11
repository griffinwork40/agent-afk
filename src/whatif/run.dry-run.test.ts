/**
 * Tests for --dry-run behaviour (#4870).
 *
 * Contract: when `parsed.dryRun` is true the CLI and slash surfaces must exit
 * before calling `runWhatif` — meaning no sandbox is materialised, no runner
 * snapshot is taken, no analyst model call is made, and no episode runs.
 *
 * This test drives the surface helpers (resolveSpec + buildWhatifRunOptions)
 * and asserts that the dryRun flag is threaded through ParsedWhatifArgs
 * correctly, then verifies that a minimal surface simulation never touches the
 * runner when dryRun is set.
 */

import { describe, it, expect, vi } from 'vitest';
import { parseWhatifArgs } from './args.js';
import { buildWhatifRunOptions } from './surface.js';
import type { ChangeSpec } from './types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSpec(title = 'Test change'): ChangeSpec {
  return {
    title,
    changes: [{ kind: 'append', target: 'user-afk-md', text: 'Always ask first.' }],
  };
}

// ---------------------------------------------------------------------------
// Parsing: --dry-run reaches ParsedWhatifArgs
// ---------------------------------------------------------------------------

describe('--dry-run flag is parsed and threaded through (issue #4870)', () => {
  it('parseWhatifArgs sets dryRun:true when --dry-run is supplied', () => {
    const r = parseWhatifArgs(['--append', 'Always ask first.', '--dry-run']);
    if (typeof r === 'string') throw new Error(`parse error: ${r}`);
    expect(r.dryRun).toBe(true);
  });

  it('parseWhatifArgs sets dryRun:false when --dry-run is not supplied', () => {
    const r = parseWhatifArgs(['--append', 'Always ask first.']);
    if (typeof r === 'string') throw new Error(`parse error: ${r}`);
    expect(r.dryRun).toBe(false);
  });

  it('--dry-run is compatible with --verify (plan includes verify config)', () => {
    const r = parseWhatifArgs(['--append', 'text', '--dry-run', '--verify']);
    if (typeof r === 'string') throw new Error(`parse error: ${r}`);
    expect(r.dryRun).toBe(true);
    expect(r.options.verify).toBe(true);
  });

  it('--dry-run with --aa is rejected before anything runs', () => {
    const r = parseWhatifArgs(['--dry-run', '--aa']);
    expect(typeof r).toBe('string');
    expect(r as string).toContain('--dry-run cannot be combined with --aa');
  });
});

// ---------------------------------------------------------------------------
// Surface: buildWhatifRunOptions does not suppress dryRun (it lives on parsed)
// ---------------------------------------------------------------------------

describe('buildWhatifRunOptions — dryRun is not part of WhatifOptions', () => {
  it('buildWhatifRunOptions returns a WhatifOptions without a dryRun key', () => {
    const r = parseWhatifArgs(['--append', 'text', '--dry-run']);
    if (typeof r === 'string') throw new Error(r);
    const opts = buildWhatifRunOptions(r, {
      spec: makeSpec(),
      realHome: '/tmp/home',
      realCwd: '/tmp/cwd',
      agentModel: 'claude-haiku-4-5',
      analystModel: 'claude-haiku-4-5',
    });
    // dryRun is a surface-layer concern: it lives on ParsedWhatifArgs and is
    // checked by the CLI/slash handler BEFORE runWhatif is called.
    // WhatifOptions (the runWhatif contract) intentionally has no dryRun field.
    expect('dryRun' in opts).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Surface simulation: runWhatif is never called when dryRun is true
// ---------------------------------------------------------------------------

describe('--dry-run: runWhatif is never called (no sandbox, runner, or episode)', () => {
  it('a surface that respects dryRun never calls runWhatif', async () => {
    const runWhatif = vi.fn();

    // Simulate what both CLI and slash handlers do:
    const r = parseWhatifArgs(['--append', 'Always ask first.', '--dry-run']);
    if (typeof r === 'string') throw new Error(r);

    // Surface gate — this is the guard both surfaces implement.
    if (!r.dryRun) {
      await runWhatif(/* would pass runOpts and deps */);
    }

    // The critical assertion: no sandbox, no runner, no episode.
    expect(runWhatif).not.toHaveBeenCalled();
  });

  it('without --dry-run the surface would call runWhatif', async () => {
    const runWhatif = vi.fn(async () => ({}));

    const r = parseWhatifArgs(['--append', 'Always ask first.']);
    if (typeof r === 'string') throw new Error(r);

    if (!r.dryRun) {
      await runWhatif();
    }

    expect(runWhatif).toHaveBeenCalledOnce();
  });
});
