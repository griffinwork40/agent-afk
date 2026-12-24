/**
 * Tests for runSkillDispatchTurn — the shared core that owns the arm →
 * preflight → build → stream → dispose sequence for skill-slash dispatch.
 *
 * Coverage:
 *   - Payload shape: breadcrumb + instruction (and image tail when attached)
 *   - Preflight callback: invoked inside the armed renderer; manifest
 *     prepended to payload when provided
 *   - Preflight failure isolation: thrown callback → falls back to no
 *     manifest, dispatch still runs
 *   - Renderer lifecycle: dispose always runs, even on stream error
 *   - Errors propagate to caller for per-skill formatting
 *   - Terminal title lifecycle, including prompts and surfaces without the title hook
 */

import { readPresenceFiles, writePresenceFile } from '../../../agent/awareness/presence.js';
import { startPresenceTurn } from '../../commands/interactive/turn-presence.js';
import { waitFor } from '../../../__test-utils__/wait-for.js';
import { basename } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { SkillMetadata } from '../../../skills/skill-registry.js';
import type { ImageAttachment } from '../../input/attachments.js';
import type { SlashContext, SessionStats } from '../types.js';
import type { OutputEvent } from '../../../agent/types.js';
import { runSkillDispatchTurn } from './run-skill-dispatch-turn.js';
import { saveSession } from '../../session-store.js';
import { setReplTitle, startReplTitleTurn } from '../../_lib/repl-terminal-title.js';
import { makeReplElicitationHandler } from '../../elicitation/repl-handler.js';

vi.mock('../../session-store.js', () => ({ saveSession: vi.fn() }));

function fakeDone(metadata?: Record<string, unknown>): OutputEvent {
  return { type: 'done', ...(metadata ? { metadata } : {}) } as OutputEvent;
}

function fakeAssistantMessage(text: string): OutputEvent {
  return {
    type: 'message',
    message: { role: 'assistant', content: text },
  } as OutputEvent;
}

function fakeToolUse(id: string, name = 'bash'): OutputEvent {
  return {
    type: 'chunk',
    chunk: { type: 'tool_use_detail', toolUseId: id, toolName: name, toolInput: 'x' },
  } as OutputEvent;
}

function fakeToolResult(id: string): OutputEvent {
  return {
    type: 'chunk',
    chunk: { type: 'tool_result', toolUseId: id, content: 'ok', isError: false },
  } as OutputEvent;
}

function makeStats(): SessionStats {
  return {
    totalTurns: 0,
    totalCostUsd: 0,
    unpricedTurns: 0,
    totalTokens: 0,
    totalDurationMs: 0,
    sessionStartTime: Date.now(),
    turnCosts: [],
    turnTokens: [],
    turns: [],
    model: 'sonnet',
    permissionMode: 'bypassPermissions',
  };
}

function fakeContent(text: string): OutputEvent {
  return {
    type: 'chunk',
    chunk: { type: 'content', content: text },
  };
}

interface FakeSession {
  sendMessageStream: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
}

function fakeSession(events: OutputEvent[] = []): FakeSession {
  async function* gen(): AsyncIterable<OutputEvent> {
    for (const e of events) yield e;
  }
  return {
    sendMessageStream: vi.fn().mockImplementation(() => gen()),
    interrupt: vi.fn().mockResolvedValue(undefined),
  };
}

function makeCtx(session: FakeSession): { ctx: SlashContext; lines: string[] } {
  const lines: string[] = [];
  const ctx: SlashContext = {
    session: { current: session } as unknown as SlashContext['session'],
    stats: makeStats(),
    out: {
      line: (t = '') => lines.push(t),
      raw: (t) => lines.push(t),
      success: (t) => lines.push(`SUCCESS:${t}`),
      info: (t) => lines.push(`INFO:${t}`),
      warn: (t) => lines.push(`WARN:${t}`),
      error: (t) => lines.push(`ERROR:${t}`),
    },
    ui: { clearScreen: vi.fn(), repaintStatusLine: vi.fn() },
  };
  return { ctx, lines };
}

