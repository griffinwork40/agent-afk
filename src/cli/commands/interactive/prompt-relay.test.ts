import { describe, expect, it, vi } from 'vitest';
import { PromptRelay } from './prompt-relay.js';
import type { ElicitationHandler } from '../../../agent/elicitation-router.js';
import type { ElicitationRequest, ElicitationResult } from '../../../agent/types/sdk-types.js';
import type { AttachPrompt, AttachPromptEndReason } from '../../../agent/attach/protocol.js';

const REQ: ElicitationRequest = { serverName: 'agent', origin: 'agent', type: 'choice', message: 'red or blue?', choices: ['red', 'blue'] };

/** A terminal handler that settles when told to, or with CANCEL when its signal aborts (like runPicker). */
function terminalHandler(opts: { ignoresSignal?: boolean } = {}) {
  let answer!: (r: ElicitationResult) => void;
  let seenSignal: AbortSignal | undefined;
  const handler: ElicitationHandler = (_req, { signal }) => {
    seenSignal = signal;
    return new Promise<ElicitationResult>((resolve) => {
      answer = resolve;
      if (!opts.ignoresSignal) signal.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true });
    });
  };
  return { handler, answer: (r: ElicitationResult) => answer(r), signal: () => seenSignal };
}

function track(relay: PromptRelay) {
  const prompts: AttachPrompt[] = [];
  const ends: { id: string; by: AttachPromptEndReason }[] = [];
  let resolveBegin!: (p: AttachPrompt) => void;
  let begun = new Promise<AttachPrompt>((r) => { resolveBegin = r; });
  relay.subscribe({
    onPrompt: (p) => { prompts.push(p); resolveBegin(p); },
    onPromptEnd: (id, by) => ends.push({ id, by }),
  });
  return {
    prompts, ends,
    next: async () => { const p = await begun; begun = new Promise((r) => { resolveBegin = r; }); return p; },
  };
}

describe('PromptRelay', () => {
  it('terminal wins: result returned, remote side told by=terminal, late remote answer refused', async () => {
    const relay = new PromptRelay();
    const t = track(relay);
    const term = terminalHandler();
    const pending = relay.wrap(term.handler)(REQ, { signal: new AbortController().signal });
    const prompt = await t.next();
    expect(relay.current()).toEqual(prompt);
    term.answer({ action: 'accept', content: { value: 'red' } });
    await expect(pending).resolves.toEqual({ action: 'accept', content: { value: 'red' } });
    expect(t.ends).toEqual([{ id: prompt.id, by: 'terminal' }]);
    expect(relay.current()).toBeUndefined();
    expect(relay.answer(prompt.id, { action: 'accept', content: { value: 'blue' } })).toEqual({ error: 'unknown_prompt' });
  });

  it('browser wins: terminal signal aborts (picker closes), remote result returned, by=remote', async () => {
    const relay = new PromptRelay();
    const t = track(relay);
    const term = terminalHandler();
    const pending = relay.wrap(term.handler)(REQ, { signal: new AbortController().signal });
    const prompt = await t.next();
    expect(relay.answer(prompt.id, { action: 'accept', content: { value: 'blue' } })).toEqual({ ok: true });
    await expect(pending).resolves.toEqual({ action: 'accept', content: { value: 'blue' } });
    expect(term.signal()?.aborted).toBe(true);
    expect(t.ends).toEqual([{ id: prompt.id, by: 'remote' }]);
    // second tab: same id, now stale
    expect(relay.answer(prompt.id, { action: 'decline' })).toEqual({ error: 'unknown_prompt' });
  });

  it('browser wins over a readLine fallback that ignores the signal: wakeReadLine dismisses it', async () => {
    const term = terminalHandler({ ignoresSignal: true });
    const wake = vi.fn(() => term.answer({ action: 'cancel' }));
    const relay = new PromptRelay({ wakeReadLine: wake });
    const t = track(relay);
    const pending = relay.wrap(term.handler)(REQ, { signal: new AbortController().signal });
    const prompt = await t.next();
    relay.answer(prompt.id, { action: 'accept', content: { choice: 'once' } });
    await expect(pending).resolves.toEqual({ action: 'accept', content: { choice: 'once' } });
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('does not wake readLine when the terminal handler already closed on the signal', async () => {
    const wake = vi.fn();
    const relay = new PromptRelay({ wakeReadLine: wake });
    const t = track(relay);
    const pending = relay.wrap(terminalHandler().handler)(REQ, { signal: new AbortController().signal });
    relay.answer((await t.next()).id, { action: 'accept', content: { value: 'red' } });
    await pending;
    expect(wake).not.toHaveBeenCalled();
  });

  it('turn abort: decline, by=abort, prompt cleared even when the handler ignores its signal', async () => {
    const relay = new PromptRelay({ cleanupWaitMs: 5 });
    const t = track(relay);
    const ac = new AbortController();
    const pending = relay.wrap(terminalHandler({ ignoresSignal: true }).handler)(REQ, { signal: ac.signal });
    const prompt = await t.next();
    ac.abort();
    await expect(pending).resolves.toEqual({ action: 'decline' });
    expect(t.ends).toEqual([{ id: prompt.id, by: 'abort' }]);
    expect(relay.current()).toBeUndefined();
  });

  it('a stale id never answers the next prompt', async () => {
    const relay = new PromptRelay();
    const t = track(relay);
    const first = terminalHandler();
    const p1 = relay.wrap(first.handler)(REQ, { signal: new AbortController().signal });
    const prompt1 = await t.next();
    first.answer({ action: 'accept', content: { value: 'red' } });
    await p1;
    const second = terminalHandler();
    const p2 = relay.wrap(second.handler)(REQ, { signal: new AbortController().signal });
    const prompt2 = await t.next();
    expect(prompt2.id).not.toBe(prompt1.id);
    expect(relay.answer(prompt1.id, { action: 'accept', content: { value: 'blue' } })).toEqual({ error: 'unknown_prompt' });
    expect(relay.current()?.id).toBe(prompt2.id);
    second.answer({ action: 'accept', content: { value: 'red' } });
    await expect(p2).resolves.toEqual({ action: 'accept', content: { value: 'red' } });
  });

  it('records the session id so a swapped-in session can refuse it', async () => {
    const relay = new PromptRelay();
    const t = track(relay);
    const term = terminalHandler();
    const pending = relay.wrap(term.handler)(REQ, { signal: new AbortController().signal, sessionId: 'old' });
    await t.next();
    expect(relay.currentSessionId()).toBe('old');
    term.answer({ action: 'cancel' });
    await pending;
  });

  it('browser and terminal answer in the same tick: browser wins, terminal result ignored', async () => {
    // Both answers land synchronously before any microtask drains.  The browser
    // answer wins because relay.answer() resolves the promise immediately via a
    // stored resolve callback, whereas the terminal path goes through extra
    // promise hops (the wrapped handler's own async plumbing) before it can
    // settle the same promise — so the browser resolve always arrives first.
    const relay = new PromptRelay();
    const t = track(relay);
    const term = terminalHandler();
    const pending = relay.wrap(term.handler)(REQ, { signal: new AbortController().signal });
    const prompt = await t.next();

    // Fire both in the same synchronous block — no await between them.
    relay.answer(prompt.id, { action: 'accept', content: { value: 'browser' } });
    term.answer({ action: 'accept', content: { value: 'terminal' } });

    await expect(pending).resolves.toEqual({ action: 'accept', content: { value: 'browser' } });
    expect(t.ends).toEqual([{ id: prompt.id, by: 'remote' }]);
    expect(relay.current()).toBeUndefined();
  });
});
