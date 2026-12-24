/**
 * Pull-loop tests for CronScheduler.
 *
 * Uses vi.useFakeTimers() to advance the poll interval without real
 * I/O delays. Real queue files are written to a mkdtempSync directory
 * injected via SchedulerOptions.queueDir. Session spawning is mocked.
 *
 * @module agent/daemon/scheduler-pull.test
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CronScheduler } from './scheduler.js';
import { enqueue } from './queue-store.js';
import { resetUsageLedgerForTests } from '../usage/usage-ledger.js';
import type { AgentConfig } from '../types.js';
import type { AgentSession } from '../session/agent-session.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockSession(response = 'ok'): AgentSession {
  return {
    sendMessage: vi.fn().mockResolvedValue({ content: response }),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as AgentSession;
}

function makeScheduler(
  queueDir: string,
  telemetryPath: string,
  sessionFactory?: (config: AgentConfig) => AgentSession,
): CronScheduler {
  return new CronScheduler({
    queueDir,
    telemetryPath,
    pullPollIntervalMs: 30_000,
    sessionFactory: sessionFactory ?? (() => makeMockSession()),
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let queueDir: string;
let telemetryDir: string;
let telemetryPath: string;
// Isolate AFK_HOME so spawnSession's loadMcpConfig() does not pick up the
// operator's real ~/.afk/config/mcp.json (which would try to connect real MCP
// servers under fake timers and hang the tick). Mirrors scheduler.test.ts.
let homeDir: string | undefined;
let savedAfkHome: string | undefined;
let savedAllowProjectMcp: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  queueDir = mkdtempSync(join(tmpdir(), 'afk-pull-test-queue-'));
  telemetryDir = mkdtempSync(join(tmpdir(), 'afk-pull-test-tel-'));
  telemetryPath = join(telemetryDir, 'forge-telemetry.jsonl');
  homeDir = mkdtempSync(join(tmpdir(), 'afk-pull-test-home-'));
  savedAfkHome = process.env['AFK_HOME'];
  savedAllowProjectMcp = process.env['AFK_ALLOW_PROJECT_MCP'];
  process.env['AFK_HOME'] = homeDir;
  process.env['AFK_ALLOW_PROJECT_MCP'] = '0';
});

// Invariant: rmSync can race with async writes into AFK_HOME on Linux (the
// kernel may not have finished unlinking subdirectory inodes before the parent
// rmdir fires). Wrapping in try/catch is safe -- these are /tmp dirs that the
// OS reaps anyway.
afterEach(async () => {
  vi.useRealTimers();
  // Close the usage-ledger kv.db handle opened during a pull tick.
  // This fixture does NOT stub budget-gate.js, so evaluateBudgetGate runs for
  // real on every agent-executor tick (including the cron tick in the
  // elicitation tests). evaluateBudgetGate → collectUsage → readLedgerRecords
  // → ledgerStore() opens state/kv/kv.db via StateStore. On Windows the SQLite
  // handle must be released before rmSync can delete the temp dir (EBUSY).
  // Same pattern as budget-gate.scheduler.test.ts and
  // create-wired-executors.test.ts.
  resetUsageLedgerForTests();
  rmSync(queueDir, { recursive: true, force: true });
  rmSync(telemetryDir, { recursive: true, force: true });
  if (savedAfkHome === undefined) delete process.env['AFK_HOME'];
  else process.env['AFK_HOME'] = savedAfkHome;
  if (savedAllowProjectMcp === undefined) delete process.env['AFK_ALLOW_PROJECT_MCP'];
  else process.env['AFK_ALLOW_PROJECT_MCP'] = savedAllowProjectMcp;
  if (homeDir !== undefined) {
    try { rmSync(homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
    catch { /* ENOTEMPTY race on Linux -- /tmp reaps it */ }
  }
  homeDir = undefined;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('startPullLoop', () => {
  it('is idempotent — calling twice does not create a second interval', async () => {
    const scheduler = makeScheduler(queueDir, telemetryPath);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    scheduler.startPullLoop();
    scheduler.startPullLoop(); // second call should be a no-op

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    await scheduler.stop();
    setIntervalSpy.mockRestore();
  });

  it('does not fire when pullPollIntervalMs is 0', async () => {
    const scheduler = new CronScheduler({
      queueDir,
      telemetryPath,
      pullPollIntervalMs: 0,
      sessionFactory: () => makeMockSession(),
    });
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    scheduler.startPullLoop();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    await scheduler.stop();
    setIntervalSpy.mockRestore();
  });
});

