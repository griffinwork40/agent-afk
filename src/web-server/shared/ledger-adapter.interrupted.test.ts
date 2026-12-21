import { describe, expect, it } from 'vitest';
import { ledgerToItems, interruptedTurnItem, turnOpenAfter } from './ledger-adapter.js';

describe('ledger adapter: a turn cut off by a server stop', () => {
  it('marks a user turn followed by closed with no done as interrupted by the server stop', () => {
    const items = ledgerToItems([{ kind: 'user', text: 'hi' }, { kind: 'assistant', text: 'part' }, { kind: 'closed' }]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'stopped']);
    expect((items[2] as { text: string }).text).toMatch(/server stopped/);
  });

  it('uses "aborted" text when closed reason is "abort" (SIGINT)', () => {
    const items = ledgerToItems([{ kind: 'user', text: 'hi' }, { kind: 'closed', reason: 'abort' }]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'stopped']);
    expect((items[1] as { text: string }).text).toMatch(/aborted/);
    expect((items[1] as { text: string }).text).not.toMatch(/server stopped/);
  });

  it('uses generic "stopped (reason)" text for other non-close reasons', () => {
    const items = ledgerToItems([{ kind: 'user', text: 'hi' }, { kind: 'closed', reason: 'timeout' }]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'stopped']);
    expect((items[1] as { text: string }).text).toMatch(/timeout/);
  });

  it('adds nothing when the turn finished before closed', () => {
    const items = ledgerToItems([{ kind: 'user', text: 'hi' }, { kind: 'done' }, { kind: 'closed' }]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'notice']);
  });

  it('also closes an open turn at a reopened marker (kill -9, then Resume)', () => {
    const items = ledgerToItems([{ kind: 'user', text: 'hi' }, { kind: 'reopened', model: 'haiku' }]);
    expect(items.map((i) => i.kind)).toEqual(['user', 'stopped', 'notice']);
  });

  it('leaves a turn with no terminal and no closed open (still running, or killed outright)', () => {
    expect(ledgerToItems([{ kind: 'user', text: 'hi' }]).map((i) => i.kind)).toEqual(['user']);
    expect(turnOpenAfter({ kind: 'user' }, false)).toBe(true);
    expect(turnOpenAfter({ kind: 'error' }, true)).toBe(false);
    expect(interruptedTurnItem({ kind: 'closed' }, false)).toBeUndefined();
  });
});
