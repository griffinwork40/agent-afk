/**
 * Session-scoped persistent-mode state (`/persistent`).
 *
 * Invariant: one instance per TOP-LEVEL `AgentSession`, created in its
 * constructor and stored on `AgentConfig.persistentMode` the same way
 * `planExitControls` is (only when `parentSessionId === undefined`). Child
 * configs are built field-by-field (`buildBaseChildConfig`), never by
 * spreading the parent config, so forks never inherit it. The mode starts OFF
 * and only `/persistent on` turns it on; no env var or config default can.
 *
 * @module agent/persistent/state
 */

import { env } from '../../config/env.js';

export type PersistentDoneStatus = 'complete' | 'blocked';
export type PersistentOutcome = PersistentDoneStatus | 'deadline' | 'continuation_cap' | 'budget' | 'cost_unavailable' | 'context_pressure' | 'interrupted';

/** Per-user-turn bookkeeping, reset by {@link PersistentModeState.beginTurn}. */
export interface PersistentTurn {
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  continuations: number;
  outcome?: PersistentOutcome;
  done?: { status: PersistentDoneStatus; summary: string };
  /** Set once the end-of-turn notice (incomplete / blocked) has been shown. */
  notified?: boolean;
}

const HOUR_MS = 3_600_000;

function readPositive(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function persistentMaxMs(): number { return readPositive(env.AFK_PERSISTENT_MAX_HOURS, 24) * HOUR_MS; }
export function persistentDefaultMs(): number {
  return Math.min(readPositive(env.AFK_PERSISTENT_DEFAULT_HOURS, 4) * HOUR_MS, persistentMaxMs());
}
export function persistentMaxContinuations(): number {
  const raw = env.AFK_PERSISTENT_MAX_CONTINUATIONS;
  if (raw === undefined || raw.trim() === '') return 50;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 50;
}
export function persistentMaxUsd(): number { return readPositive(env.AFK_PERSISTENT_MAX_USD, 25); }

/** Parse `30m`, `4h`, `1h30m`, `90s`, or a bare number of hours. Undefined when invalid. */
export function parsePersistentDuration(text: string): number | undefined {
  const t = text.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) * HOUR_MS;
  const re = /(\d+(?:\.\d+)?)(h|m|s)/g;
  let total = 0;
  let consumed = '';
  for (let m = re.exec(t); m !== null; m = re.exec(t)) {
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * HOUR_MS : m[2] === 'm' ? n * 60_000 : n * 1000;
    consumed += m[0];
  }
  return consumed.length > 0 && consumed === t && total > 0 ? total : undefined;
}

/** Format a millisecond span as `4h`, `1h30m`, or `45m`. */
export function formatPersistentSpan(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h${m}m`;
}

export class PersistentModeState {
  private on = false;
  private duration = persistentDefaultMs();
  private turnState: PersistentTurn | undefined;
  private lastOutcomeValue: PersistentOutcome | undefined;
  private messageSink: ((text: string) => void) | undefined;

  /** @param eligible false on surfaces where v1 refuses to enable the mode. */
  constructor(readonly eligible: boolean) {}

  isOn(): boolean { return this.on; }
  durationMs(): number { return this.duration; }
  turn(): PersistentTurn | undefined { return this.turnState; }
  lastOutcome(): PersistentOutcome | undefined { return this.lastOutcomeValue; }

  /** Turn the mode on (clamped to the max). Returns the effective duration. */
  enable(durationMs: number = persistentDefaultMs()): number {
    this.duration = Math.min(Math.max(durationMs, 60_000), persistentMaxMs());
    this.on = true;
    return this.duration;
  }

  disable(): void { this.on = false; this.turnState = undefined; }

  /** Called at every user-turn start. Fresh deadline + counters while on. */
  beginTurn(nowMs: number = Date.now()): PersistentTurn | undefined {
    this.turnState = this.on ? { startedAtMs: nowMs, deadlineMs: nowMs + this.duration, continuations: 0 } : undefined;
    return this.turnState;
  }

  /** A late settlement must not clear a newer turn or reuse an earlier result. */
  settleTurn(owner: PersistentTurn, interrupted: boolean): void {
    if (this.turnState !== owner) return;
    this.lastOutcomeValue = interrupted ? 'interrupted' : owner.outcome;
    this.turnState = undefined;
  }

  /** True while the mode is on AND the current turn has a deadline. */
  isActiveTurn(): boolean { return this.on && this.turnState !== undefined; }

  markDone(status: PersistentDoneStatus, summary: string): void {
    if (this.turnState) this.turnState.done = { status, summary };
    this.recordOutcome(status);
  }

  recordOutcome(outcome: PersistentOutcome): void {
    if (this.turnState) this.turnState.outcome = outcome;
    this.lastOutcomeValue = outcome;
  }

  /** Surface callback for `send_user_message` (REPL wires compositor commitAbove). */
  setMessageSink(fn: ((text: string) => void) | undefined): void { this.messageSink = fn; }
  getMessageSink(): ((text: string) => void) | undefined { return this.messageSink; }
}

/** v1 eligibility: top-level, interactive, REPL-class surface only. */
export function isPersistentEligibleConfig(config: {
  parentSessionId?: string | undefined;
  isNonInteractive?: boolean | undefined;
  surface?: string | undefined;
  depth?: number | undefined;
}): boolean {
  if (config.parentSessionId !== undefined) return false;
  if ((config.depth ?? 0) > 0) return false;
  if (config.isNonInteractive === true) return false;
  const s = config.surface;
  return s === undefined || s === 'cli' || s === 'repl';
}
