import { describe, expect, it, vi } from 'vitest';
import { PersistentModeState } from './state.js';
import { CLOCK_SLEEP_MAX_MS, createPersistentHandlers, persistentToolSchemas } from './tools.js';
import { categorizeTool } from '../tool-category.js';

const H = 3_600_000;

function onState(nowMs = 0, durationMs = H): PersistentModeState {
  const s = new PersistentModeState(true);
  s.enable(durationMs);
  s.beginTurn(nowMs);
  return s;
}

describe('persistent tool schemas', () => {
  it('names match the Anthropic pattern and categories are set', () => {
    for (const t of persistentToolSchemas) {
      expect(t.name).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect(t.category).toBeDefined();
    }
    expect(categorizeTool('clock_curr_time')).toBe('read');
    expect(categorizeTool('clock_sleep')).toBe(categorizeTool('wait_for'));
    expect(categorizeTool('send_user_message')).toBe('other');
    expect(categorizeTool('persistent_done')).toBe('other');
  });
});

describe('persistent tool handlers', () => {
  const signal = new AbortController().signal;

  it('refuse while the mode is off', async () => {
    const h = createPersistentHandlers(new PersistentModeState(true));
    for (const name of ['clock_curr_time', 'clock_sleep', 'send_user_message', 'persistent_done']) {
      const r = await h.get(name)!({ duration_ms: 1, text: 'x', status: 'complete', summary: '' }, signal);
      expect(r.isError).toBe(true);
    }
  });

  it('clock_curr_time reports now, deadline and remaining', async () => {
    const h = createPersistentHandlers(onState(0), () => 1000);
    const r = JSON.parse((await h.get('clock_curr_time')!({}, signal)).content as string);
    expect(r).toEqual({ now: new Date(1000).toISOString(), deadline: new Date(H).toISOString(), remaining_ms: H - 1000 });
  });

  it('send_user_message errors without a sink and shows text with one', async () => {
    const s = onState();
    const h = createPersistentHandlers(s);
    const none = await h.get('send_user_message')!({ text: 'hi' }, signal);
    expect(none.isError).toBe(true);
    const sink = vi.fn();
    s.setMessageSink(sink);
    const ok = await h.get('send_user_message')!({ text: 'hi' }, signal);
    expect(ok.isError).toBeFalsy();
    expect(sink).toHaveBeenCalledWith('hi');
  });

  it('persistent_done records status and validates input', async () => {
    const s = onState();
    const h = createPersistentHandlers(s);
    expect((await h.get('persistent_done')!({ status: 'nope', summary: '' }, signal)).isError).toBe(true);
    await h.get('persistent_done')!({ status: 'blocked', summary: 'need creds' }, signal);
    expect(s.turn()?.done).toEqual({ status: 'blocked', summary: 'need creds' });
    expect(s.lastOutcome()).toBe('blocked');
  });

  it('clock_sleep clamps to 55 min and to the time left before the deadline', async () => {
    let t = 0;
    const now = () => t;
    const s = onState(0, 2 * H);
    const h = createPersistentHandlers(s, now);
    // An aborted signal stops immediately, but the clamp is still reported.
    const ac = new AbortController(); ac.abort();
    const r1 = JSON.parse((await h.get('clock_sleep')!({ duration_ms: 10 * H }, ac.signal)).content as string);
    expect(r1.clamped_to_ms).toBe(CLOCK_SLEEP_MAX_MS);
    expect(r1.reason).toBe('aborted');
    t = 2 * H - 5000;
    const r2 = JSON.parse((await h.get('clock_sleep')!({ duration_ms: 60_000 }, ac.signal)).content as string);
    expect(r2.clamped_to_ms).toBe(5000);
    t = 2 * H + 1;
    expect((await h.get('clock_sleep')!({ duration_ms: 1000 }, ac.signal)).isError).toBe(true);
    expect((await h.get('clock_sleep')!({ duration_ms: 0 }, ac.signal)).isError).toBe(true);
  });

  it('clock_sleep returns early on a queued user message', async () => {
    const h = createPersistentHandlers(onState(Date.now()));
    let waiting = false;
    setTimeout(() => { waiting = true; }, 50);
    const started = Date.now();
    const r = await h.get('clock_sleep')!({ duration_ms: 60_000 }, signal, {
      userAttention: { hasPendingUserMessage: () => waiting },
    });
    expect(Date.now() - started).toBeLessThan(5000);
    const body = JSON.parse(r.content as string);
    expect(body.reason).toBe('user_message');
    expect(body.note).toContain('End your turn');
  });

  it('clock_sleep stops when the signal aborts mid-sleep', async () => {
    const h = createPersistentHandlers(onState(Date.now()));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const r = await h.get('clock_sleep')!({ duration_ms: 60_000 }, ac.signal);
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content as string).reason).toBe('aborted');
  });

  it('clock_sleep completes a short sleep', async () => {
    const h = createPersistentHandlers(onState(Date.now()));
    const r = JSON.parse((await h.get('clock_sleep')!({ duration_ms: 20 }, signal)).content as string);
    expect(r.reason).toBe('completed');
    expect(r.slept_ms).toBeGreaterThanOrEqual(15);
  });
});
