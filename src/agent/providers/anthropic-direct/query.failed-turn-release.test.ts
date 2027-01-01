/**
 * A failed turn must release everything that marks it in flight BEFORE its
 * terminal `error` is published. The session consumer stops pulling at that
 * event, so a release left to the turn's `finally` would not run until the
 * next turn. This mirrors the OpenAI-compatible sibling test; the fix lives
 * in `releaseTurn()` / `endTurnCheckpoint()` in query-turn-driver.ts.
 */
import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { ProviderEvent } from '../../provider.js';
import { AnthropicDirectQuery } from './index.js';

function modelNotFound(): Error {
  // Mimics an Anthropic 404 "model not found" response body enough for the
  // retry layer to surface it as a plain error event.
  return Object.assign(new Error('model: claude-nope does not exist'), {
    status: 404,
    error: { type: 'error', error: { type: 'not_found_error', message: 'model does not exist' } },
  });
}

class MockAnthropic {
  messages = { create: async (): Promise<never> => { throw modelNotFound(); } };
}

async function* singleInput(content: string): AsyncIterable<{ content: string }> {
  yield { content };
}

describe('AnthropicDirectQuery — a failed turn releases its in-flight state', () => {
  it('rewindFiles, rewindConversation and compact are not refused as in flight after a provider 404', async () => {
    const q = new AnthropicDirectQuery({
      client: new MockAnthropic() as unknown as Anthropic,
      authMode: 'api-key',
      model: 'claude-nope',
      maxTokens: 1024,
      tools: null,
      userSystem: null,
      systemPrefix: null,
      promptStream: singleInput('Say hi'),
      toolDispatcher: { async execute() { return { content: 'ok' }; } },
      enableFileCheckpointing: true,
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
    // already enqueued in messages, so rewindConversation(0) succeeds.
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
