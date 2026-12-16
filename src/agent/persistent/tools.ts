/**
 * Persistent-mode tools: `clock_curr_time`, `clock_sleep`, `send_user_message`,
 * `persistent_done`. Handlers close over the session's {@link PersistentModeState}
 * (like `exit_plan_mode` closes over `PlanExitControls`), are registered
 * RESIDENT on top-level sessions, and are advertised only while the mode is on
 * (see {@link filterPersistentTools}); a call while off returns an error.
 *
 * @module agent/persistent/tools
 */

import type { AnthropicToolDef, ToolHandler, ToolResult } from '../tools/types.js';
import { isUserWaiting, yieldNotice } from '../tools/user-yield.js';
import { sleepWithAbort } from '../providers/shared/sleep-with-abort.js';
import type { PersistentModeState } from './state.js';

export const CLOCK_CURR_TIME_TOOL = 'clock_curr_time';
export const CLOCK_SLEEP_TOOL = 'clock_sleep';
export const SEND_USER_MESSAGE_TOOL = 'send_user_message';
export const PERSISTENT_DONE_TOOL = 'persistent_done';
export const PERSISTENT_TOOL_NAMES: readonly string[] = [
  CLOCK_CURR_TIME_TOOL, CLOCK_SLEEP_TOOL, SEND_USER_MESSAGE_TOOL, PERSISTENT_DONE_TOOL,
];
/** 55 min keeps the 1h Anthropic prompt cache warm across a sleep. */
export const CLOCK_SLEEP_MAX_MS = 55 * 60_000;
export const CLOCK_SLEEP_POLL_MS = 500;

export const persistentToolSchemas: readonly AnthropicToolDef[] = [
  {
    name: CLOCK_CURR_TIME_TOOL, category: 'read', concurrencySafe: true,
    description: 'Persistent mode: return the current time, the turn deadline, and milliseconds remaining.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: CLOCK_SLEEP_TOOL, category: 'shell', concurrencySafe: false,
    description: 'Persistent mode: wait without ending your turn (e.g. for CI or a deploy). Max 55 minutes and never past the deadline. Returns early if the user sends a message or the turn is interrupted.',
    input_schema: {
      type: 'object',
      properties: { duration_ms: { type: 'integer', minimum: 1, description: 'How long to wait, in milliseconds.' } },
      required: ['duration_ms'],
    },
  },
  {
    name: SEND_USER_MESSAGE_TOOL, category: 'other', concurrencySafe: false,
    description: 'Persistent mode: show a progress update or answer to the user right now without ending your turn.',
    input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: PERSISTENT_DONE_TOOL, category: 'other', concurrencySafe: false,
    description: 'Persistent mode: record that you are finished (complete) or need the user (blocked). Call it, then give your final answer.',
    input_schema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['complete', 'blocked'] }, summary: { type: 'string' } },
      required: ['status', 'summary'],
    },
  },
];

const PERSISTENT_SET = new Set(PERSISTENT_TOOL_NAMES);
export function isPersistentTool(name: string): boolean { return PERSISTENT_SET.has(name); }

/** Drop the persistent tools from an advertised list unless the mode is on. Order preserved. */
export function filterPersistentTools<T>(tools: T[], nameOf: (t: T) => string, state: PersistentModeState | undefined): T[] {
  if (state?.isOn() === true) return tools;
  return tools.filter((t) => !PERSISTENT_SET.has(nameOf(t)));
}

const err = (content: string): ToolResult => ({ content, isError: true });
const OFF = 'Persistent mode is off; this tool is unavailable.';
const json = (v: unknown): ToolResult => ({ content: JSON.stringify(v) });

function field(input: unknown, key: string): unknown {
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>)[key] : undefined;
}

export function createPersistentHandlers(state: PersistentModeState, now: () => number = Date.now): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();
  handlers.set(CLOCK_CURR_TIME_TOOL, async () => {
    if (!state.isOn()) return err(OFF);
    const t = now();
    const turn = state.turn();
    return json({
      now: new Date(t).toISOString(),
      deadline: turn ? new Date(turn.deadlineMs).toISOString() : null,
      remaining_ms: turn ? Math.max(0, turn.deadlineMs - t) : null,
    });
  });
  handlers.set(CLOCK_SLEEP_TOOL, (input, signal, ctx) => clockSleep(state, now, input, signal, ctx?.userAttention));
  handlers.set(SEND_USER_MESSAGE_TOOL, async (input) => {
    if (!state.isOn()) return err(OFF);
    const text = field(input, 'text');
    if (typeof text !== 'string' || text.trim() === '') return err('"text" must be a non-empty string');
    const sink = state.getMessageSink();
    if (sink === undefined) return err('send_user_message is not available on this surface; the message was NOT shown.');
    sink(text);
    return { content: 'Message shown to the user. Keep working.' };
  });
  handlers.set(PERSISTENT_DONE_TOOL, async (input) => {
    if (!state.isOn()) return err(OFF);
    const status = field(input, 'status');
    const summary = field(input, 'summary');
    if (status !== 'complete' && status !== 'blocked') return err('"status" must be "complete" or "blocked"');
    state.markDone(status, typeof summary === 'string' ? summary : '');
    return { content: `Recorded persistent_done (${status}). Now give your final answer and end your turn.` };
  });
  return handlers;
}

async function clockSleep(
  state: PersistentModeState,
  now: () => number,
  input: unknown,
  signal: AbortSignal,
  attention: Parameters<typeof isUserWaiting>[0],
): Promise<ToolResult> {
  if (!state.isOn()) return err(OFF);
  const raw = field(input, 'duration_ms');
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) return err('"duration_ms" must be a positive integer');
  const start = now();
  const turn = state.turn();
  const remaining = turn ? turn.deadlineMs - start : CLOCK_SLEEP_MAX_MS;
  if (remaining <= 0) return err('The persistent-mode deadline has passed; no time left to sleep.');
  const target = Math.min(raw, CLOCK_SLEEP_MAX_MS, remaining);
  let reason: 'completed' | 'user_message' | 'aborted' = 'completed';
  for (;;) {
    if (signal.aborted) { reason = 'aborted'; break; }
    if (isUserWaiting(attention)) { reason = 'user_message'; break; }
    const left = target - (now() - start);
    if (left <= 0) break;
    await sleepWithAbort(Math.min(CLOCK_SLEEP_POLL_MS, left), signal);
  }
  const elapsed = now() - start;
  const base = { requested_ms: raw, slept_ms: elapsed, clamped_to_ms: target, reason };
  if (reason === 'user_message') return json({ ...base, note: yieldNotice('You can sleep again afterward.') });
  if (reason === 'aborted') return { ...json(base), isError: true };
  return json(base);
}
