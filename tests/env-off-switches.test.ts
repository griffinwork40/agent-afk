/**
 * Off switches must turn off for every documented spelling (#6044). Each row
 * drives the real consumer, not the parser, so a consumer that goes back to
 * comparing against `'1'` fails here.
 *
 * Switches that turn a protection off are left out on purpose: see
 * `env-flag-guard.test.ts`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  loadStoredSession: vi.fn(),
  // `skipped` ends the hook before the classifier, which would look up a credential.
  classifiableDiff: vi.fn(() => ({ diff: '', fingerprint: '', worktreeRoot: '', skipped: true })),
}));
vi.mock('../src/agent/facets/store.js', async (original) => ({
  ...(await original<typeof import('../src/agent/facets/store.js')>()),
  loadStoredSession: spies.loadStoredSession,
}));
vi.mock('../src/agent/spine/spine-hook.diff.js', async (original) => ({
  ...(await original<typeof import('../src/agent/spine/spine-hook.diff.js')>()),
  getClassifiableDiff: spies.classifiableDiff,
}));

import { sweepFileCheckpoints } from '../src/agent/file-checkpoint/retention.js';
import { createMessageJournal } from '../src/agent/journal/index.js';
import { createManifest } from '../src/agent/manifest/write.js';
import { injectEpisodeRecall } from '../src/agent/memory/memory-loader.js';
import { MemoryStore } from '../src/agent/memory/memory-store.js';
import { createPreexistingLedgerHook } from '../src/agent/preexisting-ledger/session-end-hook.js';
import { LedgerLifecycle } from '../src/agent/session/ledger-lifecycle.js';
import { sweepSessionSidecars } from '../src/agent/session-sidecar-sweep.js';
import { createSpineSessionEndHook } from '../src/agent/spine/spine-hook.js';
import { createDefaultTraceWriter } from '../src/agent/trace/factory.js';
import { runReceiptSessionEndHook, writeRunReceipt } from '../src/agent/trace/receipt.js';
import type { AgentConfig } from '../src/agent/types/config-types.js';
import { sweepWitnessTree } from '../src/agent/witness-sweep.js';
import { appendBuiltinTasks } from '../src/cli/commands/daemon-builtin-tasks.js';
import { getReceiptsDir, getSessionLedgerPath } from '../src/paths.js';
import { env } from '../src/config/env.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'afk-off-switches-'));
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_STATE_DIR', undefined);
  spies.loadStoredSession.mockClear();
  spies.classifiableDiff.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const end = { event: 'SessionEnd' as const, sessionId: 'sess' };

function traceFile(): string {
  const dir = join(home, 'witness', 'run');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'trace.jsonl');
  writeFileSync(file, `${JSON.stringify({
    ts: '2026-01-01T00:00:00.000Z', kind: 'session_sealed', payload: { status: 'succeeded' },
  })}\n`);
  return file;
}

/** Name of the switch, and whether the thing it switches off still happened. */
const SWITCHES: Array<[string, () => boolean | Promise<boolean>]> = [
  ['AFK_TRACE_DISABLED', () => createDefaultTraceWriter() !== null],
  ['AFK_MESSAGE_JOURNAL_DISABLED', async () => {
    const journal = createMessageJournal({ getSessionId: () => 'sess' });
    journal.append(0, { role: 'user', content: [{ type: 'text', text: 'hello' }] });
    await journal.close();
    return existsSync(join(dirname(getSessionLedgerPath('sess')), 'journal.jsonl'));
  }],
  ['AFK_SESSION_LEDGER_DISABLED', async () => {
    const ledger = new LedgerLifecycle();
    ledger.initialize({ cwd: home });
    ledger.ensure({
      depth: undefined, parentSessionId: undefined, sessionId: 'sess', fallbackModel: 'sonnet',
      tracePath: undefined, getMetadata: () => ({}),
    });
    ledger.recordUser('hello');
    await ledger.seal('close');
    return existsSync(getSessionLedgerPath('sess'));
  }],
  ['AFK_RUN_RECEIPT_DISABLED', async () => {
    await runReceiptSessionEndHook({ ...end, tracePath: traceFile() });
    return existsSync(join(getReceiptsDir(), 'run.json'));
  }],
  ['AFK_RUN_RECEIPT_TEXT_DISABLED', async () => {
    const journal = createMessageJournal({ getSessionId: () => 'sess' });
    journal.append(0, { role: 'user', content: [{ type: 'text', text: 'private prompt text' }] });
    await journal.close();
    await writeRunReceipt({ tracePath: traceFile(), sessionId: 'sess', reason: 'close' });
    return readFileSync(join(getReceiptsDir(), 'run.json'), 'utf8').includes('private prompt text');
  }],
  ['AFK_PREEXISTING_LEDGER_DISABLE', async () => {
    await createPreexistingLedgerHook()(end);
    return spies.loadStoredSession.mock.calls.length > 0;
  }],
  ['AFK_DISABLE_SPINE_UPDATE', async () => {
    await createSpineSessionEndHook({ repoRoot: home })(end);
    return spies.classifiableDiff.mock.calls.length > 0;
  }],
  ['AFK_WAVE_MANIFEST_DISABLED', () =>
    createManifest({ source: 'agent', parentSessionId: 'sess', traceLabel: null, units: [] }) !== undefined],
  ['AFK_NO_EPISODE_RECALL', () => {
    vi.stubEnv('AFK_EPISODE_RECALL', '1');
    const store = new MemoryStore(join(home, 'memory'));
    try {
      const search = vi.spyOn(store, 'getEpisodes');
      injectEpisodeRecall({ model: 'sonnet' } as AgentConfig, undefined, home, store);
      return search.mock.calls.length > 0;
    } finally {
      store.close();
    }
  }],
  ['AFK_FILE_CHECKPOINT_RETENTION_DISABLE', async () => !(await sweepFileCheckpoints({ root: home, force: true })).skipped],
  ['AFK_WITNESS_RETENTION_DISABLE', async () => !(await sweepWitnessTree({ root: home, force: true })).skipped],
  ['AFK_SESSION_RETENTION_DISABLE', async () => !(await sweepSessionSidecars({ root: home, force: true })).skipped],
  ['AFK_WORKTREE_PRUNE_DISABLE', () => appendBuiltinTasks([], {}, env).worktreePruneEnabled],
  ['AFK_TOOL_HEALTH_DISABLE', () => appendBuiltinTasks([], {}, env).toolHealthEnabled],
];

describe.each(SWITCHES)('%s', (name, stillHappens) => {
  it.each(['1', 'true', 'yes', 'on', 'TRUE', ' Yes '])('turns off for %j', async (value) => {
    vi.stubEnv(name, value);
    expect(await stillHappens()).toBe(false);
  });

  it.each([undefined, '', '0', 'false', 'no', 'off', 'maybe'])('stays on for %j', async (value) => {
    vi.stubEnv(name, value);
    expect(await stillHappens()).toBe(true);
  });
});
