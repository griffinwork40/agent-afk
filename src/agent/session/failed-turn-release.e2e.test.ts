/**
 * A turn that fails with a provider error must leave the session idle.
 *
 * The consumer (`TurnStreamRunner.runStream`) stops pulling the provider
 * iterator at the turn's terminal event, so the provider generator stays
 * suspended at that yield and its per-turn `finally` does not run until the
 * NEXT turn resumes it. Anything the provider releases only in that `finally`
 * stays held: before the fix a failed turn left the abort slot set, so
 * `/rewind` and `/compact` answered `turn-in-flight` until a later turn
 * succeeded. Drives a real AgentSession through the ProviderRouter with a
 * mocked SDK client that rejects the request the way a provider 404 does.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { AgentSession } from './agent-session.js';
import { __setAnthropicClientFactory } from '../providers/anthropic-direct/index.js';
import { resetSlotBindings } from './model-slots.js';

vi.mock('../../utils/debug.js', () => ({ debugLog: vi.fn() }));

const createMock = vi.fn();
class MockAnthropic {
  public messages = { create: createMock };
}

/** Shape of the SDK's NotFoundError for an unknown model. */
function modelNotFound(): Error {
  return Object.assign(new Error('404 {"type":"error","error":{"type":"not_found_error","message":"model: grok-4.5"}}'), {
    status: 404,
    error: { type: 'error', error: { type: 'not_found_error', message: 'model: grok-4.5' } },
  });
}

async function drain(session: AgentSession, text: string): Promise<string[]> {
  const types: string[] = [];
  for await (const event of session.sendMessageStream(text)) types.push(event.type);
  return types;
}

describe('AgentSession — a failed turn releases the busy state (anthropic-direct)', () => {
  beforeEach(() => {
    resetSlotBindings();
    createMock.mockReset();
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });

  afterEach(() => {
    __setAnthropicClientFactory(null);
    resetSlotBindings();
  });

  it('rewind is not refused as in-flight after a provider 404', async () => {
    createMock.mockImplementation(() => { throw modelNotFound(); });
    const session = new AgentSession({ model: 'claude-haiku-4-5', apiKey: 'sk-ant-api03-test' });
    try {
      const types = await drain(session, 'Say hi');
      expect(types).toContain('error');
      expect(session.state).toBe('idle');
      expect(session.listRewindTargets()).toHaveLength(1);
      const result = await session.rewindConversation(0);
      expect(result.reason).toBeUndefined();
      expect(result.rewound).toBe(true);
      expect(result.reloadText).toBe('Say hi');
    } finally {
      await session.close();
    }
  });

  it('compact is not refused as in-flight after a provider 404', async () => {
    createMock.mockImplementation(() => { throw modelNotFound(); });
    const session = new AgentSession({ model: 'claude-haiku-4-5', apiKey: 'sk-ant-api03-test' });
    try {
      await drain(session, 'Say hi');
      const result = await session.compact();
      expect(result.reason).not.toBe('turn-in-flight');
      expect(result.reason).not.toBe('session-busy');
    } finally {
      await session.close();
    }
  });
});

describe('AgentSession — a failed turn releases file-checkpoint wiring (anthropic-direct)', () => {
  beforeEach(() => {
    resetSlotBindings();
    createMock.mockReset();
    __setAnthropicClientFactory(() => new MockAnthropic() as unknown as Anthropic);
  });

  afterEach(() => {
    __setAnthropicClientFactory(null);
    resetSlotBindings();
  });

  it('rewindFiles is not refused as in flight after a provider 404', async () => {
    createMock.mockImplementation(() => { throw modelNotFound(); });
    const session = new AgentSession({ model: 'claude-haiku-4-5', apiKey: 'sk-ant-api03-test', enableFileCheckpointing: true });
    try {
      await drain(session, 'Say hi');
      const target = session.listRewindTargets()[0];
      expect(target?.checkpointTurnId).toBeDefined();
      const result = await session.rewindFiles(target!.checkpointTurnId!, { dryRun: true });
      expect(result.error).not.toBe('Cannot rewind files while a turn is in flight.');
      expect(result.canRewind).toBe(true);
    } finally {
      await session.close();
    }
  });
});
