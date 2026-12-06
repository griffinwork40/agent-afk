/**
 * End-to-end key contract for daemon `ask_question`: the scheduler installs a
 * per-session elicitation handler, and the session's REAL dispatcher (real
 * default hook registry, real ask-question gate with its default probe, real
 * elicitationRouter, real `resolveTopLevelSessionId` wiring) must reach it.
 *
 * Regression: the handler was installed under `daemonTraceLabel(taskId)` while
 * the gate and the tool looked it up under the dispatcher's minted session id,
 * so a scheduled task's question was blocked with "no elicitation handler"
 * and no handoff was written. No global handler is installed here: the global
 * slot would mask the per-session lookup.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node-cron', () => ({
  schedule: vi.fn(() => ({ start: () => {}, stop: () => {}, destroy: () => {}, getStatus: () => 'stopped' })),
}));
vi.mock('../operator-notify.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../operator-notify.js')>(),
  operatorNotify: vi.fn().mockResolvedValue(null),
}));

import { CronScheduler } from './scheduler.js';
import { elicitationRouter } from '../elicitation-router.js';
import { ASK_QUESTION_GATE_REASON } from '../ask-question-gate.js';
import { wireQueryDispatcher } from '../providers/anthropic-direct/query/dispatcher-wiring.js';
import { buildDispatcher, type BuildDispatcherDeps } from '../providers/anthropic-direct/build-dispatcher.js';
import type { AgentSession } from '../session/agent-session.js';
import type { AgentConfig } from '../types.js';
import type { ToolResult } from '../tools/types.js';

/** Build the dispatcher a real anthropic-direct daemon query would build from `config`. */
function realDaemonDispatcher(config: AgentConfig) {
  const deps = {
    memoryStore: {} as never, surface: 'daemon', readOnlyMemory: true, readOnlyState: true,
    readOnlyBash: false, blockDestructiveGit: false, customTools: [], mcpManager: undefined,
    schemas: [], hookRegistry: config.hookRegistry, permissions: undefined, canUseTool: undefined,
    subagentExecutor: undefined, skillExecutor: undefined, composeExecutor: undefined,
    sessionGrantManager: {} as never, getMcpToolsCache: () => null, setMcpToolsCache: () => {},
    getMcpHandlersCache: () => null, setMcpHandlersCache: () => {},
  } as unknown as BuildDispatcherDeps;
  let minted: string | null = null;
  return wireQueryDispatcher({
    config, model: 'claude-sonnet-4-5', permissionMode: 'bypassPermissions', surface: 'daemon',
    providerName: 'anthropic-direct', externalTools: undefined, sharedReadRoots: [], sharedWriteRoots: [],
    getCwd: () => config.cwd ?? '', getDispatcherCwd: () => config.cwd, getMcpTools: () => [],
    getMcpServerStates: () => [], getSubagents: () => ({ active: [], backgroundJobs: [] }) as never,
    getMintedSessionId: () => minted, setMintedSessionId: (v) => { minted = v; },
    getPresenceSessionId: () => null, setPresenceSessionId: () => {},
    buildDispatcher: (mode, opts) => buildDispatcher(deps, mode, opts),
  });
}

describe('daemon ask_question reaches the scheduler-installed handler', () => {
  let dir: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'afk-ask-key-'));
    saved = {
      AFK_HOME: process.env['AFK_HOME'],
      AFK_ALLOW_PROJECT_MCP: process.env['AFK_ALLOW_PROJECT_MCP'],
      AFK_TRACE_DISABLED: process.env['AFK_TRACE_DISABLED'],
    };
    process.env['AFK_HOME'] = dir;
    process.env['AFK_ALLOW_PROJECT_MCP'] = '0';
    process.env['AFK_TRACE_DISABLED'] = '1';
    elicitationRouter.uninstall();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('cron tick: gate passes and the per-session handler writes a handoff', async () => {
    const handoffsDir = join(dir, 'handoffs');
    let result: ToolResult | undefined;
    let globalHandlerSeen = true;
    const scheduler = new CronScheduler({
      telemetryPath: join(dir, 'telemetry.jsonl'),
      handoffsDir,
      sessionFactory: (config) => ({
        sendMessage: async () => {
          globalHandlerSeen = elicitationRouter.hasHandler('no-such-session');
          const { queryDispatcher } = realDaemonDispatcher(config);
          result = await queryDispatcher.execute({
            id: 'toolu_1', name: 'ask_question',
            input: { question: 'Proceed with the deploy?', type: 'confirm' },
            signal: new AbortController().signal,
          });
          return { content: 'done', metadata: {} };
        },
        close: async () => {},
        sessionId: undefined,
        cwd: config.cwd,
      }) as unknown as AgentSession,
    });
    scheduler.register({ taskId: 'ask-key', command: 'go', trigger: 'cron', cronExpression: '0 * * * *', cwd: dir });

    await scheduler.tick('ask-key');
    await scheduler.stop();

    expect(globalHandlerSeen).toBe(false);
    expect(result?.content).not.toContain(ASK_QUESTION_GATE_REASON);
    expect(existsSync(handoffsDir) ? readdirSync(handoffsDir).filter((f) => f.endsWith('.json')) : []).toHaveLength(1);
  });
});
