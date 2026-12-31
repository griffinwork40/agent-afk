import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { env } from '../../../config/env.js';
import * as paths from '../../../paths.js';
import type { ModelProvider } from '../../provider.js';
import { SubagentManager, type SubagentHandle } from '../../subagent.js';
import { workspacePreflight, type WorkspacePreflight } from '../../workspace-preflight.js';
import { createChildSkillExecutorFactory, createStubParentSession, type ChildProviderFactoryArgs } from '../nesting.js';
import type { SkillExecutor } from '../skill-executor.js';
import { executePluginSkill } from './fork-dispatch.js';
import { GROUND_STATE_UNVERIFIED_HEADER } from './fork-result.js';
import { observeShipFork } from './ship-preflight-shadow.js';
import { waitFor } from '../../../__test-utils__/wait-for.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof fsp>();
  return { ...real, mkdir: vi.fn(real.mkdir) };
});
vi.mock('../../workspace-preflight.js', () => ({ workspacePreflight: vi.fn() }));
vi.mock('../../routing-telemetry.js', () => ({ appendRoutingDecision: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../auth/credential-resolver.js', () => ({
  resolveCredentialForModel: () => 'k', loadAnthropicCredential: () => 'k', loadOpenAICredential: () => undefined,
}));

const shipId = 'skill-ship-123-1';
const groundingId = 'skill-ground-state-124-1';
const signal = new AbortController().signal;
const call = { name: 'skill', id: 'private-id', input: {}, signal };
let dir: string;
const probe = vi.mocked(workspacePreflight);
const sample = {
  mode: 'local', verdict: 'BLOCK', reasons: ['dirty'], workspace: { branch: 'private-topic' },
  unrelatedPaths: ['private-path'], defaultBranch: 'private-main',
} as WorkspacePreflight;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'private-shadow-'));
  vi.spyOn(paths, 'getAgentFrameworkDir').mockReturnValue(dir);
  vi.spyOn(env, 'VITEST', 'get').mockReturnValue(undefined);
  vi.spyOn(env, 'NODE_ENV', 'get').mockReturnValue(undefined);
  probe.mockReset().mockResolvedValue(sample);
  vi.mocked(fsp.mkdir).mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function rows() {
  return readFileSync(join(dir, 'ship-preflight-shadow.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

function context(sessionId = shipId, skillDispatchName = 'ship') {
  return { currentCwd: dir, ctx: {
    parentSession: { ...createStubParentSession(signal), sessionId }, skillDispatchName,
    defaultSubagentModel: 'sonnet', resolveApiKeyForModel: () => 'k',
  } };
}

function fakeHandle(id: string, runToResult: () => Promise<unknown>) {
  return { id, runToResult, teardown: vi.fn().mockResolvedValue(undefined) } as unknown as SubagentHandle;
}

function ground() {
  return executePluginSkill(context(), 'ground-state', 'private-body', dir, 'private-args', call, true);
}

it('joins a real nested skill factory and lazy journal backfill without waiting for the local sample', async () => {
  let child: SkillExecutor | undefined;
  const factory = (args: ChildProviderFactoryArgs) => {
    child = args.childSkillExecutor;
    return {} as ModelProvider;
  };
  let release!: (value: WorkspacePreflight) => void;
  probe.mockReturnValue(new Promise(resolve => { release = resolve; }));
  const runGround = vi.fn(async () => ({
    status: 'succeeded', message: { content: 'private-brief' }, stopReason: 'private-stop',
    trace: { usage: { inputTokens: 1, billing: {
      provider: 'private-provider', uncachedInput: 50, cacheRead: 20, cacheWrite: 2, output: 10,
    } } },
  }));
  const nested = fakeHandle(groundingId, runGround);
  const ship = fakeHandle(shipId, async () => {
    // Use the real executor's internals so the child sees the live journal parent.
    const internals = child!['internals']();
    const brief = await executePluginSkill(internals, 'ground-state', 'private-body', dir, 'private-args', call, true);
    expect(brief).toEqual({ content: `${GROUND_STATE_UNVERIFIED_HEADER}\n\nprivate-brief` });
    return { status: 'succeeded', message: { content: 'private-blocker' }, trace: { usage: { outputTokens: 8 } } };
  });
  const fork = vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValueOnce(ship).mockResolvedValueOnce(nested);
  const result = await executePluginSkill({ currentCwd: dir, ctx: {
    parentSession: createStubParentSession(signal), defaultSubagentModel: 'sonnet', maxDepth: 3,
    childProviderFactory: factory, childSkillExecutorFactory: createChildSkillExecutorFactory('sonnet', 'k', factory),
  } }, 'ship', 'private-body', dir, undefined, call);
  expect(result).toEqual({ content: 'private-blocker' });
  expect(fork).toHaveBeenCalledTimes(2);
  expect(runGround).toHaveBeenCalledWith(expect.stringMatching(/^You are now executing the ground-state skill\..*\n\nSkill arguments:\nprivate-args$/));
  expect(nested.teardown).toHaveBeenCalledOnce();
  expect(ship.teardown).toHaveBeenCalledOnce();
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(probe.mock.calls).toEqual([[{ cwd: dir, mode: 'local' }]]);
  release(sample);
  await waitFor(() => expect(rows()).toHaveLength(3));
  const events = rows();
  expect(JSON.stringify(events)).not.toContain('private');
  for (const row of events) expect(row).toMatchObject({ version: 1, shipId, durationMs: expect.any(Number), startedAt: expect.any(String) });
  expect(events.find(r => r.event === 'ship')).toMatchObject({
    lifecycle: 'succeeded', shipOutcome: 'unknown', tokens: { scope: 'latest-turn', input: null, output: 8 },
  });
  expect(events.find(r => r.event === 'ground-state')).toMatchObject({
    groundingId, lifecycle: 'succeeded', groundingDecision: 'unknown',
    tokens: { scope: 'billing', uncachedInput: 50, cacheRead: 20, cacheWrite: 2, output: 10 },
  });
  expect(events.find(r => r.event === 'preflight')).toMatchObject({
    groundingId, mode: 'local', verdict: 'BLOCK', reasons: ['dirty'], discrepancy: 'unknown',
  });
});

it('ignores standalone, unrelated, inherited, malformed and namespaced dispatches', () => {
  const h = fakeHandle(groundingId, vi.fn());
  for (const ctx of [context('root'), context(shipId, 'other'), context('skill-ship-extra-123-1'), context('worker-123-1')]) {
    expect(observeShipFork(ctx, 'ground-state', h)).toBeUndefined();
  }
  expect(observeShipFork(context(), 'user:ground-state', h)).toBeUndefined();
  expect(observeShipFork(context(), 'ground-state', fakeHandle('private-id', vi.fn()))).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
});

it('preserves run errors and teardown when the local probe also rejects', async () => {
  probe.mockRejectedValue(new Error('private-git-error'));
  const h = fakeHandle(groundingId, async () => { throw new Error('private-child-error'); });
  vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue(h);
  expect(await ground()).toEqual({ content: 'Plugin skill execution error: private-child-error', isError: true });
  expect(h.teardown).toHaveBeenCalledOnce();
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(rows()).toContainEqual(expect.objectContaining({ lifecycle: 'threw', tokens: null }));
  expect(rows()).toContainEqual(expect.objectContaining({ verdict: 'unknown', reasons: ['observer-error'] }));
  expect(JSON.stringify(rows())).not.toContain('private');
});

it('never serializes unexpected reasons or partial output and distinguishes cancellation', async () => {
  probe.mockResolvedValue({ ...sample, reasons: ['private-secret'] } as unknown as WorkspacePreflight);
  const h = fakeHandle(groundingId, async () => ({ status: 'cancelled', partialOutput: 'private-partial' }));
  vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue(h);
  expect((await ground()).content).toContain('private-partial');
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(rows()).toContainEqual(expect.objectContaining({ verdict: 'unknown', reasons: ['invalid-sample'] }));
  expect(rows()).toContainEqual(expect.objectContaining({ lifecycle: 'cancelled', groundingDecision: 'unknown' }));
  expect(JSON.stringify(rows())).not.toContain('private');
});

it('creates agent-framework dir with mode 0o700', async () => {
  const mkdirSpy = vi.mocked(fsp.mkdir);
  const h = fakeHandle(groundingId, async () => ({ status: 'succeeded', message: { content: 'ok' } }));
  vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue(h);
  expect(await ground()).toEqual({ content: `${GROUND_STATE_UNVERIFIED_HEADER}\n\nok` });
  await waitFor(() => expect(mkdirSpy).toHaveBeenCalled());
  expect(mkdirSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ recursive: true, mode: 0o700 }));
});

it('contains telemetry path failures without touching the skill response', async () => {
  const sink = vi.mocked(paths.getAgentFrameworkDir).mockImplementation(() => { throw new Error('no storage'); });
  const h = fakeHandle(groundingId, async () => ({ status: 'succeeded', message: { content: 'ok' } }));
  vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue(h);
  expect(await ground()).toEqual({ content: `${GROUND_STATE_UNVERIFIED_HEADER}\n\nok` });
  await waitFor(() => expect(sink.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(h.teardown).toHaveBeenCalledOnce();
});

// R1.6 — PASS sample: localSummary PASS branch must produce verdict:'PASS', reasons:[]
it('records verdict PASS and empty reasons when preflight passes', async () => {
  probe.mockResolvedValue({ ...sample, verdict: 'PASS', reasons: [] } as WorkspacePreflight);
  const h = fakeHandle(groundingId, async () => ({ status: 'succeeded', message: { content: 'ok' } }));
  vi.spyOn(SubagentManager.prototype, 'forkSubagent').mockResolvedValue(h);
  await ground();
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(rows().find(r => r.event === 'preflight')).toMatchObject({ verdict: 'PASS', reasons: [] });
});

// R1.5 — registry fork path: fork-dispatch ids (skill-fork-ground-state-…) admitted by (?:fork-)? regex
it('samples preflight when ground-state dispatched via registry fork id', async () => {
  const forkGroundId = 'skill-fork-ground-state-200-1';
  const h = fakeHandle(forkGroundId, async () => ({ status: 'succeeded', message: { content: 'ok' } }));
  const obs = observeShipFork(context(), 'ground-state', h);
  expect(obs).toBeDefined();
  obs!({ status: 'succeeded', message: { content: 'ok' } } as Parameters<NonNullable<typeof obs>>[0]);
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(rows().find(r => r.event === 'preflight')).toMatchObject({ verdict: 'BLOCK', reasons: ['dirty'] });
  expect(rows().find(r => r.event === 'ground-state')).toMatchObject({ groundingId: forkGroundId });
});

// R1.4 — cwd fallback: when handle.session?.cwd and currentCwd are both absent, process.cwd() is used
it('falls back to process.cwd() for the preflight sample when no cwd is available', async () => {
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/private-fallback-cwd');
  const noCwdCtx: Parameters<typeof observeShipFork>[0] = {
    currentCwd: undefined as unknown as string,
    ctx: {
      parentSession: { ...createStubParentSession(signal), sessionId: shipId }, skillDispatchName: 'ship',
      defaultSubagentModel: 'sonnet', resolveApiKeyForModel: () => 'k',
    } as Parameters<typeof observeShipFork>[0]['ctx'],
  };
  const h = fakeHandle(groundingId, vi.fn());
  const obs = observeShipFork(noCwdCtx, 'ground-state', h);
  expect(obs).toBeDefined();
  await waitFor(() => expect(probe).toHaveBeenCalledWith({ cwd: '/private-fallback-cwd', mode: 'local' }));
  cwdSpy.mockRestore();
});