function makeSkill(name = 'mint'): SkillMetadata {
  return {
    name,
    description: `${name} skill`,
    handler: async () => undefined,
  };
}

describe('runSkillDispatchTurn — payload shape', () => {
  it('sends a 2-block payload when no preflight and no attachments', async () => {
    const session = fakeSession([fakeContent('ok\n')]);
    const { ctx } = makeCtx(session);

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: 'idea',
    });

    expect(session.sendMessageStream).toHaveBeenCalledTimes(1);
    const msg = session.sendMessageStream.mock.calls[0]?.[0] as ContentBlockParam[];
    expect(msg).toHaveLength(2);
    expect(msg[0]).toMatchObject({ type: 'text' });
    expect((msg[0] as { type: 'text'; text: string }).text).toContain('mint');
  });

  it('appends image blocks at the tail when attachments are passed', async () => {
    const session = fakeSession([fakeContent('ok\n')]);
    const { ctx } = makeCtx(session);
    const img: ImageAttachment = {
      id: 'img-1',
      mediaType: 'image/png',
      bytes: Buffer.from('data'),
      sizeBytes: 4,
    };

    await runSkillDispatchTurn(ctx, {
      skillName: 'forge',
      skillMeta: makeSkill('forge'),
      args: 'idea',
      attachments: [img],
    });

    const msg = session.sendMessageStream.mock.calls[0]?.[0] as ContentBlockParam[];
    expect(msg).toHaveLength(3);
    expect(msg[2]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png' },
    });
  });

  it('prepends manifest block when preflight returns a string', async () => {
    const session = fakeSession([fakeContent('ok\n')]);
    const { ctx } = makeCtx(session);
    const manifest = '<preflight-context skill="review">data</preflight-context>';

    await runSkillDispatchTurn(ctx, {
      skillName: 'review',
      skillMeta: makeSkill('review'),
      args: '',
      preflight: async () => manifest,
    });

    const msg = session.sendMessageStream.mock.calls[0]?.[0] as ContentBlockParam[];
    expect(msg).toHaveLength(3);
    expect(msg[0]).toEqual({ type: 'text', text: manifest });
  });

  it('stays at 2 blocks when preflight returns undefined', async () => {
    const session = fakeSession([fakeContent('ok\n')]);
    const { ctx } = makeCtx(session);

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
      preflight: async () => undefined,
    });

    const msg = session.sendMessageStream.mock.calls[0]?.[0] as ContentBlockParam[];
    expect(msg).toHaveLength(2);
  });

  it('preserves [manifest, breadcrumb, instruction, image] ordering with both', async () => {
    const session = fakeSession([fakeContent('ok\n')]);
    const { ctx } = makeCtx(session);
    const manifest = '<m>x</m>';
    const img: ImageAttachment = {
      id: 'img-1',
      mediaType: 'image/jpeg',
      bytes: Buffer.from('j'),
      sizeBytes: 1,
    };

    await runSkillDispatchTurn(ctx, {
      skillName: 'review',
      skillMeta: makeSkill('review'),
      args: '277',
      preflight: async () => manifest,
      attachments: [img],
    });

    const msg = session.sendMessageStream.mock.calls[0]?.[0] as ContentBlockParam[];
    expect(msg).toHaveLength(4);
    expect(msg[0]).toEqual({ type: 'text', text: manifest });
    expect(msg[1]).toMatchObject({ type: 'text' });
    expect(msg[2]).toMatchObject({ type: 'text' });
    expect(msg[3]).toMatchObject({ type: 'image', source: { media_type: 'image/jpeg' } });
  });
});

