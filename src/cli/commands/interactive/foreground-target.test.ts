/**
 * Ctrl+B foreground-target regression suite.
 *
 * Uses REAL detach tokens (`applyBashDetach` / `applyComposeDetach` on a real
 * `DetachableToolRegistry`) so Bash exclusion and Compose targeting are checked
 * against the registry the dispatcher actually uses, plus a fake agent source
 * that models the executor's claim-once promotion triggers.
 *
 * Covers: Bash-only (and explicit-background Bash) exclusion, agent-over-Compose
 * priority, oldest-first same-kind selection, focused ids, stale / completed
 * targets (no sibling fall-through), rapid repeat presses, queued-message
 * safety, and the live progress-banner hint.
 */

import { describe, expect, it, vi } from 'vitest';
import { DetachableToolRegistry } from '../../../agent/tools/detach-registry.js';
import { applyBashDetach } from '../../../agent/tools/detach-bash.js';
import { applyComposeDetach } from '../../../agent/tools/detach-compose.js';
import { foregroundHint, resolveForegroundTarget, type ForegroundAgentSource } from './foreground-target.js';
import { makeHandleBackgroundKey } from './turn-handler.bg-promotion.js';
import { formatProgressBanner } from './progress-banner.js';
import { buildRendererOptions } from './turn-handler.setup.js';
import type { TurnHandles } from './shared.js';
import type { QueuedFlushCompositor } from './queued-flush.js';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

type Note = { readonly text: string; claimed: boolean };

/** Fake agent source with the executor's claim-once trigger semantics. */
function agents(ids: string[], opts: { claimNote?: boolean; adopt?: boolean } = {}) {
  const live = new Set(ids);
  const fired = new Set<string>();
  const promoteForeground = vi.fn(async (id: string, note?: Note) => {
    if (!live.has(id) || fired.has(id)) return null; // stale or already claimed
    fired.add(id);
    if (opts.adopt === false) return null; // cap-hit: stays foreground
    if (note && opts.claimNote !== false) note.claimed = true;
    return { jobId: `bg-${id}`, label: id };
  });
  const src: ForegroundAgentSource & { complete(id: string): void } = {
    listPromotableForeground: () => ids.filter((id) => live.has(id) && !fired.has(id)),
    promoteForeground,
    complete: (id) => { live.delete(id); },
  };
  return { src, promoteForeground };
}

function composeToken(reg: DetachableToolRegistry, id: string) {
  const onDetach = vi.fn();
  const token = applyComposeDetach(reg, id, ['n1', 'n2'], onDetach);
  return { token, onDetach };
}

function bashToken(reg: DetachableToolRegistry, id: string) {
  const onDetach = vi.fn();
  const token = applyBashDetach(reg, id, 'sleep 300', onDetach);
  return { token, onDetach };
}

function press(h: Partial<TurnHandles>, compositor: QueuedFlushCompositor | null = null) {
  const lines: string[] = [];
  const handler = makeHandleBackgroundKey({
    h: h as TurnHandles,
    borrowedCompositor: compositor,
    completionWriter: { fn: (l: string) => { lines.push(l); }, idleFn: () => undefined },
  });
  return { handler, lines };
}

