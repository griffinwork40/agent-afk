/**
 * Integration test for the auto-wire chain behind `run` / `query` / `queryText`.
 *
 * Unlike query.test.ts, this does NOT mock `createWiredExecutors`. It exercises
 * the real factory and checks that the bundle it returns is usable: all three
 * executors are present, `bind()` attaches it to a session without throwing,
 * and `dispose()` drains and is idempotent. Only the debug logger is mocked;
 * `apiKey` is passed explicitly so credential resolution is never reached.
 */

import { describe, it, expect, vi } from 'vitest';
import { createWiredExecutors } from './session/create-wired-executors.js';

vi.mock('../utils/debug.js', () => ({ debugLog: vi.fn() }));

const config = { model: 'sonnet', apiKey: 'test' } as const;

describe('createWiredExecutors (auto-wire chain)', () => {
  it('returns a bundle with subagent, skill, and compose executors', async () => {
    // Passing opts makes omitted toggles OFF, so enable all three explicitly.
    const { executors, dispose } = createWiredExecutors(config, {
      unattended: true, agent: true, skill: true, compose: true,
    });
    expect(executors.subagentExecutor).toBeDefined();
    expect(executors.skillExecutor).toBeDefined();
    expect(executors.composeExecutor).toBeDefined();
    expect(typeof executors.bind).toBe('function');
    expect(typeof executors.drain).toBe('function');
    await dispose();
  });

  it('omits the executors that opts toggle off', () => {
    const { executors, dispose } = createWiredExecutors(config, { unattended: true, agent: true });
    expect(executors.subagentExecutor).toBeDefined();
    expect(executors.skillExecutor).toBeUndefined();
    expect(executors.composeExecutor).toBeUndefined();
    void dispose();
  });

  it('bind() attaches to one session and rejects a second bind', () => {
    const { executors, dispose } = createWiredExecutors(config, { unattended: true });
    const session = {
      recordSubagentCompletion: vi.fn(),
    } as unknown as Parameters<typeof executors.bind>[0];
    expect(() => executors.bind(session)).not.toThrow();
    expect(() => executors.bind(session)).toThrow();
    void dispose();
  });

  it('dispose() resolves and is idempotent', async () => {
    const { dispose } = createWiredExecutors(config, { unattended: true });
    const first = dispose();
    const second = dispose();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(second).toBe(first);
  });

  it('fails closed without a hook registry unless unattended is set', () => {
    expect(() => createWiredExecutors(config)).toThrow(/no hook registry/);
  });
});