describe('runSkillDispatchTurn — preflight failure isolation', () => {
  it('swallows synchronous throws from preflight and falls back to 2-block dispatch', async () => {
    const session = fakeSession([fakeContent('ok\n')]);
    const { ctx } = makeCtx(session);

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
      preflight: async () => {
        throw new Error('preflight broke');
      },
    });

    expect(session.sendMessageStream).toHaveBeenCalledTimes(1);
    const msg = session.sendMessageStream.mock.calls[0]?.[0] as ContentBlockParam[];
    // 2 blocks — no manifest prepended on failure
    expect(msg).toHaveLength(2);
  });

  it('preflight is awaited (async preflight is consumed)', async () => {
    const session = fakeSession([fakeContent('ok\n')]);
    const { ctx } = makeCtx(session);
    const order: string[] = [];

    await runSkillDispatchTurn(ctx, {
      skillName: 'review',
      skillMeta: makeSkill('review'),
      args: '',
      preflight: async () => {
        await new Promise((r) => setTimeout(r, 5));
        order.push('preflight-done');
        return undefined;
      },
    });

    order.push('after-dispatch');
    expect(order).toEqual(['preflight-done', 'after-dispatch']);
  });
});

describe('runSkillDispatchTurn — error propagation', () => {
  it('stream errors propagate to the caller for per-skill formatting', async () => {
    const session = fakeSession();
    session.sendMessageStream.mockImplementation(async function* () {
      throw new Error('stream blew up');
    });
    const { ctx } = makeCtx(session);

    await expect(
      runSkillDispatchTurn(ctx, {
        skillName: 'mint',
        skillMeta: makeSkill('mint'),
        args: '',
      }),
    ).rejects.toThrow('stream blew up');
  });
});

