/**
 * A failed turn must release everything that marks it in flight BEFORE its
 * terminal `error` is published. The session consumer stops pulling at that
 * event, so a release left to the turn's `finally` would not run until the
 * next turn. The abort slot was already released here; the file-checkpoint
 * turn id was not, so `rewindFiles` answered "turn is in flight" after every
 * failed turn until a later turn succeeded.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type OpenAI from 'openai';
import type { ProviderEvent, ProviderUserTurn } from '../../provider.js';
import type { AgentConfig } from '../../types/config-types.js';
import { __setOpenAIClientFactory, OpenAICompatibleQuery } from './query.js';
import { SessionToolDispatcher } from '../../tools/dispatcher.js';
import { createHookRegistry } from '../../hooks.js';

afterEach(() => __setOpenAIClientFactory(null));

function modelNotFound(): Error {
  const body = { code: 'model_not_found', message: 'The model `gpt-5.5` does not exist' };
  return Object.assign(new Error(body.message), { status: 404, code: body.code, error: body });
}

async function* turns(...contents: string[]): AsyncIterable<ProviderUserTurn> {
  for (const content of contents) yield { content };
}

describe('OpenAICompatibleQuery — a failed turn releases its in-flight state', () => {
  it('rewindFiles, rewindConversation and compact are not refused as in flight after a provider 404', async () => {
    const create = async (): Promise<never> => { throw modelNotFound(); };
    __setOpenAIClientFactory(() => ({ responses: { create }, chat: { completions: { create } } }) as unknown as OpenAI);
    const q = new OpenAICompatibleQuery({
      auth: { apiKey: 'sk-x', source: 'env' },
      model: 'gpt-5.5',
      synthesizedSessionId: 'sess-failed-turn',
      promptStream: turns('Say hi'),
      toolDispatcher: new SessionToolDispatcher({ handlers: new Map(), schemas: [], hookRegistry: createHookRegistry() }),
      config: { model: 'gpt-5.5', systemPrompt: 'sys', enableFileCheckpointing: true } as unknown as AgentConfig,
    });
    const iter = q[Symbol.asyncIterator]();
    // Pull exactly like the session consumer: stop at the turn's terminal.
    let terminal: ProviderEvent | undefined;
    while (terminal === undefined) {
      const r = await iter.next();
      if (r.done) throw new Error('provider stream ended before the turn terminal');
      if (r.value.type === 'error' || r.value.type === 'turn.completed') terminal = r.value;
    }
    expect(terminal.type).toBe('error');

    const files = await q.rewindFiles('no-such-turn', { dryRun: true });
    expect(files.error).not.toBe('Cannot rewind files while a turn is in flight.');
    // Positive: the in-flight guard was cleared, so rewindFiles reached the
    // checkpoint lookup stage — the error is now a data-layer "not found"
    // rather than the in-flight guard message.
    expect(files.error).toMatch(/No file checkpoint found/);
    const conversation = await q.rewindConversation(0);
    expect(conversation.reason).not.toBe('turn-in-flight');
    // Positive: the in-flight guard was cleared and the user prompt was
    // already enqueued in priorTurns, so rewindConversation(0) succeeds.
    expect(conversation.rewound).toBe(true);
    const compacted = await q.compact();
    expect(compacted.reason).not.toBe('turn-in-flight');
    // Positive: the in-flight guard was cleared and history has only one user
    // turn, so compact() reaches runCompactionCore which returns history-too-short
    // (fewer than keepLastN=2 fresh user turns to establish a boundary).
    expect(compacted.reason).toBe('history-too-short');

    q.close();
    await iter.return?.(undefined);
  });
});
