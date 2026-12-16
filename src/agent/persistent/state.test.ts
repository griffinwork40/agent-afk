import { describe, expect, it } from 'vitest';
import {
  PersistentModeState,
  formatPersistentSpan,
  isPersistentEligibleConfig,
  parsePersistentDuration,
  persistentDefaultMs,
  persistentMaxMs,
} from './state.js';
import { buildPersistentPromptBlock } from './prompt.js';
import { attachPersistentMode, filterTurnTools } from './wiring.js';
import { buildBaseChildConfig } from '../tools/subagent/child-config.helpers.js';
import type { AgentConfig } from '../types/config-types.js';

const H = 3_600_000;

describe('persistent state', () => {
  it('parses durations', () => {
    expect(parsePersistentDuration('30m')).toBe(30 * 60_000);
    expect(parsePersistentDuration('4h')).toBe(4 * H);
    expect(parsePersistentDuration('1h30m')).toBe(1.5 * H);
    expect(parsePersistentDuration('2')).toBe(2 * H);
    expect(parsePersistentDuration('abc')).toBeUndefined();
    expect(parsePersistentDuration('4hx')).toBeUndefined();
    expect(formatPersistentSpan(90 * 60_000)).toBe('1h30m');
  });

  it('starts off, defaults to 4h, clamps to the 24h max', () => {
    const s = new PersistentModeState(true);
    expect(s.isOn()).toBe(false);
    expect(persistentDefaultMs()).toBe(4 * H);
    expect(s.enable(100 * H)).toBe(persistentMaxMs());
    expect(persistentMaxMs()).toBe(24 * H);
  });

  it('beginTurn sets a fresh deadline only while on', () => {
    const s = new PersistentModeState(true);
    s.beginTurn(1000);
    expect(s.turn()).toBeUndefined();
    s.enable(H);
    s.beginTurn(1000);
    expect(s.turn()).toMatchObject({ startedAtMs: 1000, deadlineMs: 1000 + H, continuations: 0 });
    s.markDone('complete', 'ok');
    expect(s.turn()?.done?.status).toBe('complete');
    s.beginTurn(5000);
    expect(s.turn()?.done).toBeUndefined();
    s.disable();
    expect(s.turn()).toBeUndefined();
  });

  it('eligibility: REPL top-level only', () => {
    expect(isPersistentEligibleConfig({ surface: 'cli' })).toBe(true);
    expect(isPersistentEligibleConfig({ surface: 'cli', isNonInteractive: true })).toBe(false);
    expect(isPersistentEligibleConfig({ surface: 'daemon' })).toBe(false);
    expect(isPersistentEligibleConfig({ surface: 'telegram' })).toBe(false);
    expect(isPersistentEligibleConfig({ surface: 'web' })).toBe(false);
    expect(isPersistentEligibleConfig({ surface: 'cli', parentSessionId: 'p' })).toBe(false);
    expect(isPersistentEligibleConfig({ surface: 'cli', depth: 1 })).toBe(false);
  });
});

describe('persistent prompt block', () => {
  it('is absent while off and carries only the fixed deadline while on', () => {
    const s = new PersistentModeState(true);
    expect(buildPersistentPromptBlock(undefined)).toBeNull();
    expect(buildPersistentPromptBlock(s)).toBeNull();
    s.enable(H);
    s.beginTurn(Date.UTC(2026, 0, 1));
    const block = buildPersistentPromptBlock(s)!;
    expect(block).toContain('Persistent-mode deadline: 2026-01-01T01:00:00.000Z.');
    expect(block).toContain('persistent_done');
    expect(block).toContain('clock_sleep');
    expect(block).toContain('send_user_message');
    // Stable across calls within the turn (no ticking "now").
    expect(buildPersistentPromptBlock(s)).toBe(block);
  });
});

describe('persistent tool gating', () => {
  const tools = ['read_file', 'exit_plan_mode', 'clock_curr_time', 'clock_sleep', 'send_user_message', 'persistent_done'];
  it('hides persistent tools while off and keeps order while on', () => {
    const s = new PersistentModeState(true);
    expect(filterTurnTools(tools, (t) => t, 'default', s)).toEqual(['read_file']);
    expect(filterTurnTools(tools, (t) => t, 'plan', undefined)).toEqual(['read_file', 'exit_plan_mode']);
    s.enable();
    expect(filterTurnTools(tools, (t) => t, 'default', s)).toEqual(['read_file', ...tools.slice(2)]);
  });
});

describe('forks do not inherit persistent mode', () => {
  it('attachPersistentMode only attaches to top-level configs', () => {
    const top = attachPersistentMode({ model: 'm', surface: 'cli' } as AgentConfig);
    expect(top.persistentMode).toBeInstanceOf(PersistentModeState);
    expect(top.persistentMode?.isOn()).toBe(false);
    const child = attachPersistentMode({ model: 'm', parentSessionId: 'p' } as AgentConfig);
    expect(child.persistentMode).toBeUndefined();
  });

  it('a subagent child config built from an ON parent has no persistent state', () => {
    const parent = attachPersistentMode({ model: 'm', surface: 'cli' } as AgentConfig);
    parent.persistentMode!.enable(H);
    const child = buildBaseChildConfig(
      {}, undefined, parent as never, 'm', false, undefined, 10, 10, 0, 3,
    );
    expect(child.persistentMode).toBeUndefined();
    // And attaching for the fork (which carries parentSessionId) stays off.
    expect(attachPersistentMode({ ...child, parentSessionId: 'p' }).persistentMode).toBeUndefined();
  });
});
