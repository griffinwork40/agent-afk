/**
 * Pins the surface split of the typed tools' built-in credential floors.
 *
 * Every path here sits under `os.homedir()`, which the vitest setup redirects
 * to a throwaway fake home (`__test-utils__/redirect-paths-env.ts`), so no
 * real secret is ever read or written. Reads and writes go through the real
 * dispatcher -> handler -> resolveAndContain chain, so the surface signal is
 * the one production threads (`isNonInteractive` -> `context.interactive`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { SessionToolDispatcher } from '../dispatcher.js';
import type { ToolHandler } from '../types.js';
import { readFileHandler } from './read-file.js';
import { writeFileHandler } from './write-file.js';
import { _resetReadDenylistCacheForTests, getReadDenylistDescendants } from './read-denylist.js';
import {
  ALWAYS_WRITE_DENYLIST,
  HEADLESS_WRITE_DENYLIST,
  _resetWriteDenylistCacheForTests,
  getUnresolvedWriteDenylist,
} from './write-denylist.js';
import { builtinFloorApplies } from './floor-surface.js';
import { ungatedSensitiveRoot } from '../subagent/root-validation.js';

const NEEDLE = 'floor-surface-needle';
const signal = (): AbortSignal => new AbortController().signal;
const HOME = homedir();
const SSH = join(HOME, '.ssh');
const PRIVATE_KEY = join(SSH, 'id_floor_test');
const created: string[] = [];

function seed(path: string, body = NEEDLE): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  created.push(path);
  return path;
}

function dispatcher(headless: boolean): SessionToolDispatcher {
  return new SessionToolDispatcher({
    handlers: new Map<string, ToolHandler>([
      ['read_file', readFileHandler],
      ['write_file', writeFileHandler],
    ]),
    schemas: [],
    hookRegistry: undefined,
    permissions: { allowedTools: ['read_file', 'write_file'] },
    ...(headless ? { isNonInteractive: true } : {}),
  });
}

async function read(headless: boolean, file_path: string) {
  return dispatcher(headless).execute({ id: 'r', name: 'read_file', input: { file_path }, signal: signal() });
}

async function write(headless: boolean, file_path: string) {
  return dispatcher(headless).execute({
    id: 'w', name: 'write_file', input: { file_path, content: NEEDLE }, signal: signal(),
  });
}

beforeEach(() => {
  _resetReadDenylistCacheForTests();
  _resetWriteDenylistCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetReadDenylistCacheForTests();
  _resetWriteDenylistCacheForTests();
  for (const p of created.splice(0)) rmSync(p, { force: true });
});

describe('builtinFloorApplies', () => {
  it('applies unless the caller says interactive (fail closed on no scope)', () => {
    expect(builtinFloorApplies(undefined)).toBe(true);
    expect(builtinFloorApplies({})).toBe(true);
    expect(builtinFloorApplies({ interactive: false })).toBe(true);
    expect(builtinFloorApplies({ interactive: true })).toBe(false);
  });
});

describe('typed read floor by surface (real dispatcher chain)', () => {
  it('interactive: reads a built-in credential path', async () => {
    seed(PRIVATE_KEY);
    const result = await read(false, PRIVATE_KEY);
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain(NEEDLE);
  });

  it('interactive: an operator AFK_READ_DENYLIST entry is still denied', async () => {
    const secret = seed(join(HOME, 'operator-floor', 'token'));
    vi.stubEnv('AFK_READ_DENYLIST', join(HOME, 'operator-floor'));
    const result = await read(false, secret);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/protected credential\/secret path/);
    expect(result.content).not.toContain(NEEDLE);
  });

  it('headless: a built-in credential path is denied', async () => {
    seed(PRIVATE_KEY);
    const result = await read(true, PRIVATE_KEY);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/protected credential\/secret path/);
    expect(result.content).not.toContain(NEEDLE);
  });

  it('headless: the exact-file exceptions still read', async () => {
    for (const p of [
      join(SSH, 'known_hosts'),
      join(SSH, 'config'),
      join(SSH, 'id_floor_test.pub'),
      join(HOME, '.afk', 'config', 'mcp.json'),
    ]) {
      seed(p);
      const result = await read(true, p);
      expect(result.isError, p).not.toBe(true);
      expect(result.content).toContain(NEEDLE);
    }
  });

  it('no context: the handler called directly applies the full floor', async () => {
    seed(PRIVATE_KEY);
    const result = await readFileHandler({ file_path: PRIVATE_KEY }, signal());
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain(NEEDLE);
  });

  it('grep pruning follows the surface; operator entries always prune', () => {
    vi.stubEnv('AFK_READ_DENYLIST', join(HOME, 'operator-floor'));
    expect(getReadDenylistDescendants(HOME)).toContain('.ssh');
    expect(getReadDenylistDescendants(HOME, { interactive: true })).toEqual(['operator-floor']);
  });
});

describe('typed write floor by surface (real dispatcher chain)', () => {
  it('interactive: AFK config dir and a service dir are still denied', async () => {
    for (const p of [
      join(HOME, '.afk', 'config', 'floor-test.env'),
      join(HOME, '.afk', 'state', 'floor-test.json'),
      join(HOME, 'Library', 'LaunchAgents', 'floor.test.plist'),
      join(HOME, '.config', 'systemd', 'user', 'floor.service'),
    ]) {
      const result = await write(false, p);
      expect(result.isError, p).toBe(true);
      expect(result.content).toMatch(/refusing to write to protected path/);
    }
  });

  it('interactive: a dropped credential-family entry is writable', async () => {
    const target = join(SSH, 'floor-test-authorized');
    created.push(target);
    const result = await write(false, target);
    expect(result.isError).not.toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(NEEDLE);
  });

  it('headless: the same credential-family entry is denied', async () => {
    const result = await write(true, join(SSH, 'floor-test-authorized'));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/refusing to write to protected path/);
  });

  it('interactive: an operator AFK_WRITE_DENYLIST entry is still denied', async () => {
    vi.stubEnv('AFK_WRITE_DENYLIST', join(HOME, 'operator-write-floor'));
    const result = await write(false, join(HOME, 'operator-write-floor', 'x'));
    expect(result.isError).toBe(true);
  });

  it('the two tiers partition the built-in list; interactive keeps only the always tier', () => {
    const interactive = getUnresolvedWriteDenylist({ interactive: true });
    for (const p of ALWAYS_WRITE_DENYLIST) expect(interactive).toContain(p);
    for (const p of HEADLESS_WRITE_DENYLIST) expect(interactive).not.toContain(p);
    const headless = getUnresolvedWriteDenylist();
    for (const p of [...ALWAYS_WRITE_DENYLIST, ...HEADLESS_WRITE_DENYLIST]) expect(headless).toContain(p);
  });
});

describe('fork root guard stays surface-blind', () => {
  it('ungatedSensitiveRoot still refuses credential roots and their ancestors', () => {
    expect(ungatedSensitiveRoot(SSH)).toBeDefined();
    expect(ungatedSensitiveRoot(join(HOME, 'Library', 'Application Support'))).toBeDefined();
    expect(ungatedSensitiveRoot(join(HOME, 'projects', 'repo'))).toBeUndefined();
  });
});
