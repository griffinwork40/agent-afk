/**
 * Tests for the library-facing one-shot entry points (`query` / `queryText`).
 *
 * Uses the shared mock ModelProvider (injected via `provider`) so no real SDK is
 * touched. The key contract under test: the wrappers own the session lifecycle —
 * they must construct a session, stream/return its result, and ALWAYS close the
 * underlying provider query (normal completion, early break, and the
 * non-streaming path).
 */

import { describe, it, expect, vi } from 'vitest';
import { createMockProvider } from './__fixtures__/mock-provider.js';
import { query, queryText, run } from './query.js';
import type { OutputEvent } from './types.js';
import { createWiredExecutors } from './session/create-wired-executors.js';

vi.mock('./session/create-wired-executors.js', () => ({
  createWiredExecutors: vi.fn(() => ({
    executors: {
      bind: vi.fn(),
      drain: vi.fn().mockResolvedValue({ drained: 0, timedOut: false }),
    },
    dispose: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../utils/debug.js', () => ({ debugLog: vi.fn() }));

describe('query()', () => {
  it('streams output events and closes the session on completion', async () => {
    const provider = createMockProvider();
    const events: OutputEvent[] = [];
    for await (const event of query('hello', { provider, apiKey: 'test-key' })) {
      events.push(event);
    }
    expect(events.length).toBeGreaterThan(0);
    expect(provider.queries).toHaveLength(1);
    expect(provider.queries[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  });

  it('defaults the model when none is supplied (no throw on construction)', async () => {
    const provider = createMockProvider();
    const events: OutputEvent[] = [];
    for await (const event of query('hi', { provider, apiKey: 'test-key' })) {
      events.push(event);
    }
    expect(events.length).toBeGreaterThan(0);
    expect(provider.queries[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  });

  it('closes the session even when the caller breaks early', async () => {
    const provider = createMockProvider();
    const seen: OutputEvent[] = [];
    for await (const event of query('hello', { provider, apiKey: 'test-key' })) {
      seen.push(event);
      break; // generator return → finally → close()
    }
    expect(seen.length).toBe(1);
    expect(provider.queries[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  });
});

describe('queryText()', () => {
  it('resolves to the final assistant text and closes the session', async () => {
    const provider = createMockProvider();
    const text = await queryText('world', { provider, apiKey: 'test-key' });
    // The mock provider echoes the prompt back as the assistant message.
    expect(text).toContain('world');
    expect(provider.queries[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  });
});

describe('run()', () => {
  it('resolves to the final assistant text (same contract as queryText)', async () => {
    const provider = createMockProvider();
    const text = await run('world', { provider, apiKey: 'test-key' });
    expect(text).toContain('world');
    expect(provider.queries[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  });
});

describe('auto-wiring', () => {
  it('skips auto-wiring when a provider is injected', async () => {
    // Existing tests already prove this — AgentSession throws when both
    // `executors` and `provider` are set, so if auto-wiring happened with a
    // provider the tests above would fail. This test makes the invariant explicit.
    const provider = createMockProvider();
    vi.mocked(createWiredExecutors).mockClear();
    await queryText('hello', { provider, apiKey: 'test-key' });
    expect(createWiredExecutors).not.toHaveBeenCalled();
  });

  it('skips auto-wiring when autoWireExecutors is false', async () => {
    const provider = createMockProvider();
    vi.mocked(createWiredExecutors).mockClear();
    await queryText('hello', { provider, apiKey: 'test-key', autoWireExecutors: false });
    expect(createWiredExecutors).not.toHaveBeenCalled();
  });

  it('calls createWiredExecutors with unattended when no provider or executors', async () => {
    vi.mocked(createWiredExecutors).mockClear();
    // Without a provider the session cannot actually send, so we just verify
    // the auto-wiring call happens and catch the downstream error.
    try {
      await queryText('hello', { apiKey: 'test-key' });
    } catch {
      // Expected — no real provider to handle the query.
    }
    expect(createWiredExecutors).toHaveBeenCalledOnce();
    const callArgs = vi.mocked(createWiredExecutors).mock.calls[0]!;
    expect(callArgs[1]).toEqual({ unattended: true, agent: true, skill: true, compose: true });
  });
});
