/**
 * CronScheduler.stop() drains in-flight answered-handoff sweeps (#3925) but
 * never waits for an agent session run.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CronScheduler } from './scheduler.js';
import { enqueue } from './queue-store.js';
import { resetUsageLedgerForTests } from '../usage/usage-ledger.js';
import type { AgentSession } from '../session/agent-session.js';
import { waitFor } from '../../__test-utils__/wait-for.js';

const consume = vi.hoisted(() => ({ gate: null as Promise<void> | null }));

vi.mock('./handoff-consume.js', () => ({
  processAnsweredHandoffs: async () => {
    if (consume.gate) await consume.gate;
    return { requeued: 0, cleaned: 0 };
  },
}));

let root: string;
let savedAfkHome: string | undefined;
let savedAllowProjectMcp: string | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  root = mkdtempSync(join(tmpdir(), 'afk-stop-drain-'));
  consume.gate = null;
  savedAfkHome = process.env['AFK_HOME'];
  savedAllowProjectMcp = process.env['AFK_ALLOW_PROJECT_MCP'];
  process.env['AFK_HOME'] = join(root, 'home');
  process.env['AFK_ALLOW_PROJECT_MCP'] = '0';
});

afterEach(() => {
  vi.useRealTimers();
  // Windows cannot unlink kv.db while the pull tick's usage ledger is open.
  resetUsageLedgerForTests();
  if (savedAfkHome === undefined) delete process.env['AFK_HOME'];
  else process.env['AFK_HOME'] = savedAfkHome;
  if (savedAllowProjectMcp === undefined) delete process.env['AFK_ALLOW_PROJECT_MCP'];
  else process.env['AFK_ALLOW_PROJECT_MCP'] = savedAllowProjectMcp;
  rmSync(root, { recursive: true, force: true });
});

function makeScheduler(sendMessage: () => Promise<unknown>): CronScheduler {
  return new CronScheduler({
    queueDir: join(root, 'queue'),
    handoffsDir: join(root, 'handoffs'),
    telemetryPath: join(root, 'telemetry.jsonl'),
    budgetGate: async () => ({ skip: false }),
    pullPollIntervalMs: 1_000,
    sessionFactory: () => ({ sendMessage, close: vi.fn().mockResolvedValue(undefined) }) as unknown as AgentSession,
  });
}

describe('CronScheduler.stop() — in-flight handoff sweeps (#3925)', () => {
  it('stop() does not resolve until the pull-loop answered-handoff sweep settles', async () => {
    let release!: () => void;
    consume.gate = new Promise<void>((r) => { release = r; });
    const s = makeScheduler(async () => ({ content: 'ok' }));
    s.startPullLoop(); // startup sweep is now blocked on the gate

    let stopResolved = false;
    const stopPromise = s.stop().then(() => { stopResolved = true; });
    await new Promise<void>((r) => setImmediate(r));
    expect(stopResolved).toBe(false);

    release();
    await stopPromise;
  });

  it('stop() does not wait for a running agent session', async () => {
    enqueue('/never-finishes', {}, join(root, 'queue'));
    const sendMessage = vi.fn(() => new Promise<unknown>(() => {})); // never settles
    const s = makeScheduler(sendMessage);
    s.startPullLoop();
    await vi.advanceTimersByTimeAsync(1_000);
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    await s.stop();
  });
});
