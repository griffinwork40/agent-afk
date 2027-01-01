/**
 * Auto-resume retry (#6080): a wake held back by a non-empty prompt must fire
 * once the prompt empties. Drives the real loop, InputSurface and compositor.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTraceWriter } from '../../../agent/trace/writer.js';
import type { ProcessJobRegistry } from '../../../agent/shell-jobs/process-jobs.js';
import { InputCore } from '../../input-core.js';
import { InputSurface } from '../../input/input-surface.js';
import type { FooterSubsystems } from './footer-subsystems.js';
import { runInputLoop } from './loop-iteration.js';
import { ProcessJobNotifier } from './process-job-notifier.js';
import type { InteractiveCtx } from './shared.js';

const turn = vi.hoisted(() => vi.fn());
vi.mock('./loop-iteration.turn-run.js', () => ({ runOneTurn: turn }));
vi.mock('./loop-iteration.drain.js', () => ({ drainLoopNotifications: vi.fn() }));
vi.mock('./loop-iteration.first-turn.js', () => ({ runFirstTurnHookIfNeeded: vi.fn() }));
vi.mock('./loop-iteration.hooks.js', () => ({
  dispatchUserPromptSubmit: async () => ({ shouldContinue: false }),
  queueTurnHookContext: () => undefined,
}));
vi.mock('./version-notice.js', () => ({ createVersionNotice: () => () => undefined }));
vi.mock('../../slash/plugin-skills.js', () => ({
  autoRegisterPluginPassthroughs: vi.fn(), getPluginShadowingNoticeLines: () => [],
  setInitBarrier: vi.fn(),
}));
vi.mock('./loop-iteration.slash-branch.js', () => ({
  handleSlashCommand: async (text: string) => ({ action: text === '/exit' ? 'exit' : 'continue' }),
  runPluginPreflight: vi.fn(),
}));

const PEER = '<peer-context/>\n\n';
type WakeSource = 'process' | 'peer';

function source() {
  return {
    pending: '', onInjectable: null as (() => void) | null,
    hasPendingInjections() { return this.pending !== ''; },
    drainInjections() { const out = this.pending; this.pending = ''; return out; },
    peekEnvelopes() { return []; },
    consumeEnvelopes() { return ''; },
  };
}

const surfaces: InputSurface[] = [];
afterEach(async () => {
  turn.mockReset();
  await Promise.all(surfaces.splice(0).map((s) => s.dispose()));
});

async function harness() {
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
  const history = { back: () => null, forward: () => null, resetRecall() {}, inRecall: false };
  const onCancel = vi.fn();
  const surface = new InputSurface({ rl: {} as never, history });
  surfaces.push(surface);
  await surface.armCompositor({
    promptFn: () => 'afk › ', onCancel, stdout: stdout as never, stdin: stdin as never,
  });
  const compositor = surface.getCompositor()!;

  // Each readLine() call arms synchronously, so its return marks the prompt live.
  const waiters: Array<() => void> = [];
  const realReadLine = surface.readLine.bind(surface);
  vi.spyOn(surface, 'readLine').mockImplementation((opts) => {
    const read = realReadLine(opts);
    waiters.splice(0).forEach((resolve) => resolve());
    return read;
  });
  const nextPrompt = () => new Promise<void>((resolve) => { waiters.push(resolve); });

  const key = (name: string, extra: object = {}) => stdin.emit('keypress', undefined, { name, ...extra });
  const type = (text: string) => {
    for (const ch of text) stdin.emit('keypress', ch, { name: ch, sequence: ch });
  };
  const submit = (text: string) => { type(text); key('return'); };

  const registry = Object.assign(new EventEmitter(), { get: () => undefined });
  const processJobs = new ProcessJobNotifier(registry as unknown as ProcessJobRegistry);
  const peer = source();
  const settle = (from: WakeSource) => {
    if (from === 'peer') { peer.pending += PEER; peer.onInjectable?.(); return; }
    registry.emit('settled', {
      id: 'proc-1', command: 'true', status: 'completed', exitCode: 0, startedAt: 0, endedAt: 1000,
      bytes: 0, logPath: 'proc-1.log',
    });
  };

  const trace = new InMemoryTraceWriter();
  const suppressed = () => trace.events.flatMap((e) =>
    e.kind === 'session_phase' && e.payload.phase === 'auto_resume_suppressed' ? [e.payload.metadata] : []);
  const ctx = {
    options: { maxTurns: '10' }, stats: { permissionMode: 'bypassPermissions' }, traceWriter: trace,
    session: { current: {
      waitForInitialization: async () => ({}), takePendingPlanExitSeed: async () => undefined,
      setBeforeNextRound: vi.fn(),
    } },
    contextSampler: { refresh: async () => {} },
    replRenderer: { writeLine: vi.fn() }, statusLine: { rearm: vi.fn(), repaint: vi.fn() },
  } as unknown as InteractiveCtx;

  const prompts: string[] = [];
  /** Default turn: record the prompt, then queue `/exit` so the loop ends. */
  turn.mockImplementation(async (text: string) => {
    prompts.push(text);
    compositor.setInputMode('streaming');
    submit('/exit');
    compositor.setInputMode('idle');
  });
  const run = () => runInputLoop(ctx, {} as never, {} as never, vi.fn(), surface, vi.fn(), {
    peerNotifier: peer, bgResultNotifier: source(), shellPassthrough: source(),
    processJobNotifier: processJobs,
  } as unknown as FooterSubsystems, { push: vi.fn() } as never);
  return {
    run, surface, compositor, key, type, submit, settle, nextPrompt, prompts, suppressed, trace, onCancel,
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

const marker = { process: '<background-process-result', peer: '<peer-context/>' } as const;

const emptyings: Array<[string, (h: Harness) => void]> = [
  ['Backspace', (h) => { for (let i = 0; i < 5; i++) h.key('backspace'); }],
  ['Ctrl+U', (h) => { h.key('u', { ctrl: true }); }],
  ['Ctrl+W', (h) => { h.key('w', { ctrl: true }); }],
  ['an $EDITOR handoff that returns nothing', (h) => { h.compositor.applyEdit(InputCore.seed('')); }],
];

describe.each<WakeSource>(['process', 'peer'])('auto-resume held by a draft (%s wake)', (from) => {
  it.each(emptyings)('fires exactly once when the draft is cleared by %s', async (_name, empty) => {
    const h = await harness();
    const armed = h.nextPrompt();
    const done = h.run();
    await armed;
    h.type('draft');
    h.settle(from);
    expect(h.surface.isAwaitingInput()).toBe(true);
    expect(h.compositor.getBuffer().text).toBe('draft');

    empty(h);
    expect(h.surface.isAwaitingInput()).toBe(false);
    await done;
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain(marker[from]);
    expect(h.prompts[0]).toContain('[auto-resume]');
    expect(h.prompts[0]).not.toContain('draft');
  });

  it('stays held while any draft text remains, and Ctrl+C does not release it', async () => {
    const h = await harness();
    const armed = h.nextPrompt();
    const done = h.run();
    await armed;
    h.type('draft');
    h.settle(from);
    for (let i = 0; i < 4; i++) h.key('backspace');
    h.key('c', { ctrl: true });
    expect(h.onCancel).toHaveBeenCalledTimes(1);
    expect(h.surface.isAwaitingInput()).toBe(true);
    expect(h.compositor.getBuffer().text).toBe('d');

    h.key('backspace');
    await done;
    expect(h.prompts).toHaveLength(1);
  });

  it('delivers with the draft when the user submits it instead, without a second wake', async () => {
    const h = await harness();
    const armed = h.nextPrompt();
    const done = h.run();
    await armed;
    h.type('draft');
    h.settle(from);
    h.key('return');
    await done;
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain(marker[from]);
    expect(h.prompts[0]).toMatch(/draft$/);
    expect(h.prompts[0]).not.toContain('[auto-resume]');
  });

  it('fires at the next prompt when the draft was a slash command that runs no turn', async () => {
    const h = await harness();
    const armed = h.nextPrompt();
    const done = h.run();
    await armed;
    h.type('/noop');
    h.settle(from);
    h.key('return');
    await done;
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('[auto-resume]');
  });
});

it('retries a wake that landed mid-turn and was then held by a type-ahead draft', async () => {
  const h = await harness();
  const first = h.nextPrompt();
  const done = h.run();
  await first;
  turn.mockImplementationOnce(async (text: string) => {
    h.prompts.push(text);
    h.compositor.setInputMode('streaming');
    h.settle('peer');
    h.type('typed ahead');
    h.compositor.setInputMode('idle');
  });
  const second = h.nextPrompt();
  h.submit('go');
  await second;
  expect(h.surface.isAwaitingInput()).toBe(true);
  expect(h.suppressed()).toEqual([{ reason: 'draft', sources: 'peer' }]);
  h.key('u', { ctrl: true });
  await done;
  expect(h.prompts).toHaveLength(2);
  expect(h.prompts[1]).toContain(marker.peer);
});

it('keeps text typed right after the draft was cleared as an unsubmitted draft', async () => {
  const h = await harness();
  const armed = h.nextPrompt();
  const done = h.run();
  await armed;
  h.type('old');
  h.settle('process');
  h.key('u', { ctrl: true });
  h.type('new');
  let draftDuringTurn: string | undefined;
  turn.mockImplementation(async (text: string) => {
    h.prompts.push(text);
    h.compositor.setInputMode('streaming');
    draftDuringTurn = h.compositor.getBuffer().text;
    h.key('u', { ctrl: true });
    h.submit('/exit');
    h.compositor.setInputMode('idle');
  });
  await done;
  expect(draftDuringTurn).toBe('new');
  expect(h.prompts).toHaveLength(1);
  expect(h.prompts[0]).not.toContain('new');
});

it('fires when a reserved queued message is consumed out of band while the prompt is idle', async () => {
  const h = await harness();
  h.compositor.setInputMode('streaming');
  h.submit('queued');
  const snapshot = h.compositor.peekQueuedText()!;
  h.compositor.reserveQueued(snapshot);
  const armed = h.nextPrompt();
  const done = h.run();
  await armed;
  h.settle('process');
  expect(h.surface.isAwaitingInput()).toBe(true);

  h.compositor.dropQueued(snapshot);
  await done;
  expect(h.prompts).toHaveLength(1);
  expect(h.prompts[0]).toContain(marker.process);
  expect(h.suppressed()).toEqual([{ reason: 'queued_submission', sources: 'background' }]);
});

it.each(['settle', 'clear'] as const)('does not cancel a mid-turn question on %s', async (when) => {
  const h = await harness();
  turn.mockImplementation(async (text: string) => {
    h.prompts.push(text);
    h.compositor.setInputMode('streaming');
    if (h.prompts.length === 1) {
      // A turn asking the user something borrows the same readLine().
      const answer = h.surface.readLine({ promptFn: () => 'Continue? [y/N] ' });
      if (when === 'clear') h.type('n');
      h.settle('process');
      if (when === 'clear') h.key('backspace');
      expect(h.surface.isAwaitingInput()).toBe(true);
      h.submit('y');
      expect((await answer).text).toBe('y');
    } else {
      h.compositor.setInputMode('streaming');
      h.submit('/exit');
    }
    h.compositor.setInputMode('idle');
  });
  const armed = h.nextPrompt();
  const done = h.run();
  await armed;
  h.submit('go');
  await done;
  expect(h.prompts).toHaveLength(2);
  expect(h.prompts[1]).toContain('[auto-resume]');
});

it('records one witness event per held wake, with no prompt content', async () => {
  const h = await harness();
  const armed = h.nextPrompt();
  const done = h.run();
  await armed;
  h.type('secret');
  h.settle('process');
  h.settle('process');
  h.type(' plans');
  h.key('backspace');
  expect(h.suppressed()).toEqual([{ reason: 'draft', sources: 'background' }]);
  // A different source joining the held wake is a new fact worth recording.
  h.settle('peer');
  h.key('u', { ctrl: true });
  await done;
  expect(h.suppressed()).toEqual([
    { reason: 'draft', sources: 'background' },
    { reason: 'draft', sources: 'background,peer' },
  ]);
  expect(JSON.stringify(h.trace.events)).not.toMatch(/secret|plans/);
  expect(h.prompts).toHaveLength(1);
});

it('records nothing when the wake is not held', async () => {
  const h = await harness();
  const armed = h.nextPrompt();
  const done = h.run();
  await armed;
  h.settle('process');
  await done;
  expect(h.prompts).toHaveLength(1);
  expect(h.suppressed()).toEqual([]);
});
