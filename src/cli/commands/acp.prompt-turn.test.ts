import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { OutputEvent } from '../../agent/types/session-types.js';
import type { SessionUpdate, TranslatorState } from './acp.wire.js';

vi.mock('./acp.translate.js', () => ({
  createTranslatorState: vi.fn(),
  translateOutputEvent: vi.fn(),
  finishTurn: vi.fn(),
  clearTurnTitle: vi.fn(),
}));

import * as translate from './acp.translate.js';
import {
  AcpTurnFailed, cancelTurn, makeEmitToolCall, runPromptTurn, type LiveSession,
} from './acp.prompt-turn.js';
import type { AcpSessionHandle } from './acp.session.js';
import { waitFor } from '../../__test-utils__/wait-for.js';

const mTranslate = vi.mocked(translate.translateOutputEvent);
const mFinish = vi.mocked(translate.finishTurn);

function chunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
}

function makeLive(stream: () => AsyncIterable<OutputEvent>): { live: LiveSession; interrupt: ReturnType<typeof vi.fn> } {
  const interrupt = vi.fn().mockResolvedValue(undefined);
  const handle = { session: { sendMessageStream: vi.fn(stream), interrupt } } as unknown as AcpSessionHandle;
  const translator: TranslatorState = { tools: new Map(), cancelled: true };
  return { live: { id: 's1', cwd: '/w', handle, translator, closing: false }, interrupt };
}

function makePeer() {
  const sent: unknown[] = [];
  return { sent, peer: { request: vi.fn(), notify: vi.fn(async (_m: string, p: unknown) => { sent.push(p); }) } };
}

beforeEach(() => {
  vi.clearAllMocks();
  mTranslate.mockImplementation((ev) =>
    ev.type === 'chunk' && ev.chunk.type === 'content' ? [chunk(ev.chunk.content)] : []);
  mFinish.mockImplementation(() => ({ updates: [{ sessionUpdate: 'usage_update', used: 1, size: 2 }], stopReason: 'end_turn' }));
});

describe('runPromptTurn', () => {
  it('translates events in order, flushes finishTurn once, returns its stop reason', async () => {
    const meta = { totalCostUsd: 0.01 };
    const { live } = makeLive(async function* () {
      yield { type: 'chunk', chunk: { type: 'content', content: 'a' } } as OutputEvent;
      yield { type: 'chunk', chunk: { type: 'content', content: 'b' } } as OutputEvent;
      yield { type: 'done', metadata: meta } as OutputEvent;
    });
    const { peer, sent } = makePeer();
    const reason = await runPromptTurn(live, 'hi', { peer, log: () => {} });
    expect(reason).toBe('end_turn');
    expect(live.translator.cancelled).toBe(false);
    expect(mFinish).toHaveBeenCalledTimes(1);
    expect(mFinish).toHaveBeenCalledWith(live.translator, meta);
    expect(sent).toEqual([
      { sessionId: 's1', update: chunk('a') },
      { sessionId: 's1', update: chunk('b') },
      { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 1, size: 2 } },
    ]);
    expect(live.active).toBeUndefined();
  });

  it('throws AcpTurnFailed on a stream error and logs only to the logger', async () => {
    const log = vi.fn();
    const { live } = makeLive(async function* () {
      yield { type: 'error', error: new Error('provider secret sk-123') } as OutputEvent;
    });
    const { peer } = makePeer();
    await expect(runPromptTurn(live, 'x', { peer, log })).rejects.toBeInstanceOf(AcpTurnFailed);
    expect(log).toHaveBeenCalled();
  });

  it('cancellation returns cancelled, interrupts, drains queued updates', async () => {
    let release!: () => void;
    const { live, interrupt } = makeLive(async function* () {
      yield { type: 'chunk', chunk: { type: 'content', content: 'a' } } as OutputEvent;
      await new Promise<void>((r) => { release = r; });
      yield { type: 'chunk', chunk: { type: 'content', content: 'late' } } as OutputEvent;
      throw new Error('interrupted');
    });
    const { peer, sent } = makePeer();
    const p = runPromptTurn(live, 'x', { peer, log: () => {} });
    await waitFor(() => expect(sent).toHaveLength(1));
    cancelTurn(live, () => {});
    expect(live.translator.cancelled).toBe(true);
    expect(interrupt).toHaveBeenCalledTimes(1);
    release();
    await expect(p).resolves.toBe('cancelled');
    expect(sent).toContainEqual({ sessionId: 's1', update: chunk('late') });
  });

  it('cancellation of a stream that never ends resolves after the grace period', async () => {
    const { live } = makeLive(async function* () {
      await new Promise<void>(() => {});
      yield { type: 'done' } as OutputEvent;
    });
    const { peer } = makePeer();
    const p = runPromptTurn(live, 'x', { peer, log: () => {}, cancelGraceMs: 10 });
    await new Promise((r) => setImmediate(r));
    cancelTurn(live, () => {});
    await expect(p).resolves.toBe('cancelled');
  });

  it('cancel on an idle session is a no-op', () => {
    const { live, interrupt } = makeLive(async function* () { /* empty */ });
    cancelTurn(live, () => {});
    expect(interrupt).not.toHaveBeenCalled();
  });
});

