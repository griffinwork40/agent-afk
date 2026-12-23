/**
 * Tests for `afk daemon` command — Daemon Gap B (zero-config invocability).
 *
 * Covers:
 *   - `afk daemon` with no flags starts with sessionstart trigger and does NOT
 *     fabricate a default task (no error, no required options).
 *   - `afk daemon --task <x>` still wires through correctly.
 *   - `afk daemon --task <x> --cron <expr>` auto-selects cron trigger.
 *   - `afk daemon --cron <expr>` without a task produces an error.
 *   - `afk daemon --trigger cron` without --cron still produces an error.
 *   - Config-driven default: `daemon.task` from afk.config.json is used when
 *     no --task flag is provided.
 *   - `resolveTriggerMode` unit tests for all precedence branches.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { transformProviderEvent, type TransformDeps } from '../../agent/session/stream-consumer.js';

// ---------------------------------------------------------------------------
// Mocks — isolate filesystem, network, and long-running async calls
// ---------------------------------------------------------------------------

vi.mock('../config.js', () => ({
  loadConfig: vi.fn(() => ({
    model: 'sonnet',
    maxTokens: 4096,
    temperature: 1.0,
    updatePolicy: 'notify',
  })),
  // Consumed transitively by notify-routing's loadChatAliases() (pulled in via
  // daemon.ts → resolveNotifyChatTarget). Mock it so alias resolution is
  // hermetic; overridable per-test with mockLoadTelegramConfig.
  loadTelegramConfig: vi.fn(() => ({})),
}));

vi.mock('../../agent/daemon.js', () => ({
  startDaemon: vi.fn(async () => ({
    port: 7777,
    host: '127.0.0.1',
    scheduler: {},
    registerTask: vi.fn(),
    unregisterTask: vi.fn(),
    tickOnce: vi.fn(),
    fireOnStart: vi.fn(async () => []),
    backfillOnStart: vi.fn(async () => new Map()),
    stop: vi.fn(async () => undefined),
  })),
}));

vi.mock('../../telegram/push.js', () => ({
  pushIfConfigured: vi.fn(async () => undefined),
  // `push` and `pushMarkdown` are imported by send-telegram.ts (via the tool-handlers
  // chain pulled in transitively through daemon.ts's executor imports). The mock must
  // export all named exports used by the module under test; otherwise Vitest throws a
  // "No '<name>' export is defined on the mock" error at runtime.
  push: vi.fn(async () => undefined),
  pushMarkdown: vi.fn(async () => ({ ok: true, status: 200 })),
}));

vi.mock('../shared-helpers.js', () => ({
  parseThinking: vi.fn(() => undefined),
  parseEffort: vi.fn(() => undefined),
  getApiKey: vi.fn(() => undefined),
  getModel: vi.fn(() => 'sonnet'),
  getThinking: vi.fn(() => undefined),
  getEffort: vi.fn(() => undefined),
  // New exports used by buildDaemonSessionFactory (added in daemon.ts).
  parseProvider: vi.fn(() => undefined),
  getDefaultSubagentModel: vi.fn(() => 'sonnet'),
  // Opt-in top-level tool-round ceiling reader; undefined = unlimited (default).
  getMaxToolUseIterations: vi.fn(() => undefined),
  // Opt-in budget cap; undefined = uncapped (default, AFK_MAX_BUDGET_USD unset).
  getMaxBudgetUsd: vi.fn(() => undefined),
  activateDumpPrompt: vi.fn(),
}));

vi.mock('../errors/index.js', () => ({
  handleCommandError: vi.fn((err: unknown): never => {
    throw err instanceof Error ? err : new Error(String(err));
  }),
}));

import { startDaemon } from '../../agent/daemon.js';
import { makeTaskCompleteHandler } from './daemon.action.js';
import { pushIfConfigured } from '../../telegram/push.js';
import { loadConfig, loadTelegramConfig } from '../config.js';
import { getApiKey, getModel } from '../shared-helpers.js';
import { formatTaskCompletion, registerDaemonCommand, resolveNotifyChatTarget, registerDaemonCrashHandlers, registerEarlyDaemonCrashHandlers, _resetDaemonCrashHandlersForTest } from './daemon.js';
import {
  resolveTriggerMode,
  resolveDefaultTask,
  resolveDefaultTaskId,
  COMPILED_DEFAULT_TASK,
  COMPILED_DEFAULT_TASK_ID,
} from '../daemon-options.js';

const mockStartDaemon = vi.mocked(startDaemon);
const mockLoadConfig = vi.mocked(loadConfig);
const mockPushIfConfigured = vi.mocked(pushIfConfigured);
const mockLoadTelegramConfig = vi.mocked(loadTelegramConfig);
const mockGetApiKey = vi.mocked(getApiKey);
const mockGetModel = vi.mocked(getModel);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a Commander program and parse daemon args. Returns after action resolves. */
async function runDaemon(...args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerDaemonCommand(program);
  await program.parseAsync(['node', 'afk', 'daemon', ...args]);
}