describe('resolveForegroundTarget', () => {
  it('Bash-only: no target, no hint, Ctrl+B does not detach the Bash call', () => {
    const reg = new DetachableToolRegistry();
    const bash = bashToken(reg, 'bash-1');
    const h = { detachRegistry: reg };
    expect(resolveForegroundTarget(h)).toBeUndefined();
    expect(foregroundHint(h)).toBeUndefined();
    const { handler, lines } = press(h);
    handler();
    expect(bash.token.detachSignal.aborted).toBe(false);
    expect(bash.onDetach).not.toHaveBeenCalled();
    expect(reg.listRunning()).toEqual(['bash-1']);
    expect(lines).toEqual([]);
  });

  it('Bash running alongside Compose: only the Compose DAG detaches', () => {
    const reg = new DetachableToolRegistry();
    const bash = bashToken(reg, 'bash-1');
    const compose = composeToken(reg, 'compose-1');
    const { handler, lines } = press({ detachRegistry: reg });
    handler();
    expect(compose.onDetach).toHaveBeenCalledTimes(1);
    expect(bash.token.detachSignal.aborted).toBe(false);
    expect(lines.some((l) => strip(l).includes('compose detached'))).toBe(true);
  });

  it('agent takes priority over an older Compose', async () => {
    const reg = new DetachableToolRegistry();
    const compose = composeToken(reg, 'compose-1');
    const a = agents(['sub-1']);
    const h = { detachRegistry: reg, subagentControl: a.src } as unknown as Partial<TurnHandles>;
    expect(resolveForegroundTarget({ detachRegistry: reg, subagentControl: a.src })).toMatchObject({ id: 'sub-1', kind: 'agent' });
    expect(foregroundHint({ detachRegistry: reg, subagentControl: a.src })).toBe('ctrl+b to background agent');
    const { handler, lines } = press(h);
    handler();
    await tick();
    expect(a.promoteForeground).toHaveBeenCalledWith('sub-1', undefined);
    expect(compose.onDetach).not.toHaveBeenCalled();
    expect(lines.some((l) => strip(l).includes('backgrounded as bg-sub-1'))).toBe(true);
    // Next press now targets the Compose DAG, and the hint follows.
    expect(foregroundHint({ detachRegistry: reg, subagentControl: a.src })).toBe('ctrl+b to background compose');
    handler();
    expect(compose.onDetach).toHaveBeenCalledTimes(1);
  });

  it('same-kind siblings: one press moves only the oldest, then the next', async () => {
    const a = agents(['sub-old', 'sub-new']);
    const { handler } = press({ subagentControl: a.src } as unknown as Partial<TurnHandles>);
    handler();
    await tick();
    expect(a.promoteForeground.mock.calls.map((c) => c[0])).toEqual(['sub-old']);
    handler();
    await tick();
    expect(a.promoteForeground.mock.calls.map((c) => c[0])).toEqual(['sub-old', 'sub-new']);

    const reg = new DetachableToolRegistry();
    const c1 = composeToken(reg, 'compose-1');
    const c2 = composeToken(reg, 'compose-2');
    const p = press({ detachRegistry: reg });
    p.handler();
    expect(c1.onDetach).toHaveBeenCalledTimes(1);
    expect(c2.onDetach).not.toHaveBeenCalled();
    expect(reg.listRunningOfKind('compose')).toEqual(['compose-2']);
  });

  it('focused id wins when eligible, falls back to policy when not', () => {
    const reg = new DetachableToolRegistry();
    composeToken(reg, 'compose-1');
    const a = agents(['sub-1']);
    const src = { detachRegistry: reg, subagentControl: a.src };
    expect(resolveForegroundTarget(src, 'compose-1')).toMatchObject({ id: 'compose-1', kind: 'compose' });
    expect(resolveForegroundTarget(src, 'bash-x')).toMatchObject({ id: 'sub-1', kind: 'agent' });
  });

  it('stale target: completed Compose is skipped without touching siblings', () => {
    const reg = new DetachableToolRegistry();
    const c1 = composeToken(reg, 'compose-1');
    const c2 = composeToken(reg, 'compose-2');
    reg.deregister('compose-1'); // completed normally between resolve and dispatch
    expect(reg.detach('compose-1', 'compose')).toBe(false);
    expect(c1.onDetach).not.toHaveBeenCalled();
    expect(c2.onDetach).not.toHaveBeenCalled();
    // Kind is rechecked at dispatch: a Bash id is never detached as Compose.
    const b = bashToken(reg, 'bash-1');
    expect(reg.detach('bash-1', 'compose')).toBe(false);
    expect(b.token.detachSignal.aborted).toBe(false);
  });

  it('stale agent: completed between resolve and dispatch → no promotion, no sibling, no announcement', async () => {
    const a = agents(['sub-1', 'sub-2']);
    const target = resolveForegroundTarget({ subagentControl: a.src });
    a.src.complete('sub-1');
    expect(await a.src.promoteForeground(target!.id)).toBeNull();
    expect(a.promoteForeground.mock.calls.map((c) => c[0])).toEqual(['sub-1']);
  });

  it('rapid presses: each press claims at most one unit; extra presses are no-ops', async () => {
    const reg = new DetachableToolRegistry();
    const compose = composeToken(reg, 'compose-1');
    const a = agents(['sub-1']);
    const { handler, lines } = press({ detachRegistry: reg, subagentControl: a.src } as unknown as Partial<TurnHandles>);
    handler(); // agent (claimed synchronously by the fake trigger)
    handler(); // compose
    handler(); // nothing left
    handler();
    await tick();
    expect(a.promoteForeground).toHaveBeenCalledTimes(1);
    expect(compose.onDetach).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => strip(l).includes('backgrounded as')).length).toBe(1);
    expect(lines.filter((l) => strip(l).includes('compose detached')).length).toBe(1);
    expect(foregroundHint({ detachRegistry: reg, subagentControl: a.src })).toBeUndefined();
  });

  it('queue safety: queued text is dropped only on a confirmed claim', async () => {
    const mkComp = () => {
      const dropQueued = vi.fn(() => 1);
      const releaseQueued = vi.fn();
      const comp: QueuedFlushCompositor = {
        peekQueuedText: () => ({ text: 'redirect', preview: 'redirect', payloads: [{}] }),
        reserveQueued: vi.fn(),
        releaseQueued,
        dropQueued,
      };
      return { comp, dropQueued, releaseQueued };
    };

    const ok = agents(['sub-1']);
    const c1 = mkComp();
    press({ subagentControl: ok.src } as unknown as Partial<TurnHandles>, c1.comp).handler();
    await tick();
    expect(ok.promoteForeground.mock.calls[0]![1]?.text).toBe('redirect');
    expect(c1.dropQueued).toHaveBeenCalledTimes(1);

    const capped = agents(['sub-1'], { adopt: false });
    const c2 = mkComp();
    press({ subagentControl: capped.src } as unknown as Partial<TurnHandles>, c2.comp).handler();
    await tick();
    expect(c2.dropQueued).not.toHaveBeenCalled();
    expect(c2.releaseQueued).toHaveBeenCalledTimes(1);

    // Compose detach never consumes the queue (no carrier into the turn).
    const reg = new DetachableToolRegistry();
    composeToken(reg, 'compose-1');
    const c3 = mkComp();
    press({ detachRegistry: reg }, c3.comp).handler();
    await tick();
    expect(c3.dropQueued).not.toHaveBeenCalled();
  });
});

