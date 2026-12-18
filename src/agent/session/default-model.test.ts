// Pins the single default-model resolver: env > project > user > default, with
// the loader's `??` empty-env semantics and file-level JSON selection.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDefaultModel, describeDefaultModelSource } from './default-model.js';

const TRACKED = ['AFK_HOME', 'AFK_MODEL', 'CLAUDE_MODEL'] as const;
let tmpRoot: string;
let cwdBefore: string;
let saved: Record<string, string | undefined>;

function writeUser(raw: string): void {
  const dir = join(tmpRoot, 'home', 'config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'afk.config.json'), raw, 'utf8');
}
function writeProject(raw: string): void {
  writeFileSync(join(tmpRoot, 'project', 'afk.config.json'), raw, 'utf8');
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'afk-default-model-'));
  mkdirSync(join(tmpRoot, 'project'), { recursive: true });
  cwdBefore = process.cwd();
  process.chdir(join(tmpRoot, 'project'));
  saved = {};
  for (const k of TRACKED) saved[k] = process.env[k];
  for (const k of TRACKED) delete process.env[k];
  process.env['AFK_HOME'] = join(tmpRoot, 'home');
});

afterEach(() => {
  process.chdir(cwdBefore);
  for (const k of TRACKED) {
    const v = saved[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('resolveDefaultModel — precedence', () => {
  it('defaults to medium when nothing is configured', () => {
    const r = resolveDefaultModel();
    expect(r.value).toBe('medium');
    expect(describeDefaultModelSource(r.source)).toBe('default');
  });

  it('honours the user afk.config.json model', () => {
    writeUser(JSON.stringify({ model: 'opus' }));
    const r = resolveDefaultModel();
    expect(r.value).toBe('opus');
    expect(describeDefaultModelSource(r.source)).toBe('user afk.config.json');
  });

  it('lowercases known aliases like the loader, passes unknown ids through', () => {
    writeUser(JSON.stringify({ model: 'OPUS' }));
    expect(resolveDefaultModel().value).toBe('opus');
    writeUser(JSON.stringify({ model: 'gpt-5.6-Sol' }));
    expect(resolveDefaultModel().value).toBe('gpt-5.6-Sol');
  });

  it('project config outranks the user config', () => {
    writeUser(JSON.stringify({ model: 'opus' }));
    writeProject(JSON.stringify({ model: 'haiku' }));
    const r = resolveDefaultModel();
    expect(r.value).toBe('haiku');
    expect(describeDefaultModelSource(r.source)).toBe('project afk.config.json');
  });

  it('file-level selection: a project file without model yields the default, not the user value', () => {
    writeUser(JSON.stringify({ model: 'opus' }));
    writeProject(JSON.stringify({ theme: 'dark' }));
    expect(resolveDefaultModel().value).toBe('medium');
  });

  it('a malformed project file falls through to the user file', () => {
    writeUser(JSON.stringify({ model: 'opus' }));
    writeProject('{not json');
    expect(resolveDefaultModel().value).toBe('opus');
  });

  it('AFK_MODEL beats JSON and reports the shadowed file value', () => {
    writeUser(JSON.stringify({ model: 'opus' }));
    process.env['AFK_MODEL'] = 'sonnet';
    const r = resolveDefaultModel();
    expect(r.value).toBe('sonnet');
    expect(describeDefaultModelSource(r.source)).toBe('env AFK_MODEL');
    expect(r.shadowedJson?.value).toBe('opus');
    expect(r.shadowedJson?.tier).toBe('user');
  });

  it('CLAUDE_MODEL applies when AFK_MODEL is unset', () => {
    writeUser(JSON.stringify({ model: 'opus' }));
    process.env['CLAUDE_MODEL'] = 'haiku';
    const r = resolveDefaultModel();
    expect(r.value).toBe('haiku');
    expect(describeDefaultModelSource(r.source)).toBe('env CLAUDE_MODEL');
  });

  it('an empty AFK_MODEL neither overrides nor falls to CLAUDE_MODEL (loader ?? semantics)', () => {
    writeUser(JSON.stringify({ model: 'opus' }));
    process.env['AFK_MODEL'] = '';
    process.env['CLAUDE_MODEL'] = 'haiku';
    expect(resolveDefaultModel().value).toBe('opus');
    rmSync(join(tmpRoot, 'home', 'config', 'afk.config.json'));
    expect(resolveDefaultModel().value).toBe('medium');
  });
});
