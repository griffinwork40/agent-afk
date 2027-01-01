/**
 * The request the summarizer sends. A subscription login without the system
 * prefix gets a 429 for every summary, which looks like a rate limit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageParam } from '@anthropic-ai/sdk/resources';
import { AbortCoordinator } from '../../shared/abort-coordinator.js';
import { buildSystemPrefix } from '../auth.js';
import { COMPACT_SYSTEM_PROMPT } from '../compact.js';
import type { ToolDispatcher } from '../tool-dispatcher.js';
import { compactHistory } from './compact-handler.js';
import type { RetryLayer } from './retry-layer.js';
import { createSessionState } from './session-state.js';

async function summaryRequest(authMode: RetryLayer['authMode']): Promise<Record<string, unknown>> {
  const create = vi.fn(async (_body: Record<string, unknown>) => (async function* () {
    yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'SUMMARY' } };
  })());
  const initialMessages: MessageParam[] = [1, 2, 3].flatMap((i): MessageParam[] => [
    { role: 'user', content: `question ${i}` }, { role: 'assistant', content: `answer ${i}` },
  ]);
  const result = await compactHistory({
    state: createSessionState({
      model: 'claude-sonnet-4-5', permissionMode: 'default', userSystem: null,
      toolDispatcher: {} as unknown as ToolDispatcher, initialMessages,
    }),
    abort: new AbortCoordinator(),
    retry: { authMode, client: { messages: { create } }, syncClientWithStore: async () => null } as unknown as RetryLayer,
    initSessionId: 's',
  });
  expect(result.compacted).toBe(true);
  return create.mock.calls[0]![0];
}

describe('summarizer request', () => {
  beforeEach(() => {
    vi.stubEnv('AFK_COMPACT_MODEL', undefined);
    vi.stubEnv('AFK_COMPACT_KEEP_LAST_TURNS', undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('sends the subscription prefix before the prompt on an OAuth login', async () => {
    const { system } = await summaryRequest('oauth');
    expect(system).toEqual([...buildSystemPrefix('oauth')!, { type: 'text', text: COMPACT_SYSTEM_PROMPT }]);
  });

  it('sends the plain prompt with an API key', async () => {
    expect((await summaryRequest('api-key'))['system']).toBe(COMPACT_SYSTEM_PROMPT);
  });

  it('turns thinking off only on Haiku 5.5, where it is on by default', async () => {
    expect(await summaryRequest('oauth')).not.toHaveProperty('thinking');
    vi.stubEnv('AFK_COMPACT_MODEL', 'claude-haiku-5-5');
    expect(await summaryRequest('oauth')).toMatchObject({ thinking: { type: 'disabled' } });
  });
});