describe('progress banner live hint', () => {
  const ev = { taskId: 't', description: 'Working', totalTokens: 0, toolUses: 0, durationMs: 0 };

  it('shows the resolver hint when a target is live', () => {
    const text = strip(formatProgressBanner(ev, Infinity, undefined, false, undefined, 'ctrl+b to background compose').join('\n'));
    expect(text).toContain('esc to interrupt · ctrl+b to background compose');
  });

  it('hides any Ctrl+B hint when nothing is eligible (Bash only)', () => {
    const reg = new DetachableToolRegistry();
    bashToken(reg, 'bash-1');
    const hint = foregroundHint({ detachRegistry: reg });
    const text = strip(formatProgressBanner(ev, Infinity, undefined, false, undefined, hint).join('\n'));
    expect(text).toContain('esc to interrupt');
    expect(text).not.toContain('ctrl+b');
  });
});

describe('real CLI wiring (buildRendererOptions)', () => {
  const base = (h: Partial<TurnHandles>) => buildRendererOptions({
    completionWriter: undefined,
    thinkingUi: 'summary',
    activeSkillName: undefined,
    session: { interrupt: async () => undefined } as never,
    h: h as TurnHandles,
    handleBackgroundKey: () => undefined,
    inputSurface: undefined,
    borrowedCompositor: null,
    turnTtfb: { startedAt: 0, received: true, waitingLineEmitted: false } as never,
  });

  it('Compose-only session (no subagent control) still wires Ctrl+B and the live hint', () => {
    const reg = new DetachableToolRegistry();
    const opts = base({ detachRegistry: reg });
    expect(opts.onBackground).toBeTypeOf('function');
    expect(opts.backgroundHint?.()).toBeUndefined();
    const { token } = composeToken(reg, 'compose-1');
    expect(opts.backgroundHint?.()).toBe('ctrl+b to background compose');
    token.deliver({ toolUseId: 'compose-1', label: 'x', status: 'completed', output: '', exitCode: 0, durationMs: 1 });
    expect(opts.backgroundHint?.()).toBeUndefined();
  });

  it('no seams → no Ctrl+B handler and no hint', () => {
    const opts = base({});
    expect(opts.onBackground).toBeUndefined();
    expect(opts.backgroundHint).toBeUndefined();
  });
});
