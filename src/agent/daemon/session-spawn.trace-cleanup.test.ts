/**
 * A daemon tick opens its trace writer before the session exists. When the
 * session factory throws, no session is left to seal that writer, so
 * `spawnDaemonSession` must close it: a factory that throws on every tick would
 * otherwise leak one open trace handle per tick for the life of the daemon.
 *
 * Isolation: all AFK path roots point into a temp tree. No session is built and
 * nothing is sent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnDaemonSession, _resetDaemonDefaultCwdCache } from './session-spawn.js';
import { NdjsonTraceWriter } from '../trace/writer.js';
import type { AgentSession } from '../session/agent-session.js';

let root: string;
let taskDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afk-daemon-trace-cleanup-'));
  const home = join(root, 'afk-home');
  taskDir = join(root, 'task');
  for (const dir of [home, taskDir]) mkdirSync(dir, { recursive: true });
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_STATE_DIR', join(home, 'state'));
  vi.stubEnv('AFK_FRAMEWORK_DIR', join(home, 'agent-framework'));
  _resetDaemonDefaultCwdCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetDaemonDefaultCwdCache();
  rmSync(root, { recursive: true, force: true });
});

describe('spawnDaemonSession: trace writer on a failed spawn', () => {
  it('closes the tick trace writer when the session factory throws', async () => {
    const close = vi.spyOn(NdjsonTraceWriter.prototype, 'close');

    await expect(
      spawnDaemonSession('failing-task', {
        taskCwd: taskDir,
        sessionConfig: { model: 'sonnet' },
        sessionFactory: () => {
          throw new Error('factory failed');
        },
      }),
    ).rejects.toThrow('factory failed');

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('leaves a writer alone once a session owns it, even if a later step throws', async () => {
    const close = vi.spyOn(NdjsonTraceWriter.prototype, 'close');
    const session = {
      sessionId: 'trace-cleanup-session',
      close: async () => undefined,
      wireStopHook: () => {
        throw new Error('stop hook wiring failed');
      },
    } as unknown as AgentSession;

    await expect(
      spawnDaemonSession('late-failure', {
        taskCwd: taskDir,
        sessionConfig: { model: 'sonnet' },
        sessionFactory: () => session,
      }),
    ).rejects.toThrow('stop hook wiring failed');

    expect(close).not.toHaveBeenCalled();
  });

  it('leaves the writer open for the session when the spawn succeeds', async () => {
    const close = vi.spyOn(NdjsonTraceWriter.prototype, 'close');
    const session = {
      sessionId: 'trace-cleanup-session',
      close: async () => undefined,
      wireStopHook: () => undefined,
      getSessionMetadata: () => ({}),
      waitForInitialization: async () => ({ sessionId: 'trace-cleanup-session' }),
    } as unknown as AgentSession;

    const spawned = await spawnDaemonSession('healthy-task', {
      taskCwd: taskDir,
      sessionConfig: { model: 'sonnet' },
      sessionFactory: () => session,
    });

    expect(close).not.toHaveBeenCalled();
    spawned.dispose();
    spawned.memoryStore.close();
    spawned.stateStore.close();
  });
});
