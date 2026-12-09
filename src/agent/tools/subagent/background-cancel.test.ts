/**
 * Unit tests for cancelBackgroundJob — model-side cancellation dispatcher.
 *
 * Key behaviors under test:
 *   - Input validation (missing jobId / reason)
 *   - Missing registry
 *   - Unknown job
 *   - Non-running job (already terminal)
 *   - L2-07 regression: cross-session ownership check
 *   - Provenance guards (user-backgrounded, user-initiated)
 *   - Happy path: model-owned running job is cancelled
 */

import { describe, it, expect, vi } from 'vitest';
import { cancelBackgroundJob } from './background-cancel.js';
import type { BackgroundAgentRegistry, BackgroundJob } from '../../background-registry.js';
import type { ToolCall } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCall(jobId: unknown, reason: unknown): ToolCall {
  return {
    id: 'call-cancel-1',
    name: 'cancel_background_job',
    input: { jobId, reason },
  } as unknown as ToolCall;
}

function makeJob(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
  return {
    jobId: 'job-abc',
    parentSessionId: 'session-parent',
    provenance: 'model',
    status: 'running',
    label: 'test job',
    model: 'sonnet',
    startedAt: Date.now(),
    ...overrides,
  } as BackgroundJob;
}

function makeRegistry(
  job: BackgroundJob | undefined,
  cancelResult = true,
): BackgroundAgentRegistry {
  return {
    get: vi.fn().mockReturnValue(job),
    list: vi.fn().mockReturnValue(job ? [job] : []),
    cancelModelJob: vi.fn().mockResolvedValue(cancelResult),
  } as unknown as BackgroundAgentRegistry;
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

describe('cancelBackgroundJob — input validation', () => {
  it('returns isError when jobId is missing', async () => {
    const result = await cancelBackgroundJob(undefined, makeCall('', 'done'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('non-empty jobId');
  });

  it('returns isError when reason is missing', async () => {
    const result = await cancelBackgroundJob(undefined, makeCall('job-1', ''));
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Registry / job guards
// ---------------------------------------------------------------------------

describe('cancelBackgroundJob — registry and job guards', () => {
  it('returns isError when registry is not wired', async () => {
    const result = await cancelBackgroundJob(undefined, makeCall('job-1', 'stopping'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('BackgroundAgentRegistry');
  });

  it('returns isError when job is not found', async () => {
    const registry = makeRegistry(undefined);
    const result = await cancelBackgroundJob(registry, makeCall('no-such', 'done'));
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not found');
  });

  it('returns non-error for a non-running job', async () => {
    const job = makeJob({ status: 'completed' } as Partial<BackgroundJob>);
    const registry = makeRegistry(job);
    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'done'));
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('already');
  });
});

// ---------------------------------------------------------------------------
// L2-07 regression: cross-session ownership check
// ---------------------------------------------------------------------------

describe('cancelBackgroundJob — cross-session ownership (L2-07)', () => {
  it('refuses to cancel a job from a different session', async () => {
    const job = makeJob({ parentSessionId: 'session-other' });
    const registry = makeRegistry(job);

    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'stop it'), 'session-mine');

    expect(result.isError).toBe(true);
    expect(result.content).toContain('different session');
  });

  it('allows cancel when callerSessionId matches job parentSessionId', async () => {
    const job = makeJob({ parentSessionId: 'session-mine' });
    const registry = makeRegistry(job);

    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'stop it'), 'session-mine');

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('Cancellation requested');
  });

  it('allows cancel when no callerSessionId is provided (backward compat)', async () => {
    const job = makeJob({ parentSessionId: 'session-other' });
    const registry = makeRegistry(job);

    // No callerSessionId → ownership check skipped (backward compatible path)
    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'stop it'));

    expect(result.isError).toBeFalsy();
  });
});

// ---------------------------------------------------------------------------
// Provenance guards
// ---------------------------------------------------------------------------

describe('cancelBackgroundJob — provenance guards', () => {
  it('refuses user-backgrounded jobs', async () => {
    const job = makeJob({ provenance: 'user-backgrounded' } as Partial<BackgroundJob>);
    const registry = makeRegistry(job);

    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'stop'));

    expect(result.isError).toBe(true);
    expect(result.content).toContain('user-owned');
  });

  it('refuses user-initiated jobs', async () => {
    const job = makeJob({ provenance: 'user' } as Partial<BackgroundJob>);
    const registry = makeRegistry(job);

    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'stop'));

    expect(result.isError).toBe(true);
    expect(result.content).toContain('user-owned');
  });
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe('cancelBackgroundJob — happy path', () => {
  it('cancels a model-owned running job', async () => {
    const job = makeJob();
    const registry = makeRegistry(job, true);

    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'no longer needed'));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('Cancellation requested');
    expect(registry.cancelModelJob).toHaveBeenCalledWith('job-abc', 'no longer needed');
  });

  it('reports when job became terminal before cancel was issued', async () => {
    const job = makeJob();
    const registry = makeRegistry(job, false); // cancelModelJob returns false

    const result = await cancelBackgroundJob(registry, makeCall('job-abc', 'stop'));

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('terminal');
  });
});
