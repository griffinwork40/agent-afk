/**
 * Unit tests for readJsonFile(), readJsonTiers() and firstLoadedTier().
 *
 * @module config/json-tier-read.test
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readJsonFile, readJsonTiers, firstLoadedTier } from './json-tier-read.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

let tmpDir: string;
let originalCwd: string;
let originalHome: string | undefined;

function setupTmp(): void {
  tmpDir = join(tmpdir(), `afk-json-tier-read-test-${process.pid}-${Date.now()}`);
  mkdirSync(join(tmpDir, 'project'), { recursive: true });
  mkdirSync(join(tmpDir, 'home', 'config'), { recursive: true });
  mkdirSync(join(tmpDir, 'home'), { recursive: true });
  originalCwd = process.cwd();
  originalHome = process.env['AFK_HOME'];
  process.chdir(join(tmpDir, 'project'));
  process.env['AFK_HOME'] = join(tmpDir, 'home');
}

function teardownTmp(): void {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env['AFK_HOME'];
  else process.env['AFK_HOME'] = originalHome;
  rmSync(tmpDir, { recursive: true, force: true });
}

function writeProjectConfig(content: string): string {
  const p = join(tmpDir, 'project', 'afk.config.json');
  writeFileSync(p, content, 'utf-8');
  return p;
}

function writeUserConfig(content: string): string {
  const p = join(tmpDir, 'home', 'config', 'afk.config.json');
  writeFileSync(p, content, 'utf-8');
  return p;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('readJsonTiers()', () => {
  beforeEach(setupTmp);
  afterEach(teardownTmp);

  it('returns absent for all tiers when no files exist', () => {
    const reads = readJsonTiers();
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const r of reads) {
      expect(r.status).toBe('absent');
    }
  });

  it('returns ok with parsed value for a valid project config', () => {
    writeProjectConfig(JSON.stringify({ model: 'sonnet' }));
    const reads = readJsonTiers();
    const project = reads.find((r) => r.tier === 'project');
    expect(project).toBeDefined();
    expect(project!.status).toBe('ok');
    if (project!.status === 'ok') {
      expect(project!.value).toEqual({ model: 'sonnet' });
    }
  });

  it('returns ok for user tier independently of project tier', () => {
    writeUserConfig(JSON.stringify({ maxTokens: 4096 }));
    const reads = readJsonTiers();
    const user = reads.find((r) => r.tier === 'user');
    const project = reads.find((r) => r.tier === 'project');
    expect(user!.status).toBe('ok');
    expect(project!.status).toBe('absent');
    if (user!.status === 'ok') {
      expect(user!.value).toEqual({ maxTokens: 4096 });
    }
  });

  it('returns malformed when JSON is invalid', () => {
    writeProjectConfig('{ not valid json }');
    const reads = readJsonTiers();
    const project = reads.find((r) => r.tier === 'project');
    expect(project!.status).toBe('malformed');
    if (project!.status === 'malformed') {
      expect(project!.error).toBeInstanceOf(Error);
    }
  });

  it('returns not-object when top-level value is an array', () => {
    writeProjectConfig(JSON.stringify([1, 2, 3]));
    const reads = readJsonTiers();
    const project = reads.find((r) => r.tier === 'project');
    expect(project!.status).toBe('not-object');
    // The parsed value is kept so consumers can preserve legacy handling.
    if (project!.status === 'not-object') expect(project!.value).toEqual([1, 2, 3]);
  });

  it('returns not-object when top-level value is a string', () => {
    writeProjectConfig(JSON.stringify('hello'));
    const reads = readJsonTiers();
    const project = reads.find((r) => r.tier === 'project');
    expect(project!.status).toBe('not-object');
  });

  it('returns not-object when top-level value is null', () => {
    writeProjectConfig('null');
    const reads = readJsonTiers();
    const project = reads.find((r) => r.tier === 'project');
    expect(project!.status).toBe('not-object');
  });

  it('returns not-object when top-level value is a number', () => {
    writeProjectConfig('42');
    const reads = readJsonTiers();
    const project = reads.find((r) => r.tier === 'project');
    expect(project!.status).toBe('not-object');
  });

  it('populates label from TIER_LABELS for each tier', () => {
    const reads = readJsonTiers();
    for (const r of reads) {
      expect(typeof r.label).toBe('string');
      expect(r.label.length).toBeGreaterThan(0);
    }
    const project = reads.find((r) => r.tier === 'project');
    expect(project!.label).toBe('project afk.config.json');
    const user = reads.find((r) => r.tier === 'user');
    expect(user!.label).toBe('user afk.config.json');
  });

  it('returns tiers in descending precedence order (project first)', () => {
    const reads = readJsonTiers();
    expect(reads[0]!.tier).toBe('project');
    expect(reads[1]!.tier).toBe('user');
  });

  it('returns ok for both tiers when both files exist', () => {
    writeProjectConfig(JSON.stringify({ model: 'opus' }));
    writeUserConfig(JSON.stringify({ model: 'sonnet' }));
    const reads = readJsonTiers();
    const project = reads.find((r) => r.tier === 'project');
    const user = reads.find((r) => r.tier === 'user');
    expect(project!.status).toBe('ok');
    expect(user!.status).toBe('ok');
  });
});

describe('firstLoadedTier()', () => {
  beforeEach(setupTmp);
  afterEach(teardownTmp);

  it('returns undefined when all tiers are absent', () => {
    const reads = readJsonTiers();
    expect(firstLoadedTier(reads)).toBeUndefined();
  });

  it('returns the first ok tier', () => {
    writeProjectConfig(JSON.stringify({ model: 'opus' }));
    writeUserConfig(JSON.stringify({ model: 'sonnet' }));
    const reads = readJsonTiers();
    const first = firstLoadedTier(reads);
    expect(first).toBeDefined();
    expect(first!.tier).toBe('project');
    expect(first!.status).toBe('ok');
    if (first!.status === 'ok') {
      expect(first!.value).toEqual({ model: 'opus' });
    }
  });

  it('returns user tier when project is absent', () => {
    writeUserConfig(JSON.stringify({ model: 'sonnet' }));
    const reads = readJsonTiers();
    const first = firstLoadedTier(reads);
    expect(first!.tier).toBe('user');
  });

  it('falls through a malformed tier to the next ok tier', () => {
    writeProjectConfig('{ bad json }');
    writeUserConfig(JSON.stringify({ model: 'haiku' }));
    const reads = readJsonTiers();
    const first = firstLoadedTier(reads);
    expect(first!.tier).toBe('user');
    expect(first!.status).toBe('ok');
  });

  it('returns undefined when only malformed tiers exist', () => {
    writeProjectConfig('{ bad }');
    const reads = readJsonTiers();
    expect(firstLoadedTier(reads)).toBeUndefined();
  });

  it('falls through a not-object tier to the next ok tier', () => {
    writeProjectConfig('[]');
    writeUserConfig(JSON.stringify({ model: 'haiku' }));
    expect(firstLoadedTier(readJsonTiers())!.tier).toBe('user');
  });
});

describe('readJsonFile()', () => {
  beforeEach(setupTmp);
  afterEach(teardownTmp);

  it('reads a single file outside the tier list', () => {
    const p = join(tmpDir, 'elsewhere.json');
    writeFileSync(p, JSON.stringify({ a: 1 }), 'utf-8');
    expect(readJsonFile(p)).toEqual({ status: 'ok', value: { a: 1 } });
  });

  it('classifies absent, malformed and not-object files', () => {
    expect(readJsonFile(join(tmpDir, 'missing.json'))).toEqual({ status: 'absent' });
    expect(readJsonFile(writeProjectConfig('{ nope')).status).toBe('malformed');
    expect(readJsonFile(writeProjectConfig('null'))).toEqual({ status: 'not-object', value: null });
  });

  it('agrees with readJsonTiers for the same path', () => {
    const p = writeUserConfig(JSON.stringify({ model: 'opus' }));
    const tier = readJsonTiers().find((r) => r.path === p)!;
    expect(tier).toMatchObject(readJsonFile(p));
  });
});