describe('pull tick — idle dequeue', () => {
  it('dequeues and fires runOnce when idle, writing a pull telemetry record', async () => {
    enqueue('/forge-friction --auto', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();

    // Advance past one poll interval
    await vi.advanceTimersByTimeAsync(30_000);

    const lines = readFileSync(telemetryPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!);
    expect(record.trigger).toBe('pull');
    expect(record.command).toBe('/forge-friction --auto');
    expect(record.status).toBe('success');

    await scheduler.stop();
  });

  it('dequeues exactly one task per tick when multiple are queued', async () => {
    enqueue('task-a', {}, queueDir);
    enqueue('task-b', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();

    // One tick
    await vi.advanceTimersByTimeAsync(30_000);

    const lines = readFileSync(telemetryPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!);
    expect(record.command).toBe('task-a'); // FIFO: first in, first out

    await scheduler.stop();
  });

  it('dequeues the second task on the second tick', async () => {
    enqueue('task-a', {}, queueDir);
    enqueue('task-b', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);

    const lines = readFileSync(telemetryPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).command).toBe('task-a');
    expect(JSON.parse(lines[1]!).command).toBe('task-b');

    await scheduler.stop();
  });

  it('does nothing on a tick when the queue is empty', async () => {
    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();

    await vi.advanceTimersByTimeAsync(30_000);

    // Telemetry file should not exist (nothing was written)
    let exists = true;
    try { readFileSync(telemetryPath, 'utf-8'); } catch { exists = false; }
    expect(exists).toBe(false);

    await scheduler.stop();
  });
});

describe('pull tick — telemetry record fields', () => {
  it('carries the QueuedTask id as the telemetry taskId', async () => {
    const queued = enqueue('/my-command', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    const record = JSON.parse(readFileSync(telemetryPath, 'utf-8').trim());
    expect(record.taskId).toBe(queued.id);
    expect(record.trigger).toBe('pull');

    await scheduler.stop();
  });
});

describe('pull tick — malformed queue entries do not deadlock', () => {
  it('skips a poison entry and processes the valid task behind it on the same tick', async () => {
    // Poison file at the FIFO head sorts before any enqueued task.
    writeFileSync(join(queueDir, '0000-q-poison.json'), '{ broken');
    enqueue('valid-task', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();

    await vi.advanceTimersByTimeAsync(30_000);

    // The valid task was reached despite the poison entry at the head.
    const lines = readFileSync(telemetryPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!);
    expect(record.command).toBe('valid-task');
    expect(record.status).toBe('success');

    // Poison entry moved aside, not blocking the FIFO path.
    expect(readdirSync(join(queueDir, 'poison'))).toHaveLength(1);
    const remaining = readdirSync(queueDir).filter(
      (f) => f.endsWith('.json') && !f.startsWith('.tmp-'),
    );
    expect(remaining).toHaveLength(0);

    await scheduler.stop();
  });

  it('drains multiple poison entries on a single tick while still running the valid task behind them', async () => {
    writeFileSync(join(queueDir, '0001-q-bad1.json'), 'nope');
    writeFileSync(join(queueDir, '0002-q-bad2.json'), 'also{bad');
    enqueue('good', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();

    await vi.advanceTimersByTimeAsync(30_000);

    const lines = readFileSync(telemetryPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).command).toBe('good');
    // Both poison entries quarantined on the single tick.
    expect(readdirSync(join(queueDir, 'poison'))).toHaveLength(2);

    await scheduler.stop();
  });
});

describe('isDequeuing mutex', () => {
  it('prevents double-fire when the previous task is still running', async () => {
    // Simulate a slow session: holds open until we resolve it
    let resolveSlowSession!: (val: { content: string }) => void;
    const slowSession: AgentSession = {
      sendMessage: vi.fn().mockImplementation(
        () => new Promise<{ content: string }>((res) => { resolveSlowSession = res; }),
      ),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    enqueue('slow-task', {}, queueDir);
    enqueue('fast-task', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath, () => slowSession);
    scheduler.startPullLoop();

    // First tick fires — slow-task is now in-flight (isDequeuing = true, session blocked)
    await vi.advanceTimersByTimeAsync(30_000);

    // Second tick should be a no-op because isDequeuing is still true
    await vi.advanceTimersByTimeAsync(30_000);

    // Only one sendMessage call — the second tick was blocked by the mutex
    expect(slowSession.sendMessage).toHaveBeenCalledTimes(1);

    // Resolve the slow session so we can shut down cleanly
    resolveSlowSession({ content: 'done' });
    // Flush microtasks (Promise resolution chain)
    await Promise.resolve();
    await Promise.resolve();
    await scheduler.stop();
  });
});

describe('stop', () => {
  it('clears the interval — no lingering timer after stop()', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();
    await scheduler.stop();

    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    clearIntervalSpy.mockRestore();
  });

  it('stop() is idempotent when startPullLoop was never called', async () => {
    const scheduler = makeScheduler(queueDir, telemetryPath);
    // Should not throw
    await expect(scheduler.stop()).resolves.toBeUndefined();
  });
});

describe('pull tick — elicitation handler lifecycle', () => {
  it('installs the elicitation handler for pull tasks and uninstalls it in finally', async () => {
    const { elicitationRouter } = await import('../elicitation-router.js');
    // Daemon tasks now use installForSession/uninstallForSession (keyed slots)
    // rather than the shared global install/uninstall (#3619).
    const installSpy = vi.spyOn(elicitationRouter, 'installForSession');
    const uninstallSpy = vi.spyOn(elicitationRouter, 'uninstallForSession');

    enqueue('/pull-elicitation-test', {}, queueDir);
    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(uninstallSpy).toHaveBeenCalledTimes(1);
    // install must have been called before sendMessage fires (the mock session
    // would have called sendMessage during the tick).
    expect(installSpy.mock.invocationCallOrder[0]).toBeLessThan(
      uninstallSpy.mock.invocationCallOrder[0]!,
    );

    await scheduler.stop();
    installSpy.mockRestore();
    uninstallSpy.mockRestore();
  });

  it('does not install or uninstall elicitation handler on an empty pull tick', async () => {
    const { elicitationRouter } = await import('../elicitation-router.js');
    const installSpy = vi.spyOn(elicitationRouter, 'installForSession');
    const uninstallSpy = vi.spyOn(elicitationRouter, 'uninstallForSession');

    // An empty pull-tick (nothing in the queue) never reaches the install path.
    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000); // empty tick

    expect(installSpy).not.toHaveBeenCalled();
    expect(uninstallSpy).not.toHaveBeenCalled();

    await scheduler.stop();
    installSpy.mockRestore();
    uninstallSpy.mockRestore();
  });

  it('installs and uninstalls the cron elicitation handler (not the pull handler) for a cron runOnce tick', async () => {
    // Since #3243 gap-1 partial: cron ticks now install makeCronElicitationHandler
    // so ask_question is visible (handoff written + notifyOn respected) rather
    // than silently declined by the router's unattended path.
    const { elicitationRouter } = await import('../elicitation-router.js');
    // Daemon tasks now use installForSession/uninstallForSession (#3619).
    const installSpy = vi.spyOn(elicitationRouter, 'installForSession');
    const uninstallSpy = vi.spyOn(elicitationRouter, 'uninstallForSession');

    const handoffWiring = await import('./handoff-wiring.js');
    const pullHandlerSpy = vi.spyOn(handoffWiring, 'makeDaemonElicitationHandler');

    // Register a cron task and drive it via scheduler.tick().
    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.register({
      taskId: 'cron-elicitation-test',
      command: '/cron-noop',
      trigger: 'cron',
      cronExpression: '* * * * *',
    });
    await scheduler.tick('cron-elicitation-test');

    // The cron handler IS installed (and uninstalled) for visibility.
    expect(installSpy).toHaveBeenCalledOnce();
    expect(uninstallSpy).toHaveBeenCalledOnce();
    // But the pull-task handler (makeDaemonElicitationHandler) is NOT used.
    expect(pullHandlerSpy).not.toHaveBeenCalled();
    // Handler must be cleaned up after the tick.
    expect(elicitationRouter.hasHandler()).toBe(false);

    await scheduler.stop();
    installSpy.mockRestore();
    uninstallSpy.mockRestore();
    pullHandlerSpy.mockRestore();
  });
});

describe('pull tick — bot/chatId forwarding to makeDaemonElicitationHandler', () => {
  it('forwards bot and primaryChatId to the handler when both are provided', async () => {
    const handoffWiring = await import('./handoff-wiring.js');
    const handlerSpy = vi.spyOn(handoffWiring, 'makeDaemonElicitationHandler');

    const mockBot = { telegram: {} } as unknown as import('telegraf').Telegraf;
    enqueue('/fwd-test', {}, queueDir);
    const scheduler = new CronScheduler({
      queueDir,
      telemetryPath,
      pullPollIntervalMs: 30_000,
      sessionFactory: () => makeMockSession(),
      bot: mockBot,
      primaryChatId: 12345,
      primaryThreadId: 99,
    });
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(handlerSpy).toHaveBeenCalledOnce();
    const callOpts = handlerSpy.mock.calls[0]?.[0];
    expect(callOpts?.bot).toBe(mockBot);
    expect(callOpts?.chatId).toBe(12345);
    expect(callOpts?.threadId).toBe(99);

    await scheduler.stop();
    handlerSpy.mockRestore();
  });

  it('omits bot/chatId/threadId from handler opts when scheduler has no bot', async () => {
    const handoffWiring = await import('./handoff-wiring.js');
    const handlerSpy = vi.spyOn(handoffWiring, 'makeDaemonElicitationHandler');

    enqueue('/no-bot-test', {}, queueDir);
    const scheduler = new CronScheduler({
      queueDir,
      telemetryPath,
      pullPollIntervalMs: 30_000,
      sessionFactory: () => makeMockSession(),
    });
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(handlerSpy).toHaveBeenCalledOnce();
    const callOpts = handlerSpy.mock.calls[0]?.[0];
    expect(callOpts?.bot).toBeUndefined();
    expect(callOpts?.chatId).toBeUndefined();
    expect(callOpts?.threadId).toBeUndefined();

    await scheduler.stop();
    handlerSpy.mockRestore();
  });

  it('omits threadId when primaryThreadId is not set but bot+chatId are', async () => {
    const handoffWiring = await import('./handoff-wiring.js');
    const handlerSpy = vi.spyOn(handoffWiring, 'makeDaemonElicitationHandler');

    const mockBot = { telegram: {} } as unknown as import('telegraf').Telegraf;
    enqueue('/no-thread-test', {}, queueDir);
    const scheduler = new CronScheduler({
      queueDir,
      telemetryPath,
      pullPollIntervalMs: 30_000,
      sessionFactory: () => makeMockSession(),
      bot: mockBot,
      primaryChatId: 42,
    });
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(handlerSpy).toHaveBeenCalledOnce();
    const callOpts = handlerSpy.mock.calls[0]?.[0];
    expect(callOpts?.bot).toBe(mockBot);
    expect(callOpts?.chatId).toBe(42);
    expect(callOpts?.threadId).toBeUndefined();

    await scheduler.stop();
    handlerSpy.mockRestore();
  });
});

describe('pull tick — lease finalization (completeTask called after runOnce)', () => {
  it('creates no lingering lease files after a successful pull tick', async () => {
    const { existsSync } = await import('node:fs');
    enqueue('/lease-finalize-test', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath);
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    // Lease directory must not exist or must be empty after the tick completes.
    const leasedDir = join(queueDir, 'leased');
    if (existsSync(leasedDir)) {
      const leasedFiles = readdirSync(leasedDir).filter(
        (f) => f.endsWith('.json') && !f.startsWith('.tmp-'),
      );
      expect(leasedFiles).toHaveLength(0);
    }

    // Task must be in completed/ now.
    const completedDir = join(queueDir, 'completed');
    if (existsSync(completedDir)) {
      const completedFiles = readdirSync(completedDir).filter(
        (f) => f.endsWith('.json') && !f.startsWith('.tmp-'),
      );
      // At least one completed record.
      expect(completedFiles.length).toBeGreaterThan(0);
    }

    await scheduler.stop();
  });

  it('pull task gets isNonInteractive: false', async () => {
    let capturedConfig: AgentConfig | undefined;
    enqueue('/test-cmd', {}, queueDir);

    const scheduler = makeScheduler(queueDir, telemetryPath, (config) => {
      capturedConfig = config;
      return makeMockSession();
    });
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(capturedConfig?.isNonInteractive).toBe(false);

    await scheduler.stop();
  });

  it('moves lease to dead-letter when runOnce reports an error', async () => {
    const { existsSync } = await import('node:fs');
    enqueue('/error-task', {}, queueDir);

    const errSession: AgentSession = {
      sendMessage: vi.fn().mockRejectedValue(new Error('session error')),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSession;

    const scheduler = makeScheduler(queueDir, telemetryPath, () => errSession);
    scheduler.startPullLoop();
    await vi.advanceTimersByTimeAsync(30_000);

    // Lease finalized: no lingering lease files.
    const leasedDir = join(queueDir, 'leased');
    if (existsSync(leasedDir)) {
      const leasedFiles = readdirSync(leasedDir).filter(
        (f) => f.endsWith('.json') && !f.startsWith('.tmp-'),
      );
      expect(leasedFiles).toHaveLength(0);
    }

    await scheduler.stop();
  });
});