// ---------------------------------------------------------------------------
// resolveTriggerMode — pure unit tests (no side effects)
// ---------------------------------------------------------------------------

describe('resolveTriggerMode', () => {
  it('returns sessionstart when neither --trigger nor --cron are provided (zero-config default)', () => {
    expect(resolveTriggerMode(undefined, undefined)).toBe('sessionstart');
  });

  it('returns sessionstart when --trigger is empty and --cron is absent', () => {
    expect(resolveTriggerMode('', undefined)).toBe('sessionstart');
  });

  it('returns cron when --cron is provided but --trigger is not', () => {
    expect(resolveTriggerMode(undefined, '0 */6 * * *')).toBe('cron');
  });

  it('returns cron when --trigger cron is explicit', () => {
    expect(resolveTriggerMode('cron', undefined)).toBe('cron');
  });

  it('returns sessionstart when --trigger sessionstart is explicit', () => {
    expect(resolveTriggerMode('sessionstart', undefined)).toBe('sessionstart');
  });

  it('returns both when --trigger both is explicit', () => {
    expect(resolveTriggerMode('both', '0 */6 * * *')).toBe('both');
  });

  it('throws on unknown --trigger value', () => {
    expect(() => resolveTriggerMode('weekly', undefined)).toThrow(/Invalid trigger/);
  });

  it('explicit --trigger cron wins over absence of --cron (throws is downstream concern)', () => {
    // resolveTriggerMode itself returns 'cron' — the CLI guard raises the error
    expect(resolveTriggerMode('cron', undefined)).toBe('cron');
  });
});

// ---------------------------------------------------------------------------
// resolveDefaultTask / resolveDefaultTaskId — pure unit tests
// ---------------------------------------------------------------------------

describe('resolveDefaultTask', () => {
  it('falls back to COMPILED_DEFAULT_TASK when all inputs are absent', () => {
    expect(resolveDefaultTask(undefined, undefined, undefined)).toBe(COMPILED_DEFAULT_TASK);
  });

  it('uses flag value when provided (highest precedence)', () => {
    expect(resolveDefaultTask('/my-task', 'env-task', 'cfg-task')).toBe('/my-task');
  });

  it('uses env value when flag is absent', () => {
    expect(resolveDefaultTask(undefined, '/env-task', 'cfg-task')).toBe('/env-task');
  });

  it('uses config value when flag and env are absent', () => {
    expect(resolveDefaultTask(undefined, undefined, '/cfg-task')).toBe('/cfg-task');
  });

  it('treats whitespace-only flag as absent', () => {
    expect(resolveDefaultTask('   ', undefined, '/cfg-task')).toBe('/cfg-task');
  });
});

describe('resolveDefaultTaskId', () => {
  it('falls back to COMPILED_DEFAULT_TASK_ID when all inputs are absent', () => {
    expect(resolveDefaultTaskId(undefined, undefined, undefined)).toBe(COMPILED_DEFAULT_TASK_ID);
  });

  it('uses flag value when provided', () => {
    expect(resolveDefaultTaskId('my-id', undefined, undefined)).toBe('my-id');
  });
});

// ---------------------------------------------------------------------------
// CLI integration tests
// ---------------------------------------------------------------------------

