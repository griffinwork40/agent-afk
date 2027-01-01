import { afterEach, describe, it, expect, vi } from 'vitest';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import { drainAndPersistTurn, webTurnLabel } from './session-owner.autosave.js';
import type { AgentSession } from '../agent/session/agent-session.js';
import type { SessionAutosaver } from '../cli/session-autosave.js';

function fakeSession(events: unknown[], throwAfter = false): AgentSession {
  return {
    async *sendMessageStream() {
      for (const e of events) yield e;
      if (throwAfter) throw new Error('stream failed');
    },
  } as unknown as AgentSession;
}

function fakeSaver(): SessionAutosaver & { saveTurn: ReturnType<typeof vi.fn<SessionAutosaver['saveTurn']>> } {
  return { stats: {} as SessionAutosaver['stats'], saveTurn: vi.fn<SessionAutosaver['saveTurn']>(), close: vi.fn() };
}

describe('webTurnLabel', () => {
  it('uses a plain prompt as-is', () => {
    expect(webTurnLabel('hello')).toBe('hello');
  });

  it('labels typed text that opens with the envelope tag verbatim (pre-drain)', () => {
    expect(webTurnLabel('<framework-context>example</framework-context> actual request')).toBe('<framework-context>example</framework-context> actual request');
    expect(webTurnLabel([{ type: 'text', text: '<framework-context>example</framework-context> actual request' }])).toBe('<framework-context>example</framework-context> actual request');
  });

  it('renders a skill invocation payload as /<skill> <args>', () => {
    const blocks: ContentBlockParam[] = [
      { type: 'text', text: '<command-name>/review</command-name>\n<command-args>32</command-args>\nRun the skill.' },
    ];
    expect(webTurnLabel(blocks)).toBe('/review 32');
  });
});

describe('drainAndPersistTurn', () => {
  it('saves a completed turn with its label, text, and metadata', async () => {
    const saver = fakeSaver();
    await drainAndPersistTurn(
      fakeSession([
        { type: 'message', message: { role: 'assistant', content: 'answer' } },
        { type: 'done', metadata: { totalCostUsd: 0.3 } },
      ]),
      'question',
      saver,
    );
    expect(saver.saveTurn).toHaveBeenCalledWith('question', 'answer', { totalCostUsd: 0.3 }, []);
  });

  it('does not save a turn that never reached done', async () => {
    const saver = fakeSaver();
    await drainAndPersistTurn(fakeSession([{ type: 'message', message: { role: 'assistant', content: 'x' } }]), 'q', saver);
    expect(saver.saveTurn).not.toHaveBeenCalled();
  });

  it('propagates a stream failure without saving', async () => {
    const saver = fakeSaver();
    await expect(drainAndPersistTurn(fakeSession([], true), 'q', saver)).rejects.toThrow('stream failed');
    expect(saver.saveTurn).not.toHaveBeenCalled();
  });
});

describe('sandbox warning when the session ledger is disabled', () => {
  const notice = { type: 'notice', kind: 'sandbox-unavailable', text: 'W' };
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it.each([
    ['1', [['⚠ W']]],
    [undefined, []],
  ])('AFK_SESSION_LEDGER_DISABLED=%s', async (value, expected) => {
    vi.stubEnv('AFK_SESSION_LEDGER_DISABLED', value);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await drainAndPersistTurn(fakeSession([notice, { type: 'done' }]), 'q', undefined);
    expect(warn.mock.calls).toEqual(expected);
  });
});