describe('makeEmitToolCall', () => {
  it('sends a pending start once, then converts an in_progress repeat into an update', async () => {
    const { live } = makeLive(async function* () { /* empty */ });
    const { peer, sent } = makePeer();
    const emit = makeEmitToolCall(live, peer);
    const start = { sessionUpdate: 'tool_call' as const, toolCallId: 't1', title: 'bash', name: 'bash', status: 'pending' as const };
    await emit(start);
    await emit(start);
    await emit({ ...start, status: 'in_progress' });
    await emit({ ...start, status: 'in_progress' });
    expect(sent).toEqual([
      { sessionId: 's1', update: start },
      { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' } },
    ]);
    expect(live.translator.tools.get('t1')?.announced).toBe(true);
  });

  it('closes a gate-owned card once with its content and never regresses a terminal card (D9)', async () => {
    const { live } = makeLive(async function* () { /* empty */ });
    const { peer, sent } = makePeer();
    const emit = makeEmitToolCall(live, peer);
    const start = { sessionUpdate: 'tool_call' as const, toolCallId: 'child-1-x', title: '[subagent] bash', name: 'bash', status: 'pending' as const };
    const content = [{ type: 'content' as const, content: { type: 'text' as const, text: 'Permission denied: rejected' } }];
    await emit(start);
    await emit({ ...start, status: 'failed', content });
    await emit({ ...start, status: 'in_progress' });
    await emit({ ...start, status: 'completed', content });
    expect(sent).toEqual([
      { sessionId: 's1', update: start },
      { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'child-1-x', status: 'failed', content } },
    ]);
  });
});