describe('runSkillDispatchTurn — terminal title', () => {
  const base = `afk — ${basename(process.cwd())}`;
  const running = `\x1b]2;${base} · running\x07`;
  const needsInput = `\x1b]2;${base} · needs input\x07`;
  const idle = `\x1b]2;${base}\x07`;
  const params = { skillName: 'mint', skillMeta: makeSkill(), args: '' };
  const originalTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const titles: string[] = [];
  let restoreWrite: () => void;

  beforeEach(() => {
    titles.length = 0;
    vi.stubEnv('AFK_TERM_TITLE', undefined);
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((data) => {
      if (typeof data === 'string' && data.startsWith('\x1b]2;')) titles.push(data);
      return true;
    });
    restoreWrite = () => write.mockRestore();
  });

  afterEach(() => {
    setReplTitle('closed');
    restoreWrite();
    vi.unstubAllEnvs();
    if (originalTTY) Object.defineProperty(process.stdout, 'isTTY', originalTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  });

  it('sets running then idle on success', async () => {
    const { ctx } = makeCtx(fakeSession([fakeAssistantMessage('done'), fakeDone()]));
    ctx.startTitleTurn = startReplTitleTurn;

    await expect(runSkillDispatchTurn(ctx, params)).resolves.toBe('done');
    expect(titles).toEqual([running, idle]);
  });

  it('restores idle when the stream throws', async () => {
    const session = fakeSession();
    session.sendMessageStream.mockImplementation(async function* () {
      throw new Error('stream blew up');
    });
    const { ctx } = makeCtx(session);
    ctx.startTitleTurn = startReplTitleTurn;

    await expect(runSkillDispatchTurn(ctx, params)).rejects.toThrow('stream blew up');
    expect(titles).toEqual([running, idle]);
  });

  it.each([true, false])('writes prompt titles only with the title hook (present: %s)', async (withHook) => {
    const session = fakeSession();
    let titlesAtPrompt: string[] = [];
    const prompt = makeReplElicitationHandler({
      readLine: async () => {
        titlesAtPrompt = [...titles];
        return 'Alice';
      },
      writer: { line: () => {} },
      pendingCount: () => 0,
    });
    session.sendMessageStream.mockImplementation(async function* () {
      await prompt({
        serverName: 'agent', origin: 'agent', type: 'text', message: 'What is your name?',
      }, { signal: new AbortController().signal });
      yield fakeDone();
    });
    const { ctx } = makeCtx(session);
    if (withHook) ctx.startTitleTurn = startReplTitleTurn;

    await runSkillDispatchTurn(ctx, params);
    expect(titlesAtPrompt).toEqual(withHook ? [running, needsInput] : []);
    expect(titles).toEqual(withHook ? [running, needsInput, running, idle] : []);
  });
});

// ---------------------------------------------------------------------------
// Soft-stop (ESC) tests — mirrors runTurn's ESC soft-stop suite
// (turn-handler.test.ts) but scoped to the skill-dispatch loop. Closes the
// gap PR #546 called out as deferred: ESC during a /skill turn was silently
// dropped because `runSkillDispatchTurn` never wired `setSoftStopHandler`.
//
// Tests assert against session state (interrupt called, handler cleared),
// NOT against the renderer string — visible-success-with-silent-stop is
// exactly the failure mode the soft-stop UX exists to prevent.
// ---------------------------------------------------------------------------

describe('runSkillDispatchTurn — ESC soft-stop', () => {
  /**
   * Build a fake session whose stream fires the installed soft-stop
   * handler after `fireAfterIndex` events have been yielded. The
   * handler-install plumbing receives the installed closure via
   * `ctx.setSoftStopHandler` (mirrors how `surface.setSoftStopHandler`
   * stores it on the InputSurface).
   */
  function makeSoftStopCtx(events: OutputEvent[], fireAfterIndex: number): {
    ctx: SlashContext;
    session: FakeSession;
    setSoftStopHandler: ReturnType<typeof vi.fn>;
  } {
    let installedHandler: (() => void) | null = null;
    let yieldedCount = 0;

    async function* gen(): AsyncIterable<OutputEvent> {
      for (const e of events) {
        if (yieldedCount === fireAfterIndex && installedHandler) {
          installedHandler();
        }
        yield e;
        yieldedCount++;
      }
    }
    const session: FakeSession = {
      sendMessageStream: vi.fn().mockImplementation(() => gen()),
      interrupt: vi.fn().mockResolvedValue(undefined),
    };

    const setSoftStopHandler = vi.fn((handler: (() => void) | null) => {
      installedHandler = handler;
    });

    const { ctx } = makeCtx(session);
    ctx.setSoftStopHandler = setSoftStopHandler;
    return { ctx, session, setSoftStopHandler };
  }

  it('calls session.interrupt() when soft-stop fires mid-stream', async () => {
    const events: OutputEvent[] = [
      fakeContent('partial'),
      fakeContent('more partial'),
    ];
    const { ctx, session } = makeSoftStopCtx(events, /*fireAfterIndex*/ 0);

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    // Core assertion: ESC was honored — stream halted via interrupt.
    expect(session.interrupt).toHaveBeenCalledTimes(1);
  });

  it('clears the soft-stop handler in finally after dispatch completes', async () => {
    const { ctx, setSoftStopHandler } = makeSoftStopCtx([fakeContent('ok')], -1);

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    // setSoftStopHandler is called twice: install at start, null in finally.
    const calls = setSoftStopHandler.mock.calls;
    expect(calls.length).toBe(2);
    expect(calls[0]?.[0]).toBeTypeOf('function');
    expect(calls[1]?.[0]).toBeNull();
  });

  it('does NOT call session.interrupt() on a normal dispatch (no ESC)', async () => {
    const { ctx, session } = makeSoftStopCtx(
      [fakeContent('full'), fakeContent('answer')],
      /*fireAfterIndex*/ -1, // never fire
    );

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    expect(session.interrupt).not.toHaveBeenCalled();
  });

  it('does not record the turn when soft-stop interrupted the stream', async () => {
    const events: OutputEvent[] = [
      fakeContent('partial'),
      fakeAssistantMessage('partial answer'),
      fakeDone({ totalCostUsd: 0.5 }),
    ];
    const { ctx } = makeSoftStopCtx(events, /*fireAfterIndex*/ 0);
    const appendTurn = vi.fn(async () => {});
    ctx.transcript = { appendTurn };

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    // The break fired before 'done' was consumed → no stats, no transcript.
    expect(ctx.stats.totalTurns).toBe(0);
    expect(ctx.stats.totalCostUsd).toBe(0);
    expect(appendTurn).not.toHaveBeenCalled();
  });

  it('clears handler even when the stream throws', async () => {
    // Regression: finally MUST clear the handler even on stream errors,
    // otherwise the next /skill dispatch inherits a stale closure that
    // flips an out-of-scope flag.
    const setSoftStopHandler = vi.fn();
    const session = fakeSession();
    session.sendMessageStream.mockImplementation(async function* () {
      throw new Error('boom');
    });
    const { ctx } = makeCtx(session);
    ctx.setSoftStopHandler = setSoftStopHandler;

    await expect(
      runSkillDispatchTurn(ctx, {
        skillName: 'mint',
        skillMeta: makeSkill('mint'),
        args: '',
      }),
    ).rejects.toThrow('boom');

    // Final call must clear to null even on the error path.
    const calls = setSoftStopHandler.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[calls.length - 1]?.[0]).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Turn accounting + transcript parity — the skill-dispatch path bypasses
// turn-handler.ts entirely, so it must do its own recordTurn / transcript /
// stage-rail bookkeeping. Regression suite for the "skill turns invisible in
// stats, status line, and transcript" bug (and the frozen loop-stage rail).
// ---------------------------------------------------------------------------

describe('runSkillDispatchTurn — completed-turn accounting', () => {
  it('folds the done metadata into ctx.stats via recordTurn', async () => {
    const session = fakeSession([
      fakeAssistantMessage('the answer'),
      fakeDone({
        totalCostUsd: 0.42,
        durationMs: 1000,
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    ]);
    const { ctx } = makeCtx(session);

    await runSkillDispatchTurn(ctx, {
      skillName: 'review',
      skillMeta: makeSkill('review'),
      args: '65',
    });

    expect(ctx.stats.totalTurns).toBe(1);
    expect(ctx.stats.totalCostUsd).toBeCloseTo(0.42);
    expect(ctx.stats.totalTokens).toBe(150);
    // TurnRecord lands in /history with the slash invocation as user input.
    expect(ctx.stats.turns[0]?.user).toBe('/review 65');
    expect(ctx.stats.turns[0]?.assistant).toBe('the answer');
  });

  it('records tool events from the orchestrator stream into the TurnRecord', async () => {
    const session = fakeSession([
      fakeToolUse('tu-1', 'bash'),
      fakeToolResult('tu-1'),
      fakeAssistantMessage('done'),
      fakeDone(),
    ]);
    const { ctx } = makeCtx(session);

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    const tools = ctx.stats.turns[0]?.toolEvents;
    expect(tools).toHaveLength(1);
    expect(tools?.[0]).toMatchObject({ toolName: 'bash', toolUseId: 'tu-1', result: 'ok' });
  });

  it('appends the completed exchange to ctx.transcript', async () => {
    const session = fakeSession([
      fakeAssistantMessage('review findings here'),
      fakeDone(),
    ]);
    const { ctx } = makeCtx(session);
    const appendTurn = vi.fn(async () => {});
    ctx.transcript = { appendTurn };

    await runSkillDispatchTurn(ctx, {
      skillName: 'review',
      skillMeta: makeSkill('review'),
      args: '65',
    });

    expect(appendTurn).toHaveBeenCalledTimes(1);
    expect(appendTurn).toHaveBeenCalledWith('/review 65', 'review findings here');
  });

  it('repaints the status line after recording the turn', async () => {
    const session = fakeSession([fakeAssistantMessage('hi'), fakeDone()]);
    const { ctx } = makeCtx(session);

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    expect(ctx.ui.repaintStatusLine).toHaveBeenCalled();
  });

  it('does NOT record stats or transcript when the stream never emits done', async () => {
    const session = fakeSession([fakeAssistantMessage('partial')]);
    const { ctx } = makeCtx(session);
    const appendTurn = vi.fn(async () => {});
    ctx.transcript = { appendTurn };

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    expect(ctx.stats.totalTurns).toBe(0);
    expect(appendTurn).not.toHaveBeenCalled();
  });

  it('swallows transcript append failures (best-effort contract)', async () => {
    const session = fakeSession([fakeAssistantMessage('text'), fakeDone()]);
    const { ctx } = makeCtx(session);
    ctx.transcript = { appendTurn: vi.fn(async () => { throw new Error('disk full'); }) };

    await expect(
      runSkillDispatchTurn(ctx, {
        skillName: 'mint',
        skillMeta: makeSkill('mint'),
        args: '',
      }),
    ).resolves.toBe('text');
  });
});

describe('runSkillDispatchTurn — loop-stage rail wiring', () => {
  it('fires throttled onContextProgress on tool_result events', async () => {
    const session = fakeSession([
      fakeToolUse('tu-1'),
      fakeToolResult('tu-1'),
      fakeDone(),
    ]);
    const { ctx } = makeCtx(session);
    const onContextProgress = vi.fn(async () => {});
    ctx.onContextProgress = onContextProgress;

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    // First tool_result fires immediately (lastContextProgressMs starts 0).
    expect(onContextProgress).toHaveBeenCalledTimes(1);
  });

  it('throttles back-to-back tool_result refreshes within the min interval', async () => {
    const session = fakeSession([
      fakeToolUse('tu-1'),
      fakeToolResult('tu-1'),
      fakeToolUse('tu-2'),
      fakeToolResult('tu-2'),
      fakeDone(),
    ]);
    const { ctx } = makeCtx(session);
    const onContextProgress = vi.fn(async () => {});
    ctx.onContextProgress = onContextProgress;

    await runSkillDispatchTurn(ctx, {
      skillName: 'mint',
      skillMeta: makeSkill('mint'),
      args: '',
    });

    // Both results land within ms of each other — only the first fires.
    expect(onContextProgress).toHaveBeenCalledTimes(1);
  });

  it('resets the stage rail to observing after dispose (even on stream error)', async () => {
    const session = fakeSession();
    session.sendMessageStream.mockImplementation(async function* () {
      throw new Error('boom');
    });
    const { ctx } = makeCtx(session);
    const onStageChange = vi.fn();
    ctx.onStageChange = onStageChange;

    await expect(
      runSkillDispatchTurn(ctx, {
        skillName: 'mint',
        skillMeta: makeSkill('mint'),
        args: '',
      }),
    ).rejects.toThrow('boom');

    expect(onStageChange).toHaveBeenLastCalledWith('observing');
  });
});


describe('dispatch identity preparation', () => {
  it('introduces resolved identity before a paused preflight without changing arguments', async () => {
    const session = fakeSession([fakeDone()]);
    const { ctx, lines } = makeCtx(session);
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const run = runSkillDispatchTurn(ctx, {
      skillName: 'mint', skillMeta: makeSkill(), args: 'the effective args',
      preflight: async () => { entered(); await gate; return undefined; },
    });
    await ready;
    expect(lines.join('\n')).toContain('/mint · mint skill');
    expect(lines.join('\n')).not.toContain('args:');
    expect(session.sendMessageStream).not.toHaveBeenCalled();
    release();
    await run;
    expect(lines.filter(line => line.includes('mint skill'))).toHaveLength(1);
    expect(JSON.stringify(session.sendMessageStream.mock.calls[0])).toContain('the effective args');
  });
});

describe('runSkillDispatchTurn — sidecar autosave', () => {
  it('saves the session sidecar after a completed skill turn, like a normal turn', async () => {
    vi.mocked(saveSession).mockClear();
    const session = fakeSession([fakeAssistantMessage('ok'), fakeDone({ sessionId: 'sess-1' })]);
    const { ctx } = makeCtx(session);

    await runSkillDispatchTurn(ctx, { skillName: 'god', skillMeta: makeSkill('god'), args: 'ship it' });

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(saveSession).toHaveBeenCalledWith(ctx.stats);
    // The auto-derived name is what /resume and the web list show.
    expect(ctx.stats.name).toBe('ship');
  });

  it('does not save an interrupted skill turn (no done event)', async () => {
    vi.mocked(saveSession).mockClear();
    const session = fakeSession([fakeAssistantMessage('partial')]);
    const { ctx } = makeCtx(session);
    ctx.stats.sessionId = 'sess-1';

    await runSkillDispatchTurn(ctx, { skillName: 'god', skillMeta: makeSkill('god'), args: '' });

    expect(saveSession).not.toHaveBeenCalled();
  });

  it('warns instead of throwing when the autosave fails', async () => {
    vi.mocked(saveSession).mockClear().mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const session = fakeSession([fakeAssistantMessage('ok'), fakeDone({ sessionId: 'sess-1' })]);
    const { ctx, lines } = makeCtx(session);

    await expect(
      runSkillDispatchTurn(ctx, { skillName: 'god', skillMeta: makeSkill('god'), args: '' }),
    ).resolves.toBe('ok');
    expect(lines.some((l) => l.startsWith('WARN:') && l.includes('disk full'))).toBe(true);
  });
});


describe('runSkillDispatchTurn — live narration lifecycle', () => {
  it('begins, feeds, and ends the narrator around the skill stream', async () => {
    const events = [fakeToolUse('t1'), fakeToolResult('t1'), fakeContent('ok\n'), fakeDone()];
    const session = fakeSession(events);
    const { ctx } = makeCtx(session);
    const calls: string[] = [];
    const seen: OutputEvent[] = [];
    ctx.narrator = {
      beginTurn: (text) => calls.push(`begin:${text}`),
      observe: (e) => { seen.push(e); },
      endTurn: () => calls.push('end'),
    };
    await runSkillDispatchTurn(ctx, { skillName: 'mint', skillMeta: makeSkill(), args: 'a feature' });
    expect(calls).toEqual(['begin:/mint a feature', 'end']);
    expect(seen).toEqual(events);
  });

  it('ends the narrator even when the stream throws', async () => {
    const session = fakeSession();
    session.sendMessageStream.mockImplementation(() => { throw new Error('boom'); });
    const { ctx } = makeCtx(session);
    const calls: string[] = [];
    ctx.narrator = { beginTurn: () => calls.push('begin'), observe: () => {}, endTurn: () => calls.push('end') };
    await expect(runSkillDispatchTurn(ctx, { skillName: 'mint', skillMeta: makeSkill(), args: '' })).rejects.toThrow('boom');
    expect(calls).toEqual(['begin', 'end']);
  });
});


it.each(['complete', 'interrupt', 'throw'] as const)('publishes skill presence through %s', async (exit) => {
  const sessionId = `presence-skill-${exit}`;
  await writePresenceFile({
    sessionId, surface: 'cli', cwd: process.cwd(), startedAt: new Date().toISOString(),
    model: { provider: 'test', name: 'test' }, pid: process.pid,
    workspace: { branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null },
  });
  const session = fakeSession();
  const { ctx } = makeCtx(session);
  let interrupt: (() => void) | null = null;
  ctx.setSoftStopHandler = (handler) => { interrupt = handler; };
  ctx.startPresenceTurn = (input) => startPresenceTurn({
    sessionId, waitForInitialization: async () => ({ sessionId }),
  }, input, ctx.stats);
  const read = async () => (await readPresenceFiles()).find((rec) => rec.sessionId === sessionId);
  session.sendMessageStream.mockImplementation(async function* () {
    await waitFor(async () => expect(await read()).toMatchObject({
      turnState: 'busy', activity: { promptHead: '/alias typed flags' },
    }), { timeout: 2000 });
    if (exit === 'throw') throw new Error('stream failed');
    if (exit === 'interrupt') interrupt?.();
    yield fakeDone();
  });
  const turn = runSkillDispatchTurn(ctx, {
    skillName: 'mint', skillMeta: makeSkill(), args: 'effective args', rawInput: '/alias   typed flags',
  });
  if (exit === 'throw') await expect(turn).rejects.toThrow('stream failed');
  else await turn;
  await waitFor(async () => expect(await read()).toMatchObject({
    turnState: 'idle', activity: { promptHead: '/alias typed flags', turns: exit === 'complete' ? 1 : 0 },
  }));
});
