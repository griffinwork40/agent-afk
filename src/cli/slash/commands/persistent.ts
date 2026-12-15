/**
 * `/persistent [on [duration]|off|status]` — keep working on one request for
 * hours (see `agent/persistent/`). Per session, starts off, survives `/clear`
 * (the state lives on the session config, which reset preserves). v1 can only
 * be turned ON in the interactive REPL; `status` works on every surface.
 *
 * @module cli/slash/commands/persistent
 */

import { sanitizeForDisplay } from '../../../utils/terminal-sanitize.js';
import { sanitizeTerminalText } from '../../_lib/sanitize.js';
import { palette } from '../../palette.js';
import type { SlashCommand, SlashContext } from '../types.js';
import {
  formatPersistentSpan,
  parsePersistentDuration,
  persistentMaxContinuations,
  persistentMaxMs,
  persistentMaxUsd,
  type PersistentModeState,
} from '../../../agent/persistent/state.js';

export const PERSISTENT_INELIGIBLE_MESSAGE = 'Persistent mode is available in the interactive REPL only (v1).';

export type PersistentArgs =
  | { verb: 'status' }
  | { verb: 'off' }
  | { verb: 'on'; durationMs?: number }
  | { verb: 'error'; message: string };

/** Pure parse of the argument string. */
export function parsePersistentArgs(args: string): PersistentArgs {
  const [verb = '', dur, ...rest] = args.trim().split(/\s+/).filter((s) => s.length > 0);
  if (verb === '' || verb === 'status') return { verb: 'status' };
  if (verb === 'off') return { verb: 'off' };
  if (verb !== 'on') return { verb: 'error', message: 'Usage: /persistent [on [duration]|off|status]' };
  if (rest.length > 0) return { verb: 'error', message: 'Usage: /persistent on [duration]  (e.g. 30m, 4h)' };
  if (dur === undefined) return { verb: 'on' };
  const ms = parsePersistentDuration(dur);
  return ms === undefined ? { verb: 'error', message: `Invalid duration "${dur}". Try 30m, 4h, or 24h.` } : { verb: 'on', durationMs: ms };
}

/** Status lines for `/persistent status` (pure; `now` injected for tests). */
export function persistentStatusLines(state: PersistentModeState | undefined, now: number = Date.now()): string[] {
  if (state === undefined) return ['Persistent mode: unavailable in this session.'];
  const lines = [`Persistent mode: ${state.isOn() ? 'on' : 'off'}  ·  duration ${formatPersistentSpan(state.durationMs())}`];
  const turn = state.turn();
  if (state.isOn() && turn !== undefined) {
    const left = turn.deadlineMs - now;
    lines.push(`  deadline ${new Date(turn.deadlineMs).toISOString()} (${left > 0 ? `${formatPersistentSpan(left)} left` : 'passed'})`);
    lines.push(`  continuations this turn: ${turn.continuations}${turn.done ? `  ·  done: ${turn.done.status}` : ''}`);
  }
  const outcome = state.lastOutcome();
  if (outcome !== undefined) lines.push(`  last outcome: ${outcome}`);
  lines.push(`  caps: ${formatPersistentSpan(persistentMaxMs())} max  ·  ${persistentMaxContinuations()} continuations  ·  $${persistentMaxUsd()} per turn`);
  return lines;
}

function wireSink(ctx: SlashContext, state: PersistentModeState): void {
  state.setMessageSink((text) => {
    // The length-clamped sanitizer leaves bare C0 bytes (e.g. BEL and CR).
    const safe = sanitizeForDisplay(sanitizeTerminalText(text));
    const line = `${palette.brand('∞')} ${safe}`;
    const c = ctx.getCompositor?.();
    if (c) c.commitAbove(line);
    else ctx.out.line(line);
  });
}

export const persistentCmd: SlashCommand = {
  name: '/persistent',
  usage: '/persistent [on [duration]|off|status]',
  summary: 'Keep working on one request until done, blocked, or a deadline',
  hint: 'When a task needs hours of unattended work (waiting on CI, retrying, verifying), /persistent on 4h keeps the model going until it calls persistent_done or the deadline passes.',
  requires: ['sessionControl'],
  async handler(ctx, args) {
    const parsed = parsePersistentArgs(args);
    const state = ctx.session.current?.getPersistentMode();
    if (parsed.verb === 'error') { ctx.out.warn(parsed.message); return 'continue'; }
    if (parsed.verb === 'status') {
      for (const l of persistentStatusLines(state)) ctx.out.line(l);
      return 'continue';
    }
    const replInvocation = ctx.invocation === undefined || ctx.invocation.surface === 'repl';
    if (parsed.verb === 'on' && (state === undefined || !state.eligible || !replInvocation)) {
      ctx.out.warn(PERSISTENT_INELIGIBLE_MESSAGE);
      return 'continue';
    }
    if (state === undefined) { ctx.out.info('Persistent mode is already off.'); return 'continue'; }
    if (parsed.verb === 'off') {
      state.disable();
      ctx.stats.persistentOn = false;
      ctx.out.success('Persistent mode off.');
    } else {
      const ms = state.enable(parsed.durationMs);
      wireSink(ctx, state);
      ctx.stats.persistentOn = true;
      const clamped = parsed.durationMs !== undefined && ms < parsed.durationMs ? ' (clamped to the max)' : '';
      ctx.out.success(`Persistent mode on: ${formatPersistentSpan(ms)} per turn${clamped}. Applies from the next request.`);
    }
    ctx.ui.repaintStatusLine();
    return 'continue';
  },
};
