/**
 * Unit tests for sendMessageToAgent — the model-side steering dispatcher.
 *
 * Key behaviors under test:
 *   - Input validation (missing jobId / message)
 *   - Missing registry
 *   - Unknown / cross-session / non-running job guards
 *   - User-backgrounded (Ctrl+B) jobs are steerable (not refused)
 *   - Truly user-initiated jobs are refused
 *   - Missing handle guard
 *   - Provider-capability check: returns isError when setBeforeNextRound is absent
 *   - Happy path: queues message and returns success when provider supports steering
 */

import { describe, it, expect, vi } from 'vitest';
import { sendMessageToAgent } from './send-message.js';
import type { BackgroundAgentRegistry, BackgroundJob } from '../../background-registry.js';
import type { SubagentHandle } from '../../subagent/handle.js';
import type { IAgentSession } from '../../types.js';
import type { ToolCall } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCall(jobId: unknown, message: unknown): ToolCall {
  return {
    id: 'call-1',
    name: 'send_message_to_agent',
    input: { jobId, message },
  } as unknown as ToolCall;
}

/** Build a minimal BackgroundJob stub. */
function makeJob(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    jobId: 'job-abc',
    parentSessionId: 'session-parent',
    provenance: 'model',
    status: 'running',
    startedAt: new Date(),
    ...overrides,
  } as BackgroundJob;
}

/** Build a session double with or without setBeforeNextRound support. */
function makeSession(supportsSteer: boolean): IAgentSession {
  const base = {
    interrupt: vi.fn(),
    close: vi.fn(),
    reset: vi.fn(),
    getInputStreamRef: vi.fn(),
    pushUserMessage: vi.fn(),
    supportedCommands: vi.fn().mockReturnValue([]),
  } as unknown as IAgentSession;
  if (supportsSteer) {
    (base as Record<string, unknown>)['setBeforeNextRound'] = vi.fn();
  }
  return base;
}

/** Build a minimal SubagentHandle stub. */
function makeHandle(session: IAgentSession): SubagentHandle {
  return {
    id: 'handle-1',
    status: 'running',
    session,
    run: vi.fn(),
    runToResult: vi.fn(),
    runInBackground: vi.fn(),
    cancel: vi.fn(),
    teardown: vi.fn(),
    getLastStopInjectContext: vi.fn(),
    durationMs: undefined,
    sendMessage: vi.fn(),
    steer: vi.fn().mockReturnValue(true),
  } as unknown as SubagentHandle;
}