describe('runPromptTurn closes announced tool calls on every exit path', () => {
  const announce = (live: LiveSession, id: string, status: 'pending' | 'in_progress' | 'completed' | 'failed'): void => {
    live.translator.tools.set(id, { name: 'bash', announced: true, content: [], status });
  };
  const failedFor = (sent: unknown[], id: string) => sent.filter((p) => {
    const u = (p as { update: SessionUpdate }).update;
    return u.sessionUpdate === 'tool_call_update' && u.toolCallId === id && u.status === 'failed';
  });

  it('cancel that outlasts the grace window fails the in-flight call before resolving', async () => {
    const { live } = makeLive(async function* () {
      announce(live, 't1', 'in_progress');
      yield { type: 'chunk', chunk: { type: 'content', content: 'a' } } as OutputEvent;
      await new Promise<void>(() => {});
    });
    const { peer, sent } = makePeer();
    const p = runPromptTurn(live, 'x', { peer, log: () => {}, cancelGraceMs: 10 });
    await waitFor(() => expect(sent).toHaveLength(1));
    cancelTurn(live, () => {});
    await expect(p).resolves.toBe('cancelled');
    expect(failedFor(sent, 't1')).toHaveLength(1);
    expect(live.translator.tools.get('t1')?.status).toBe('failed');
  });

  it('a stream error mid-turn fails the in-flight call, then throws', async () => {
    const { live } = makeLive(async function* () {
      announce(live, 't2', 'pending');
      yield { type: 'error', error: new Error('boom') } as OutputEvent;
    });
    const { peer, sent } = makePeer();
    await expect(runPromptTurn(live, 'x', { peer, log: () => {} })).rejects.toBeInstanceOf(AcpTurnFailed);
    expect(failedFor(sent, 't2')).toHaveLength(1);
  });

  it('a stream error fails open cards before throwing', async () => {
    const { live } = makeLive(async function* () {
      announce(live, 'child-1-t5', 'pending');
      yield { type: 'error', error: new Error('boom') } as OutputEvent;
    });
    const { peer, sent } = makePeer();
    await expect(runPromptTurn(live, 'x', { peer, log: () => {} })).rejects.toBeInstanceOf(AcpTurnFailed);
    expect(failedFor(sent, 'child-1-t5')).toHaveLength(1);
  });

  it('normal completion with only terminal calls emits nothing extra', async () => {
    const { live } = makeLive(async function* () {
      announce(live, 't3', 'completed');
      announce(live, 't4', 'failed');
      yield { type: 'done', metadata: {} } as OutputEvent;
    });
    const { peer, sent } = makePeer();
    expect(await runPromptTurn(live, 'x', { peer, log: () => {} })).toBe('end_turn');
    expect(sent).toEqual([{ sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 1, size: 2 } }]);
  });
});

describe('runPromptTurn session title', () => {
  it('text from a failed turn does not leak into the title of the next one', async () => {
    const real = await vi.importActual<typeof translate>('./acp.translate.js');
    mTranslate.mockImplementation(real.translateOutputEvent);
    mFinish.mockImplementation(real.finishTurn);
    vi.mocked(translate.clearTurnTitle).mockImplementation(real.clearTurnTitle);
    const content = (text: string) => ({ type: 'chunk', chunk: { type: 'content', content: text } }) as OutputEvent;
    let calls = 0;
    const { live } = makeLive(async function* () {
      if (++calls === 1) {
        yield content('Hello');
        yield { type: 'error', error: new Error('boom') } as OutputEvent;
        return;
      }
      yield content('The bug is fixed. Bye.');
      yield { type: 'done', metadata: {} } as OutputEvent;
    });
    const { peer, sent } = makePeer();
    await expect(runPromptTurn(live, 'x', { peer, log: () => {} })).rejects.toBeInstanceOf(AcpTurnFailed);
    expect(await runPromptTurn(live, 'x', { peer, log: () => {} })).toBe('end_turn');
    expect(JSON.stringify(sent)).toContain('"title":"The bug is fixed."');
  });
});

describe('runPromptTurn turn cap', () => {
  it('answers max_turn_requests without starting a stream once the cap is reached', async () => {
    const { live } = makeLive(async function* () { yield { type: 'done' } as OutputEvent; });
    const session = live.handle!.session as unknown as { getTurnCount: () => number; sendMessageStream: ReturnType<typeof vi.fn> };
    session.getTurnCount = () => 1;
    const { peer, sent } = makePeer();
    expect(await runPromptTurn(live, 'x', { peer, log: () => {}, maxTurns: 1 })).toBe('max_turn_requests');
    expect(session.sendMessageStream).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(live.active).toBeUndefined();
    session.getTurnCount = () => 0;
    expect(await runPromptTurn(live, 'x', { peer, log: () => {}, maxTurns: 0 })).toBe('end_turn');
  });
});