describe('afk daemon (CLI integration)', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let originalSigint: NodeJS.SignalsListener | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetApiKey.mockReturnValue(undefined);
    mockGetModel.mockReturnValue('sonnet');
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // Prevent SIGINT handler registration from persisting across tests
    originalSigint = undefined;
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  // Exercise the real daemon.action probe captured at its startDaemon boundary,
  // using metadata emitted by the real stream consumer (not a copied probe).
  it.each([
    { label: 'ONLY patch preview', toolName: 'patch_apply', inputRaw: '{"dry_run":true}', content: '{"status":"dry_run"}', names: [], unverified: true },
    { label: 'ONLY applied patch', toolName: 'patch_apply', inputRaw: '{"dry_run":false}', content: '{"status":"applied"}', names: ['patch_apply'], unverified: false },
    { label: 'patch with default apply mode', toolName: 'patch_apply', inputRaw: '{}', names: ['patch_apply'], unverified: false },
    { label: 'patch with missing raw input', toolName: 'patch_apply', names: ['patch_apply'], unverified: false },
    { label: 'patch with malformed raw input', toolName: 'patch_apply', inputRaw: '{', names: ['patch_apply'], unverified: false },
    { label: 'patch with string true', toolName: 'patch_apply', inputRaw: '{"dry_run":"true"}', names: ['patch_apply'], unverified: false },
    { label: 'write_file alone', toolName: 'write_file', inputRaw: '{"dry_run":true}', names: ['write_file'], unverified: false },
    { label: 'edit_file alone', toolName: 'edit_file', names: ['edit_file'], unverified: false },
    { label: 'bash alone', toolName: 'bash', names: ['bash'], unverified: false },
    { label: 'read_file alone', toolName: 'read_file', names: ['read_file'], unverified: true },
    { label: 'other tool', toolName: 'custom_tool', names: ['custom_tool'], unverified: true },
    { label: 'failed patch', toolName: 'patch_apply', inputRaw: '{"dry_run":false}', isError: true, names: [], unverified: true },
  ])('daemon Done probe: $label', async ({ toolName, inputRaw, content, isError, names, unverified }) => {
    const signals = ['SIGINT', 'SIGTERM'] as const;
    const listenersBefore = signals.map((signal) => new Set(process.listeners(signal)));
    try {
      await runDaemon(); // registerDaemonCommand invokes runDaemonAction
    } finally {
      signals.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) {
          if (!listenersBefore[index]!.has(listener)) process.removeListener(signal, listener);
        }
      });
    }
    const probe = mockStartDaemon.mock.calls[0]?.[0]?.doneUnverifiedProbe;
    expect(probe).toBeTypeOf('function');
    const deps: TransformDeps = {
      conversationHistory: [],
      getSessionMetadata: () => ({ sessionId: 'done-probe', model: 'sonnet', permissionMode: 'default' }),
      setSessionMetadata: vi.fn(),
      updateSessionIdentity: vi.fn(),
      resolveInitialization: vi.fn(),
      setLastResponseMetadata: vi.fn(),
    };
    transformProviderEvent({
      type: 'tool.use.start', toolUseId: 'tool-1', toolName, toolInput: 'test input',
      ...(inputRaw !== undefined ? { toolInputRaw: inputRaw } : {}),
    }, deps);
    transformProviderEvent({
      type: 'tool.output', toolUseId: 'tool-1', toolName, content: content ?? 'ok',
      ...(isError !== undefined ? { isError } : {}),
    }, deps);
    const result = transformProviderEvent({
      type: 'turn.completed',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, stopReason: 'end_turn' },
    }, deps);
    expect(result?.type).toBe('done');
    if (result?.type !== 'done') throw new Error('Expected turn metadata');
    const successfulToolNames = result.metadata?.successfulToolNames ?? [];
    expect(probe!({ responseText: '**Done**\n- Shipped the change.', successfulToolNames })).toBe(unverified);
    expect(successfulToolNames).toEqual(names);
    // The richer event history still includes the preview/error for other consumers.
    expect(deps._turnToolEvents).toHaveLength(1);
    expect(deps._turnToolEvents?.[0]?.toolName).toBe(toolName);
  });

  it('runs with no flags — sessionstart trigger, no fabricated default task', async () => {
    await runDaemon();

    expect(mockStartDaemon).toHaveBeenCalledOnce();
    const opts = mockStartDaemon.mock.calls[0]?.[0];
    expect(opts).toBeDefined();

    // With no --task / env / config task, the daemon no longer invents a
    // default task (previously '/forge-friction --auto'). The 'default' task id
    // is unique to that fabricated task, so its absence is the precise signal —
    // robust even if persisted schedules exist on the test machine.
    const tasks = opts?.tasks ?? [];
    expect(tasks.find((t) => t.taskId === COMPILED_DEFAULT_TASK_ID)).toBeUndefined();
  });

  it('enables proactive OAuth refresh for a keychain-authenticated Anthropic daemon', async () => {
    mockGetApiKey.mockReturnValue('sk-ant-oat01-keychain-token');

    await runDaemon();

    expect(mockStartDaemon.mock.calls[0]?.[0].oauthRefresher).toBeTypeOf('function');
  });

  it('does not enable Claude OAuth refresh for a non-Anthropic daemon', async () => {
    mockGetModel.mockReturnValue('gpt-5');

    await runDaemon();

    expect(mockStartDaemon.mock.calls[0]?.[0].oauthRefresher).toBeUndefined();
  });

  it('passes --task through correctly', async () => {
    await runDaemon('--task', '/my-custom-task --flag');

    const opts = mockStartDaemon.mock.calls[0]?.[0];
    const mainTask = opts?.tasks?.find((t) => t.taskId !== 'worktree-prune');
    expect(mainTask?.command).toBe('/my-custom-task --flag');
  });

  it('uses sessionstart trigger even with a custom --task (no --cron)', async () => {
    await runDaemon('--task', '/some-task');

    const opts = mockStartDaemon.mock.calls[0]?.[0];
    const mainTask = opts?.tasks?.find((t) => t.taskId !== 'worktree-prune');
    expect(mainTask?.trigger).toBe('sessionstart');
  });

  it('auto-selects cron trigger when --cron is provided (with a task)', async () => {
    await runDaemon('--task', '/my-task --auto', '--cron', '0 */6 * * *');

    const opts = mockStartDaemon.mock.calls[0]?.[0];
    const mainTask = opts?.tasks?.find((t) => t.taskId === COMPILED_DEFAULT_TASK_ID);
    expect(mainTask?.command).toBe('/my-task --auto');
    expect(mainTask?.trigger).toBe('cron');
    expect(mainTask?.cronExpression).toBe('0 */6 * * *');
  });

  // PR #6009 review: backfillOnStart() was defined but never called from the
  // startup path, so outages still wrote no `missed` telemetry rows.
  it('backfills missed cron slots at startup (cron trigger)', async () => {
    await runDaemon('--task', '/my-task --auto', '--cron', '0 */6 * * *');

    const handle = await mockStartDaemon.mock.results[0]?.value;
    expect(handle.backfillOnStart).toHaveBeenCalledOnce();
    expect(handle.fireOnStart).not.toHaveBeenCalled();
  });

  it('backfills missed cron slots BEFORE firing sessionstart tasks', async () => {
    await runDaemon('--task', '/my-task', '--trigger', 'both', '--cron', '0 9 * * *');

    const handle = await mockStartDaemon.mock.results[0]?.value;
    expect(handle.backfillOnStart).toHaveBeenCalledOnce();
    expect(handle.fireOnStart).toHaveBeenCalledOnce();
    expect(handle.backfillOnStart.mock.invocationCallOrder[0]).toBeLessThan(
      handle.fireOnStart.mock.invocationCallOrder[0],
    );
  });

  it('a failing backfill does not abort daemon startup', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockStartDaemon.mockImplementationOnce(async () => ({
      port: 7777,
      host: '127.0.0.1',
      scheduler: { getInFlightTasks: () => [] },
      registerTask: vi.fn(),
      unregisterTask: vi.fn(),
      tickOnce: vi.fn(),
      fireOnStart: vi.fn(async () => []),
      backfillOnStart: vi.fn(async () => { throw new Error('telemetry unreadable'); }),
      stop: vi.fn(async () => undefined),
    }) as unknown as Awaited<ReturnType<typeof startDaemon>>);

    await runDaemon('--task', '/my-task');
    const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    logSpy.mockRestore();

    const handle = await mockStartDaemon.mock.results[0]?.value;
    expect(handle.fireOnStart).toHaveBeenCalledOnce();
    expect(output).toContain('missed-slot backfill failed: telemetry unreadable');
    expect(output).toContain('Daemon listening');
  });

  it('errors when --cron is provided but no task is configured', async () => {
    await expect(runDaemon('--cron', '0 */6 * * *')).rejects.toThrow(
      /task is required for the cron and both triggers/,
    );
  });

  it('errors when --trigger cron is explicit but --cron is absent', async () => {
    await expect(runDaemon('--trigger', 'cron')).rejects.toThrow(/--cron is required/);
  });

  it('reads daemon.task from afk.config.json when no --task is passed', async () => {
    mockLoadConfig.mockReturnValueOnce({
      model: 'sonnet',
      maxTokens: 4096,
      temperature: 1.0,
      updatePolicy: 'notify',
      daemon: { task: '/config-task --from-config' },
    });

    await runDaemon();

    const opts = mockStartDaemon.mock.calls[0]?.[0];
    const mainTask = opts?.tasks?.find((t) => t.taskId !== 'worktree-prune');
    expect(mainTask?.command).toBe('/config-task --from-config');
  });

  it('--task flag overrides daemon.task in config', async () => {
    mockLoadConfig.mockReturnValueOnce({
      model: 'sonnet',
      maxTokens: 4096,
      temperature: 1.0,
      updatePolicy: 'notify',
      daemon: { task: '/config-task' },
    });

    await runDaemon('--task', '/flag-task');

    const opts = mockStartDaemon.mock.calls[0]?.[0];
    const mainTask = opts?.tasks?.find((t) => t.taskId !== 'worktree-prune');
    expect(mainTask?.command).toBe('/flag-task');
  });

  it('formats full completion response text when callback details include it', () => {
    const fullResponse = `${'a'.repeat(700)}\nfinal line`;
    const formatted = formatTaskCompletion(
      {
        taskId: 'nightly',
        command: 'run',
        trigger: 'cron',
        triggeredAt: new Date(0).toISOString(),
        durationMs: 1200,
        status: 'success',
        responseExcerpt: 'short excerpt',
      },
      { responseText: fullResponse },
    );

    expect(formatted).toContain('daemon task: nightly (success)');
    expect(formatted).toContain('final line');
    expect(formatted).not.toContain('short excerpt');
  });

  it('forwards scheduler completion details to Telegram notification formatting', async () => {
    await runDaemon();

    const opts = mockStartDaemon.mock.calls[0]?.[0];
    opts?.onTaskComplete?.(
      {
        taskId: 'nightly',
        command: 'run',
        trigger: 'cron',
        triggeredAt: new Date(0).toISOString(),
        durationMs: 1200,
        status: 'success',
        responseExcerpt: 'short excerpt',
      },
      { responseText: 'full daemon output' },
    );

    expect(mockPushIfConfigured).toHaveBeenCalledWith(
      expect.stringContaining('full daemon output'),
      { markdown: true, target: [] },
    );
  });

  it('routes the completion push to an allowlisted notifyChat via target override', async () => {
    process.env['AFK_TELEGRAM_ALLOWED_CHAT_IDS'] = '111,-100200';
    try {
      await runDaemon();
      const opts = mockStartDaemon.mock.calls[0]?.[0];
      opts?.onTaskComplete?.(
        {
          taskId: 'grp',
          command: 'run',
          trigger: 'cron',
          triggeredAt: new Date(0).toISOString(),
          durationMs: 10,
          status: 'success',
          responseExcerpt: 'done',
        },
        { responseText: 'done', notifyChat: -100200 },
      );
      expect(mockPushIfConfigured).toHaveBeenCalledWith(
        expect.stringContaining('done'),
        { markdown: true, target: -100200 },
      );
    } finally {
      delete process.env['AFK_TELEGRAM_ALLOWED_CHAT_IDS'];
    }
  });

  it('falls back to default routing (no target) when notifyChat is not allowlisted', async () => {
    process.env['AFK_TELEGRAM_ALLOWED_CHAT_IDS'] = '111';
    try {
      await runDaemon();
      const opts = mockStartDaemon.mock.calls[0]?.[0];
      opts?.onTaskComplete?.(
        {
          taskId: 'grp',
          command: 'run',
          trigger: 'cron',
          triggeredAt: new Date(0).toISOString(),
          durationMs: 10,
          status: 'success',
          responseExcerpt: 'done',
        },
        { responseText: 'done', notifyChat: -100999 },
      );
      // Not allowlisted → explicitly resolve default targets for delivery telemetry.
      expect(mockPushIfConfigured).toHaveBeenCalledWith(
        expect.stringContaining('done'),
        { markdown: true, target: [111] },
      );
    } finally {
      delete process.env['AFK_TELEGRAM_ALLOWED_CHAT_IDS'];
    }
  });
});

