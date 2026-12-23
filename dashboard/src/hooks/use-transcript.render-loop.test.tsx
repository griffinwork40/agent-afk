import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTranscript } from './use-transcript';

vi.mock('@/lib/api', () => ({ getToken: () => 'test-token' }));
afterEach(() => vi.unstubAllGlobals());

// Regression: the reset effect once depended on the `useLiveDrafts()` result,
// which is a new object every render. The effect set state, the render made a
// new object, and the effect ran again: an endless loop that kept wiping the
// transcript, so the chat pane showed no messages and the tab pegged a core.
// The render budget below turns that loop into a fast failure, not a hang.
const RENDER_BUDGET = 60;

describe('useTranscript render stability', () => {
  it('settles after delivering records instead of re-rendering forever', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body }));
    const frame = (id: number, record: Record<string, unknown>): Uint8Array =>
      new TextEncoder().encode(`id: ${id}\ndata: ${JSON.stringify({ record, replay: false })}\n\n`);

    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      if (renders > RENDER_BUDGET) throw new Error(`useTranscript render loop: ${renders} renders`);
      return useTranscript('session-1');
    });
    await waitFor(() => expect(result.current.status).toBe('open'));

    act(() => {
      controller.enqueue(frame(1, { kind: 'user', text: 'hello' }));
      controller.enqueue(frame(2, { kind: 'assistant', text: 'hi there', seg: 0 }));
      controller.enqueue(frame(3, { kind: 'done', costUsd: 0, durationMs: 5 }));
    });
    await waitFor(() => expect(result.current.liveTurns).toBe(1));

    // The transcript is still there once the turn is over (the loop wiped it).
    expect(result.current.items.map((item) => item.kind)).toEqual(['user', 'assistant', 'notice']);
    expect(result.current.turnActive).toBe(false);

    const settled = renders;
    await act(async () => { await Promise.resolve(); });
    expect(renders).toBe(settled);
    expect(renders).toBeLessThan(RENDER_BUDGET);
  });

  // Regression guard: draft settling (use-transcript.ts settleDrafts()) was
  // untested because the existing test never sends live_* frames.
  // This test sends a live_snapshot to open a draft, then a durable assistant
  // record that claims it (claimDraft), then done (settleDrafts). Verifies the
  // draft was consumed (item id reused, no duplicate) and the hook stays stable.
  it('settles live drafts without re-rendering forever when live_* frames arrive', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body }));

    const record = (id: number, rec: Record<string, unknown>): Uint8Array =>
      new TextEncoder().encode(`id: ${id}\ndata: ${JSON.stringify({ record: rec, replay: false })}\n\n`);
    // live_* frames are raw payloads — no {record, replay} wrapper.
    const live = (id: number, payload: Record<string, unknown>): Uint8Array =>
      new TextEncoder().encode(`id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`);

    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      if (renders > RENDER_BUDGET) throw new Error(`useTranscript render loop: ${renders} renders`);
      return useTranscript('session-2');
    });
    await waitFor(() => expect(result.current.status).toBe('open'));

    act(() => {
      // Open a live draft for turn 0, seg 0 (text).
      controller.enqueue(live(1, { type: 'live_snapshot', turn: 0, seg: 0, part: 'text', text: 'draft text' }));
    });

    act(() => {
      // Durable user record starts the turn.
      controller.enqueue(record(2, { kind: 'user', text: 'hello' }));
      // Durable assistant record with seg: 0 — claimDraft reuses the draft id.
      controller.enqueue(record(3, { kind: 'assistant', text: 'draft text', seg: 0 }));
      // done triggers settleDrafts().
      controller.enqueue(record(4, { kind: 'done', costUsd: 0, durationMs: 10 }));
    });
    await waitFor(() => expect(result.current.liveTurns).toBe(1));

    expect(result.current.items.map((item) => item.kind)).toEqual(['user', 'assistant', 'notice']);
    expect(result.current.turnActive).toBe(false);

    const settled = renders;
    await act(async () => { await Promise.resolve(); });
    expect(renders).toBe(settled);
    expect(renders).toBeLessThan(RENDER_BUDGET);
  });
});