/** Build a minimal BackgroundAgentRegistry stub. */
function makeRegistry(
  job: BackgroundJob | undefined,
  handle: SubagentHandle | undefined,
): BackgroundAgentRegistry {
  return {
    get: vi.fn().mockReturnValue(job),
    getHandle: vi.fn().mockReturnValue(handle),
    list: vi.fn().mockReturnValue(job ? [job] : []),
  } as unknown as BackgroundAgentRegistry;
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

describe('sendMessageToAgent — input validation', () => {
  it('returns isError when jobId is missing', async () => {
    const result = await sendMessageToAgent(undefined, makeCall('', 'hello'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('non-empty jobId');
  });

  it('returns isError when message is missing', async () => {
    const result = await sendMessageToAgent(undefined, makeCall('job-1', ''));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('non-empty');
  });

  it('returns isError when both are missing', async () => {
    const result = await sendMessageToAgent(undefined, makeCall('', ''));
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Registry / job guards
// ---------------------------------------------------------------------------

describe('sendMessageToAgent — registry and job guards', () => {
  it('returns isError when registry is not wired', async () => {
    const result = await sendMessageToAgent(undefined, makeCall('job-1', 'hi'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('BackgroundAgentRegistry');
  });

  it('returns isError when job is not found', async () => {
    const registry = makeRegistry(undefined, undefined);
    (registry.list as ReturnType<typeof vi.fn>).mockReturnValue([]);
    const result = await sendMessageToAgent(registry, makeCall('job-xyz', 'hi'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not found');
  });

  it('steers user-backgrounded (Ctrl+B) jobs successfully', async () => {
    const job = makeJob({ provenance: 'user-backgrounded' } as Partial<BackgroundJob>);
    const session = makeSession(true);
    const handle = makeHandle(session);
    const registry = makeRegistry(job, handle);
    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'hi'));
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('queued');
    expect(handle.steer).toHaveBeenCalledWith('hi');
  });

  it('returns isError for truly user-initiated jobs', async () => {
    const job = makeJob({ provenance: 'user' } as Partial<BackgroundJob>);
    const registry = makeRegistry(job, undefined);
    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'hi'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('user-initiated');
  });

  it('returns isError for cross-session ownership violation', async () => {
    const job = makeJob({ parentSessionId: 'other-session' });
    const registry = makeRegistry(job, undefined);
    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'hi'), 'my-session');
    expect(result.isError).toBe(true);
    expect(result.content).toContain('different session');
  });

  it('returns non-error for a non-running job', async () => {
    const job = makeJob({ status: 'succeeded' } as Partial<BackgroundJob>);
    const registry = makeRegistry(job, undefined);
    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'hi'));
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('succeeded');
  });

  it('returns isError when handle is not available', async () => {
    const job = makeJob();
    const registry = makeRegistry(job, undefined);
    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'hi'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not available');
  });
});

// ---------------------------------------------------------------------------
// Steering works on all providers (both Anthropic and OpenAI now supported)
// ---------------------------------------------------------------------------

describe('sendMessageToAgent — steering works on any provider', () => {
  it('queues the message via handle.steer() even when session lacks setBeforeNextRound', async () => {
    // Both Anthropic and OpenAI now implement setBeforeNextRound. The old
    // capability check (provider-capability-check for #1495) is removed because
    // it incorrectly rejected OpenAI sessions. The steer() call goes through
    // regardless of whether setBeforeNextRound is present on the session object.
    const job = makeJob();
    const session = makeSession(false); // session without setBeforeNextRound
    const handle = makeHandle(session);
    const registry = makeRegistry(job, handle);

    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'redirect here'));

    // Should succeed rather than return an error.
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('queued');
    expect(handle.steer).toHaveBeenCalledWith('redirect here');
  });
});

// ---------------------------------------------------------------------------
// Happy path (Anthropic provider — setBeforeNextRound IS present)
// ---------------------------------------------------------------------------

describe('sendMessageToAgent — happy path (Anthropic provider)', () => {
  it('calls handle.steer() and returns success', async () => {
    const job = makeJob();
    const session = makeSession(true); // Anthropic: setBeforeNextRound present
    const handle = makeHandle(session);
    const registry = makeRegistry(job, handle);

    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'focus on the tests'));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('queued');
    expect(handle.steer).toHaveBeenCalledWith('focus on the tests');
  });

  it('trims whitespace from jobId and message', async () => {
    const job = makeJob();
    const session = makeSession(true);
    const handle = makeHandle(session);
    const registry = makeRegistry(job, handle);

    const result = await sendMessageToAgent(
      registry,
      makeCall('  job-abc  ', '  pivot the plan  '),
    );

    expect(result.isError).toBeFalsy();
    expect(handle.steer).toHaveBeenCalledWith('pivot the plan');
  });

  it('respects callerSessionId ownership for the happy path', async () => {
    const job = makeJob({ parentSessionId: 'my-session' });
    const session = makeSession(true);
    const handle = makeHandle(session);
    const registry = makeRegistry(job, handle);

    const result = await sendMessageToAgent(
      registry,
      makeCall('job-abc', 'do this instead'),
      'my-session',
    );

    expect(result.isError).toBeFalsy();
    expect(handle.steer).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Job-ID leak fix: unknown job error only shows caller's own jobs
// ---------------------------------------------------------------------------

describe('sendMessageToAgent — job-ID scope on unknown lookup', () => {
  it('excludes jobs from other sessions in the "known" hint', async () => {
    // Two jobs: one belonging to the caller, one from a different session.
    const myJob = makeJob({ jobId: 'job-mine', parentSessionId: 'session-me', provenance: 'model' });
    const otherJob = makeJob({ jobId: 'job-other', parentSessionId: 'session-them', provenance: 'model' });
    const registry: BackgroundAgentRegistry = {
      get: vi.fn().mockReturnValue(undefined), // the queried jobId is unknown
      getHandle: vi.fn().mockReturnValue(undefined),
      list: vi.fn().mockReturnValue([myJob, otherJob]),
    } as unknown as BackgroundAgentRegistry;

    const result = await sendMessageToAgent(registry, makeCall('no-such-job', 'hi'), 'session-me');

    expect(result.isError).toBe(true);
    // Should mention MY job only
    expect(result.content).toContain('job-mine');
    // Must NOT leak the other session's job ID
    expect(result.content).not.toContain('job-other');
  });

  it('shows all model-jobs when no callerSessionId is provided', async () => {
    const jobA = makeJob({ jobId: 'job-a', parentSessionId: 'session-x', provenance: 'model' });
    const jobB = makeJob({ jobId: 'job-b', parentSessionId: 'session-y', provenance: 'model' });
    const registry: BackgroundAgentRegistry = {
      get: vi.fn().mockReturnValue(undefined),
      getHandle: vi.fn().mockReturnValue(undefined),
      list: vi.fn().mockReturnValue([jobA, jobB]),
    } as unknown as BackgroundAgentRegistry;

    const result = await sendMessageToAgent(registry, makeCall('no-such-job', 'hi'));

    expect(result.isError).toBe(true);
    expect(result.content).toContain('job-a');
    expect(result.content).toContain('job-b');
  });
});

// ---------------------------------------------------------------------------
// L2-05 regression: steer() return value is respected
// ---------------------------------------------------------------------------

describe('sendMessageToAgent — steer() drop reflected in result (L2-05)', () => {
  it('returns non-error but NOT "queued" when steer() returns false (handle dropped the message)', async () => {
    const job = makeJob();
    const session = makeSession(true);
    const handle = makeHandle(session);
    // Simulate an aborted/terminal handle: steer() silently drops and returns false.
    (handle.steer as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const registry = makeRegistry(job, handle);

    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'redirect'));

    // Must NOT claim the message was queued.
    expect(result.content).not.toContain('queued');
    // Should not be an error (the job state is not an error, just terminal/aborted).
    expect(result.isError).toBeFalsy();
    // Should surface a human-readable explanation.
    expect(result.content).toMatch(/no longer accepting|terminal|aborted/i);
  });

  it('returns "queued" when steer() returns true (happy path unchanged)', async () => {
    const job = makeJob();
    const session = makeSession(true);
    const handle = makeHandle(session);
    (handle.steer as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const registry = makeRegistry(job, handle);

    const result = await sendMessageToAgent(registry, makeCall('job-abc', 'redirect'));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('queued');
  });
});