describe('formatTaskCompletion — "Done" verification downgrade', () => {
  const successRecord = () => ({
    taskId: 'nightly',
    command: 'run',
    trigger: 'cron' as const,
    triggeredAt: new Date(0).toISOString(),
    durationMs: 1200,
    status: 'success' as const,
    responseExcerpt: 'shipped it',
  });

  it('downgrades the header + appends the caveat when doneUnverified AND verifyDone on', () => {
    const formatted = formatTaskCompletion(
      successRecord(),
      { responseText: 'shipped it', doneUnverified: true },
      true,
    );
    expect(formatted).toContain('⚠️ Done (unverified)');
    expect(formatted).toContain(
      'no file write/edit or successful command recorded this turn',
    );
    // Success ✅ header must be gone (replaced by the downgrade header).
    expect(formatted).not.toContain('✅ daemon task');
    // The response body is still present.
    expect(formatted).toContain('shipped it');
  });

  it('output is byte-identical to the no-flag call when verifyDone is off', () => {
    const record = successRecord();
    const details = { responseText: 'shipped it', doneUnverified: true };
    // Explicit off, explicit off-via-omitted-arg, and the historical 2-arg call
    // must all produce exactly the same string as today.
    const off = formatTaskCompletion(record, details, false);
    const baseline = formatTaskCompletion(record, { responseText: 'shipped it' });
    expect(off).toBe(baseline);
    expect(formatTaskCompletion(record, details)).toBe(baseline);
    expect(off).not.toContain('unverified');
    expect(off).toContain('✅ daemon task: nightly (success)');
  });

  it('does NOT downgrade when verifyDone on but doneUnverified is absent/false', () => {
    const record = successRecord();
    const on = formatTaskCompletion(record, { responseText: 'shipped it' }, true);
    // No doneUnverified ⇒ identical to the plain success push.
    expect(on).toBe(formatTaskCompletion(record, { responseText: 'shipped it' }));
    expect(on).not.toContain('unverified');
    const explicitFalse = formatTaskCompletion(
      record,
      { responseText: 'shipped it', doneUnverified: false },
      true,
    );
    expect(explicitFalse).not.toContain('unverified');
  });
});

