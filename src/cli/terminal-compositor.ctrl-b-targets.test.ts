/**
 * Ctrl+B end-to-end through the REAL TerminalCompositor key dispatch.
 *
 * Regression: the compositor used to keep a once-per-turn `backgrounded`
 * guard, so a second Ctrl+B in the same turn never reached the per-turn
 * handler — with an agent and a Compose DAG both live, the Compose DAG could
 * not be moved until the next turn, and a press made while nothing was
 * eligible burned the turn's only press. Each streaming press is now
 * forwarded; the handler (foreground resolver) picks one target per press.
 *
 * The handler is wired through a mutable ref exactly like InputSurface does,
 * and uses real detach tokens so Bash exclusion is checked against the
 * registry the dispatcher actually uses.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TerminalCompositor } from './terminal-compositor.js';
import { __resetStdinClaimForTests } from './input/stdin-claim.js';
import { makeMockStdout, makeMockStdin } from './terminal-compositor.test-helpers.js';
import type { MockStdout, MockStdin } from './terminal-compositor.test-helpers.js';
import { DetachableToolRegistry } from '../agent/tools/detach-registry.js';
import { applyBashDetach } from '../agent/tools/detach-bash.js';
import { applyComposeDetach } from '../agent/tools/detach-compose.js';
import { makeHandleBackgroundKey } from './commands/interactive/turn-handler.bg-promotion.js';
import type { TurnHandles } from './commands/interactive/shared.js';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

/** Fake agent source with the executor's claim-once trigger semantics. */
function agents(ids: string[]) {
  const live = new Set(ids);
  const fired: string[] = [];
  const promoteForeground = vi.fn(async (id: string) => {
    if (!live.has(id) || fired.includes(id)) return null;
    fired.push(id);
    return { jobId: `bg-${id}`, label: id };
  });
  return {
    fired,
    promoteForeground,
    add: (id: string) => { ids.push(id); live.add(id); },
    listPromotableForeground: () => ids.filter((id) => live.has(id) && !fired.includes(id)),
  };
}

describe('Ctrl+B through the real compositor → foreground-target handler', () => {
  let stdout: MockStdout;
  let stdin: MockStdin;

  beforeEach(() => {
    stdout = makeMockStdout();
    stdin = makeMockStdin();
    __resetStdinClaimForTests();
  });

  async function setup(h: Partial<TurnHandles>) {
    let bgRef: (() => void) | null = null;
    const presses = vi.fn();
    const c = new TerminalCompositor({
      stdout,
      stdin,
      onCancel: vi.fn(),
      // Mirrors InputSurface: stable closure dereferencing a mutable ref.
      onBackground: () => { presses(); bgRef?.(); },
    });
    await c.arm();
    c.setInputMode('streaming');
    const lines: string[] = [];
    bgRef = makeHandleBackgroundKey({
      h: h as TurnHandles,
      borrowedCompositor: c,
      completionWriter: { fn: (l: string) => { lines.push(strip(l)); }, idleFn: () => undefined },
    });
    const ctrlB = async (): Promise<void> => {
      stdin.emit('keypress', undefined, { name: 'b', ctrl: true });
      await tick();
    };
    return { c, lines, presses, ctrlB };
  }

  it('same turn: 1st press backgrounds the agent, 2nd detaches Compose, Bash stays untouched', async () => {
    const reg = new DetachableToolRegistry();
    const bashDetach = vi.fn();
    const bash = applyBashDetach(reg, 'bash-1', 'sleep 300', bashDetach);
    const composeDetach = vi.fn();
    applyComposeDetach(reg, 'compose-1', ['n1', 'n2'], composeDetach);
    const a = agents(['sub-1']);
    const { c, lines, presses, ctrlB } = await setup({ detachRegistry: reg, subagentControl: a } as unknown as Partial<TurnHandles>);

    await ctrlB();
    expect(a.fired).toEqual(['sub-1']);
    expect(composeDetach).not.toHaveBeenCalled();
    expect(lines.some((l) => l.includes('backgrounded as bg-sub-1'))).toBe(true);

    await ctrlB(); // same turn — must reach the handler
    expect(composeDetach).toHaveBeenCalledTimes(1);
    expect(lines.some((l) => l.includes('compose detached'))).toBe(true);

    await ctrlB(); // nothing eligible left → no-op
    expect(presses).toHaveBeenCalledTimes(3);
    expect(a.promoteForeground).toHaveBeenCalledTimes(1);
    expect(composeDetach).toHaveBeenCalledTimes(1);
    expect(bash.detachSignal.aborted).toBe(false);
    expect(bashDetach).not.toHaveBeenCalled();
    expect(reg.listRunningOfKind('bash')).toEqual(['bash-1']);
    expect(reg.listRunningOfKind('compose')).toEqual([]);
    expect(c.getBuffer().text).toBe('');
  });

  it('same turn: a press with nothing eligible does not block a later press once a target appears', async () => {
    const reg = new DetachableToolRegistry();
    const bashDetach = vi.fn();
    const bash = applyBashDetach(reg, 'bash-1', 'sleep 300', bashDetach);
    const a = agents([]);
    const { lines, ctrlB } = await setup({ detachRegistry: reg, subagentControl: a } as unknown as Partial<TurnHandles>);

    await ctrlB(); // Bash-only: ineligible → no-op
    expect(a.promoteForeground).not.toHaveBeenCalled();
    expect(bash.detachSignal.aborted).toBe(false);
    expect(lines).toEqual([]);

    a.add('sub-late'); // an agent dispatch starts later in the same turn
    await ctrlB();
    expect(a.fired).toEqual(['sub-late']);
    expect(lines.some((l) => l.includes('backgrounded as bg-sub-late'))).toBe(true);
    expect(bashDetach).not.toHaveBeenCalled();
  });

  it('idle press never reaches the handler', async () => {
    const reg = new DetachableToolRegistry();
    const composeDetach = vi.fn();
    applyComposeDetach(reg, 'compose-1', ['n1'], composeDetach);
    const { c, presses, ctrlB } = await setup({ detachRegistry: reg });
    c.setInputMode('idle');
    await ctrlB();
    expect(presses).not.toHaveBeenCalled();
    expect(composeDetach).not.toHaveBeenCalled();
  });
});
