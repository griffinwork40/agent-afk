import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTurnNotice, readTurnNoticeCache, turnNoticeCachePath } from './turn-notice.js';

const INTERVAL = 1_000;
let cacheDir: string;

beforeEach(() => { cacheDir = mkdtempSync(join(tmpdir(), 'afk-turn-notice-')); });
afterEach(() => { rmSync(cacheDir, { recursive: true, force: true }); });

describe('createTurnNotice', () => {
  it('returns the message, then stays quiet inside the in-process cooldown', () => {
    let time = 10_000;
    const check = vi.fn(() => 'hello');
    const notice = createTurnNotice('demo', check, INTERVAL, { now: () => time, cacheDir });
    expect(notice()).toBe('hello');
    time += INTERVAL - 1;
    expect(notice()).toBeUndefined();
    expect(check).toHaveBeenCalledTimes(1);
    time += 1;
    expect(notice()).toBe('hello');
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('persists { checkedAt, data } and honours the cache across closures', () => {
    let time = 50_000;
    const now = () => time;
    expect(createTurnNotice('demo', () => 'x', INTERVAL, { now, cacheDir })()).toBe('x');
    const cached = readTurnNoticeCache(turnNoticeCachePath('demo', cacheDir));
    expect(cached).toEqual({ checkedAt: 50_000, data: { message: 'x' } });

    // A fresh closure (e.g. the next REPL session) is suppressed by the cache.
    const check = vi.fn(() => 'x');
    expect(createTurnNotice('demo', check, INTERVAL, { now, cacheDir })()).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
    time += INTERVAL;
    expect(createTurnNotice('demo', check, INTERVAL, { now, cacheDir })()).toBe('x');
  });

  it('does not write the cache when check has nothing to say', () => {
    const notice = createTurnNotice('quiet', () => null, INTERVAL, { now: () => 1, cacheDir });
    expect(notice()).toBeUndefined();
    expect(readTurnNoticeCache(turnNoticeCachePath('quiet', cacheDir))).toBeUndefined();
  });

  it('treats a corrupt cache file as absent', () => {
    writeFileSync(turnNoticeCachePath('demo', cacheDir), '{not json');
    expect(createTurnNotice('demo', () => 'ok', INTERVAL, { now: () => 1, cacheDir })()).toBe('ok');
    expect(JSON.parse(readFileSync(turnNoticeCachePath('demo', cacheDir), 'utf8'))).toMatchObject({ checkedAt: 1 });
  });

  it('swallows a throwing check', () => {
    const notice = createTurnNotice('boom', () => { throw new Error('x'); }, INTERVAL, { now: () => 1, cacheDir });
    expect(notice()).toBeUndefined();
  });

  it('keeps state local to each advisory id', () => {
    const now = () => 1;
    expect(createTurnNotice('a', () => 'A', INTERVAL, { now, cacheDir })()).toBe('A');
    expect(createTurnNotice('b', () => 'B', INTERVAL, { now, cacheDir })()).toBe('B');
  });
});