describe('resolveNotifyChatTarget', () => {
  const ENV_KEY = 'AFK_TELEGRAM_ALLOWED_CHAT_IDS';
  let savedAllowed: string | undefined;

  beforeEach(() => {
    savedAllowed = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
    mockLoadTelegramConfig.mockReturnValue({});
  });

  afterEach(() => {
    if (savedAllowed === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = savedAllowed;
    vi.clearAllMocks();
  });

  it('returns undefined when notifyChat is undefined (default routing)', () => {
    process.env[ENV_KEY] = '111';
    expect(resolveNotifyChatTarget(undefined, 't')).toBeUndefined();
  });

  it('resolves a numeric notifyChat that is allowlisted', () => {
    process.env[ENV_KEY] = '111,-100200';
    expect(resolveNotifyChatTarget(-100200, 't')).toBe(-100200);
  });

  it('resolves a numeric-string notifyChat that is allowlisted', () => {
    process.env[ENV_KEY] = '111,222';
    expect(resolveNotifyChatTarget('222', 't')).toBe(222);
  });

  it('resolves an alias notifyChat that is allowlisted', () => {
    process.env[ENV_KEY] = '111,-100500';
    mockLoadTelegramConfig.mockReturnValue({ chatAliases: { ops: -100500 } });
    expect(resolveNotifyChatTarget('ops', 't')).toBe(-100500);
  });

  it('FAILS CLOSED: returns undefined for a numeric chat NOT in the allowlist', () => {
    process.env[ENV_KEY] = '111,222';
    expect(resolveNotifyChatTarget(999, 't')).toBeUndefined();
  });

  it('FAILS CLOSED: returns undefined for an alias resolving to a non-allowlisted chat', () => {
    process.env[ENV_KEY] = '111';
    mockLoadTelegramConfig.mockReturnValue({ chatAliases: { rogue: -100999 } });
    expect(resolveNotifyChatTarget('rogue', 't')).toBeUndefined();
  });

  it('returns undefined for an unresolvable alias (falls back to default)', () => {
    process.env[ENV_KEY] = '111';
    mockLoadTelegramConfig.mockReturnValue({ chatAliases: { ops: 111 } });
    expect(resolveNotifyChatTarget('nope', 't')).toBeUndefined();
  });

  it('returns undefined when the allowlist is empty (fail-closed)', () => {
    // no AFK_TELEGRAM_ALLOWED_CHAT_IDS set
    expect(resolveNotifyChatTarget(123, 't')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// registerDaemonCrashHandlers — in-flight task context (#3248)
// ---------------------------------------------------------------------------

describe('registerDaemonCrashHandlers', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Remove any listeners left over from prior runDaemon() calls in this file,
    // then reset the guard so registerDaemonCrashHandlers can re-register fresh.
    process.removeAllListeners('uncaughtException');
    process.removeAllListeners('unhandledRejection');
    _resetDaemonCrashHandlersForTest();
    vi.clearAllMocks();
    mockPushIfConfigured.mockResolvedValue([{ ok: true, status: 200 }]);
    // Use fake timers so the deferred process.exit(1) scheduled by
    // installCrashNotifier (crash-notifier.ts:112) never fires for real.
    // Without this, the 200 ms timer arms on every process.emit('uncaughtException')
    // call and fires during vitest worker teardown, killing the worker with exit
    // code 1 and failing the job (#5019).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((_code?: number | string | null) => undefined as never);
  });

  afterEach(() => {
    try {
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      exitSpy.mockRestore();
      vi.useRealTimers();
      // Remove listeners added by registerDaemonCrashHandlers to keep process clean.
      process.removeAllListeners('uncaughtException');
      process.removeAllListeners('unhandledRejection');
      _resetDaemonCrashHandlersForTest();
      process.exitCode = undefined;
    }
  });

  it('push includes error text without in-flight tasks when none provided', () => {
    registerDaemonCrashHandlers();
    process.emit('uncaughtException', new Error('boom'), 'uncaughtException');

    expect(mockPushIfConfigured).toHaveBeenCalledOnce();
    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).toContain('uncaughtException');
    expect(msg).toContain('boom');
    expect(msg).not.toContain('in-flight');
  });

  it('push includes in-flight task ids when tasks are running', () => {
    const getInFlightTasks = vi.fn(() => [
      { taskId: 'nightly-forge', displayId: 'nightly-forge', commandHead: '/forge-friction --auto', elapsedMs: 12_500 },
    ]);
    registerDaemonCrashHandlers(getInFlightTasks);
    process.emit('uncaughtException', new Error('OOM'), 'uncaughtException');

    expect(mockPushIfConfigured).toHaveBeenCalledOnce();
    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).toContain('in-flight (1)');
    expect(msg).toContain('nightly-forge');
    expect(msg).toContain('/forge-friction --auto');
    expect(msg).toContain('12.5s');
  });

  it('push includes multiple in-flight tasks', () => {
    const getInFlightTasks = vi.fn(() => [
      { taskId: 'task-a', displayId: 'task-a', commandHead: '/cmd-a', elapsedMs: 5_000 },
      { taskId: 'task-b', displayId: 'task-b', commandHead: '/cmd-b', elapsedMs: 90_000 },
    ]);
    registerDaemonCrashHandlers(getInFlightTasks);
    process.emit('uncaughtException', new Error('SIGSEGV'), 'uncaughtException');

    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).toContain('in-flight (2)');
    expect(msg).toContain('task-a');
    expect(msg).toContain('task-b');
  });

  it('omits in-flight section when no tasks are running', () => {
    const getInFlightTasks = vi.fn(() => []);
    registerDaemonCrashHandlers(getInFlightTasks);
    process.emit('uncaughtException', new Error('timeout'), 'uncaughtException');

    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).not.toContain('in-flight');
  });

  it('is re-entry safe — duplicate calls are no-ops', () => {
    const getInFlightTasks = vi.fn(() => []);
    registerDaemonCrashHandlers(getInFlightTasks);
    registerDaemonCrashHandlers(getInFlightTasks); // second call must be ignored

    process.emit('uncaughtException', new Error('dupe'), 'uncaughtException');
    // If duplicate listeners were registered, push would be called multiple times.
    expect(mockPushIfConfigured).toHaveBeenCalledOnce();
  });

  // #3323 review: handlers used to be registered only AFTER `await startDaemon`,
  // so a crash during async startup produced no notice at all.
  it('daemon command registers crash handlers before startDaemon resolves', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let listenersDuringStartup = -1;
    mockStartDaemon.mockImplementationOnce(async () => {
      listenersDuringStartup = process.listenerCount('uncaughtException');
      // Simulate a crash while startup is still in progress.
      process.emit('uncaughtException', new Error('startup-crash'), 'uncaughtException');
      return {
        port: 7777,
        host: '127.0.0.1',
        scheduler: { getInFlightTasks: () => [] },
        registerTask: vi.fn(),
        unregisterTask: vi.fn(),
        tickOnce: vi.fn(),
        fireOnStart: vi.fn(async () => []),
      backfillOnStart: vi.fn(async () => new Map()),
        backfillOnStart: vi.fn(async () => new Map()),
    backfillOnStart: vi.fn(async () => new Map()),
        stop: vi.fn(async () => undefined),
      } as unknown as Awaited<ReturnType<typeof startDaemon>>;
    });

    await runDaemon();
    logSpy.mockRestore();

    expect(listenersDuringStartup).toBe(1);
    expect(mockPushIfConfigured).toHaveBeenCalledOnce();
    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).toContain('startup-crash');
    // No scheduler handle yet → late-bound getter yields no in-flight section.
    expect(msg).not.toContain('in-flight');
  });

  it('daemon command binds the live scheduler snapshot once startup completes', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const getInFlightTasks = vi.fn(() => [
      { taskId: 'live-task', displayId: 'live-task', commandHead: '/live-cmd', elapsedMs: 3_000 },
    ]);
    mockStartDaemon.mockImplementationOnce(async () => ({
      port: 7777,
      host: '127.0.0.1',
      scheduler: { getInFlightTasks },
      registerTask: vi.fn(),
      unregisterTask: vi.fn(),
      tickOnce: vi.fn(),
      fireOnStart: vi.fn(async () => []),
      backfillOnStart: vi.fn(async () => new Map()),
    backfillOnStart: vi.fn(async () => new Map()),
      stop: vi.fn(async () => undefined),
    }) as unknown as Awaited<ReturnType<typeof startDaemon>>);

    await runDaemon();
    logSpy.mockRestore();
    process.emit('uncaughtException', new Error('post-start'), 'uncaughtException');

    expect(getInFlightTasks).toHaveBeenCalled();
    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).toContain('in-flight (1)');
    expect(msg).toContain('live-task');
  });

  // #3368: double registration after _resetDaemonCrashHandlersForTest must
  // still produce a working binder — the second bindInFlightSource call must
  // update the getter the crash handler actually reads.
  it('registerEarlyDaemonCrashHandlers: second call after reset yields a working binder', () => {
    // First registration (simulates normal startup).
    const bind1 = registerEarlyDaemonCrashHandlers();
    bind1(() => [{ taskId: 'first', displayId: 'first', commandHead: '/first-cmd', elapsedMs: 1_000 }]);
    process.emit('uncaughtException', new Error('first-crash'), 'uncaughtException');
    expect((mockPushIfConfigured.mock.calls[0] as [string])[0]).toContain('first');
    vi.clearAllMocks();

    // Reset (simulates test teardown) and second registration.
    process.removeAllListeners('uncaughtException');
    process.removeAllListeners('unhandledRejection');
    _resetDaemonCrashHandlersForTest();

    const bind2 = registerEarlyDaemonCrashHandlers();
    // The second binder must update the live source; without the module-scoped
    // earlyInFlightSource fix it would write to a stale closure var.
    bind2(() => [{ taskId: 'second', displayId: 'second', commandHead: '/second-cmd', elapsedMs: 2_000 }]);
    process.emit('uncaughtException', new Error('second-crash'), 'uncaughtException');

    expect(mockPushIfConfigured).toHaveBeenCalledOnce();
    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).toContain('second');
    expect(msg).toContain('/second-cmd');
    expect(msg).not.toContain('first');
  });

  it('truncates to 10 bullets and appends overflow line when > 10 tasks are in-flight', () => {
    // 11 tasks → 10 bullets + "… and 1 more" overflow line (#3404).
    const tasks = Array.from({ length: 11 }, (_, i) => ({
      taskId: `task-${i}`,
      displayId: `task-${i}`,
      commandHead: `/cmd-${i}`,
      elapsedMs: (i + 1) * 1_000,
    }));
    registerDaemonCrashHandlers(() => tasks);
    process.emit('uncaughtException', new Error('overflow-test'), 'uncaughtException');

    expect(mockPushIfConfigured).toHaveBeenCalledOnce();
    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    expect(msg).toContain('in-flight (11)');
    // Exactly 10 bullet lines must appear.
    const bullets = msg.split('\n').filter((l) => l.startsWith('  •'));
    expect(bullets).toHaveLength(10);
    // The overflow line must be present.
    expect(msg).toContain('  … and 1 more');
    // task-10 (the 11th) must NOT appear as a bullet.
    expect(bullets.some((l) => l.includes('task-10'))).toBe(false);
  });

  // #3375: crash notice must use displayId (redacted), not raw taskId, so a
  // secret-bearing taskId (e.g. sk-proj-...) is never leaked via Telegram.
  it('crash notice does NOT contain raw secret when taskId is secret-bearing', () => {
    const secretTaskId = 'sk-proj-SECRET';
    const getInFlightTasks = vi.fn(() => [
      {
        taskId: secretTaskId,
        displayId: '[REDACTED]',
        commandHead: '/safe-cmd',
        elapsedMs: 5_000,
      },
    ]);
    registerDaemonCrashHandlers(getInFlightTasks);
    process.emit('uncaughtException', new Error('secret-leak-test'), 'uncaughtException');

    expect(mockPushIfConfigured).toHaveBeenCalledOnce();
    const [msg] = mockPushIfConfigured.mock.calls[0] as [string];
    // The raw secret must not appear in the Telegram message.
    expect(msg).not.toContain(secretTaskId);
    // The safe display form must appear instead.
    expect(msg).toContain('[REDACTED]');
    expect(msg).toContain('/safe-cmd');
  });
});


