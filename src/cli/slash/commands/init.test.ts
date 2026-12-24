/**
 * Tests for /init — startPresenceTurn and startTitleTurn lifecycle.
 */

import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutputEvent } from '../../../agent/types.js';
import type { SlashContext, SessionStats } from '../types.js';
import { initCmd } from './init.js';

// --- fakes ---

function makeStats(): SessionStats {
  return {
    totalTurns: 0, totalCostUsd: 0, unpricedTurns: 0, totalTokens: 0,
    totalDurationMs: 0, sessionStartTime: Date.now(), turnCosts: [],
    turnTokens: [], turns: [], model: 'sonnet', permissionMode: 'bypassPermissions',
  };
}
const done = (): OutputEvent => ({ type: 'done' } as OutputEvent);
const chunk = (t: string): OutputEvent => ({ type: 'chunk', chunk: { type: 'content', content: t } } as OutputEvent);

function fakeSession(events: OutputEvent[] = [], throws = false) {
  async function* gen(): AsyncIterable<OutputEvent> {
    if (throws) throw new Error('stream error');
    for (const e of events) yield e;
  }
  return { sendMessageStream: vi.fn().mockImplementation(() => gen()), interrupt: vi.fn() };
}

function makeCtx(session: ReturnType<typeof fakeSession>): SlashContext {
  return {
    session: { current: session } as unknown as SlashContext['session'],
    stats: makeStats(),
    out: { line: () => {}, raw: () => {}, success: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ui: { clearScreen: vi.fn(), repaintStatusLine: vi.fn() },
  };
}

// --- path indirection: point cwd at a tmp dir with no AFK.md/CLAUDE.md ---
const EMPTY_DIR = import.meta.dirname ?? tmpdir();
beforeEach(() => vi.spyOn(process, 'cwd').mockReturnValue(EMPTY_DIR));
afterEach(() => vi.restoreAllMocks());

// --- startPresenceTurn ---

describe('/init — startPresenceTurn', () => {
  it('passes raw input string when rawInput provided', async () => {
    const inputs: string[] = [];
    const ctx = makeCtx(fakeSession([chunk('ok'), done()]));
    ctx.startPresenceTurn = (s) => { inputs.push(s); return () => {}; };
    await initCmd.handler(ctx, '--force', undefined, '/init   --force');
    expect(inputs).toEqual(['/init   --force']);
  });

  it('falls back to constructed string when rawInput absent', async () => {
    const inputs: string[] = [];
    const ctx = makeCtx(fakeSession([chunk('ok'), done()]));
    ctx.startPresenceTurn = (s) => { inputs.push(s); return () => {}; };
    await initCmd.handler(ctx, '');
    expect(inputs).toEqual(['/init']);
  });

  it('end callback fires on success', async () => {
    let ended = 0;
    const ctx = makeCtx(fakeSession([chunk('ok'), done()]));
    ctx.startPresenceTurn = () => () => { ended++; };
    await initCmd.handler(ctx, '');
    expect(ended).toBe(1);
  });

  it('end callback fires when stream throws', async () => {
    let ended = 0;
    const ctx = makeCtx(fakeSession([], true));
    ctx.startPresenceTurn = () => () => { ended++; };
    await initCmd.handler(ctx, '');
    expect(ended).toBe(1);
  });

  it('no-op when absent', async () => {
    const ctx = makeCtx(fakeSession([chunk('ok'), done()]));
    await expect(initCmd.handler(ctx, '')).resolves.toBe('continue');
  });
});

// --- startTitleTurn ---

describe('/init — startTitleTurn', () => {
  it('end callback fires on success', async () => {
    const calls: string[] = [];
    const ctx = makeCtx(fakeSession([chunk('ok'), done()]));
    ctx.startTitleTurn = () => { calls.push('start'); return () => calls.push('end'); };
    await initCmd.handler(ctx, '');
    expect(calls).toContain('end');
  });

  it('end callback fires when stream throws', async () => {
    const calls: string[] = [];
    const ctx = makeCtx(fakeSession([], true));
    ctx.startTitleTurn = () => { calls.push('start'); return () => calls.push('end'); };
    await initCmd.handler(ctx, '');
    expect(calls).toContain('start');
    expect(calls).toContain('end');
  });
});

// --- both hooks together ---

describe('/init — both hooks', () => {
  it('both end callbacks fire on success', async () => {
    let p = 0, t = 0;
    const ctx = makeCtx(fakeSession([chunk('ok'), done()]));
    ctx.startPresenceTurn = () => () => { p++; };
    ctx.startTitleTurn = () => () => { t++; };
    await initCmd.handler(ctx, '');
    expect(p).toBe(1); expect(t).toBe(1);
  });

  it('both end callbacks fire when stream throws', async () => {
    let p = 0, t = 0;
    const ctx = makeCtx(fakeSession([], true));
    ctx.startPresenceTurn = () => () => { p++; };
    ctx.startTitleTurn = () => () => { t++; };
    await initCmd.handler(ctx, '');
    expect(p).toBe(1); expect(t).toBe(1);
  });
});