describe('task completion delivery outcome', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('AFK_TELEGRAM_ALLOWED_CHAT_IDS', '123'); vi.stubEnv('AFK_TELEGRAM_PRIMARY_CHAT_ID', '123'); mockLoadTelegramConfig.mockReturnValue({}); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const record = { taskId: 't', command: 'x', trigger: 'cron' as const, status: 'error' as const, triggeredAt: 'date', durationMs: 1 };
  it('reports unconfigured separately from failed, with the resolved destination', async () => {
    mockPushIfConfigured.mockResolvedValueOnce(null);
    expect(await makeTaskCompleteHandler(false)(record)).toEqual({ target: [123], outcome: 'unconfigured' });
    mockPushIfConfigured.mockResolvedValueOnce([{ ok: false, status: 403 }]);
    expect(await makeTaskCompleteHandler(false)(record, { notifyChat: 123 })).toEqual({ target: 123, outcome: 'failed' });
  });
  it('reports delivered only when all sends succeeded and retains targets on rejection', async () => {
    mockPushIfConfigured.mockResolvedValueOnce([{ ok: true, status: 200 }]);
    expect(await makeTaskCompleteHandler(false)(record)).toEqual({ target: [123], outcome: 'delivered' });
    mockPushIfConfigured.mockRejectedValueOnce(new Error('offline'));
    expect(await makeTaskCompleteHandler(false)(record)).toEqual({ target: [123], outcome: 'failed' });
  });
});
