/**
 * Durable per-session event ledger glue, extracted from {@link AgentSession}.
 *
 * Owns the lazy lifecycle around a {@link SessionLedgerWriter}: create-on-first-
 * use (once the provider has issued a session id), pass-through record calls,
 * and an idempotent terminal seal. The session delegates to a single instance
 * held for its whole lifetime — {@link LedgerLifecycle.seal} resets the internal
 * writer + attempt latch so the same instance is reused cleanly across a
 * `reset()` (`/clear`) cycle, matching the original in-class behavior.
 *
 * @module agent/session/ledger-lifecycle
 */

import { env } from '../../config/env.js';
import { isExplicitlyEnabled } from '../../config/env-helpers.js';
import { sessionLabelFromTracePath } from '../../paths.js';
import { SessionLedgerWriter } from '../session-ledger.js';
import type { OutputEvent } from '../types.js';
import type { ElicitationRequest } from '../types/sdk-types.js';
import { captureGitHead, writeSessionMeta, type GitHeadSnapshot } from './session-meta.js';

/**
 * Inputs for {@link LedgerLifecycle.ensure}. `getMetadata` is a lazy accessor so
 * session metadata is read only when a writer is actually created — never on the
 * per-turn no-op path once the attempt latch is set.
 */
export interface LedgerEnsureContext {
  /** Subagent-fork markers — either being set gates the ledger off. */
  depth: number | undefined;
  parentSessionId: string | undefined;
  /** Provider-issued session id; absent until `session.init` drained. */
  sessionId: string | undefined;
  /** Fallback model id (`String(config.model)`) when metadata carries none. */
  fallbackModel: string;
  /** The witness trace path, if tracing is wired (for the id→label bridge). */
  tracePath: string | undefined;
  /** Lazy metadata read — invoked only when the writer is created. */
  getMetadata: () => { model?: string; cwd?: string };
  /** Stable credential/auth source id (see SessionMeta.credentialSource). */
  credentialSource?: string | undefined;
}

export class LedgerLifecycle {
  private writer: SessionLedgerWriter | null = null;
  /** Set true once ledger creation has been attempted (success or not). */
  private initAttempted = false;
  private start: { cwd: string; gitHead: GitHeadSnapshot } | undefined;
  /** In-flight session-meta.json write; {@link seal} awaits it (#4959). */
  private metaWrite: Promise<void> | null = null;
  /** The most recent seal; a later seal waits for it. */
  private sealing: Promise<void> | undefined;
  /** Last-chance writer hook; see {@link setBeforeSeal}. */
  private beforeSeal: ((reason: string) => void) | null = null;

  /**
   * Register the one hook that runs synchronously at the start of every
   * {@link seal}, while the writer is still open: the last chance to record
   * into the ledger being sealed. Receives the seal `reason` so the hook can
   * distinguish terminal seals (close, abort) from non-terminal ones (reset /
   * rewind). Must not throw.
   */
  setBeforeSeal(hook: (reason: string) => void): void {
    this.beforeSeal = hook;
  }

  /** Capture before provider initialization or SessionStart hooks can change HEAD. */
  initialize(ctx: { depth?: number; parentSessionId?: string; cwd?: string }): void {
    this.start = undefined;
    if (ctx.depth !== undefined || ctx.parentSessionId !== undefined) return;
    if (isExplicitlyEnabled(env.AFK_SESSION_LEDGER_DISABLED)) return;
    const cwd = ctx.cwd ?? process.cwd();
    this.start = { cwd, gitHead: captureGitHead(cwd) };
  }

  /**
   * Create the ledger writer on first use.
   *
   * Gates (all must pass): top-level session (`depth`/`parentSessionId` unset);
   * `AFK_SESSION_LEDGER_DISABLED` is not on; the provider has issued a
   * session id. One attempt per lifecycle: if the id is unavailable or unsafe
   * the first time, the session runs unledgered — never throws, never retries
   * per-event (the `initAttempted` latch keeps the hot path cheap).
   */
  ensure(ctx: LedgerEnsureContext): void {
    if (this.initAttempted) return;
    this.initAttempted = true;
    if (ctx.depth !== undefined || ctx.parentSessionId !== undefined) return;
    if (isExplicitlyEnabled(env.AFK_SESSION_LEDGER_DISABLED)) return;
    const id = ctx.sessionId;
    if (!id) return;
    const writer = new SessionLedgerWriter(id);
    if (!writer.active) return;
    this.writer = writer;
    const meta = ctx.getMetadata();
    const traceLabel = sessionLabelFromTracePath(ctx.tracePath);
    const model = meta.model ?? ctx.fallbackModel;
    // Invariant: journal meta always carries cwd so receipts and facets can
    // attribute sessions to a directory. Prefer the initialization cwd paired
    // with the git snapshot. Do not set config.cwd at surface sites: undefined
    // marks an UNCONFINED session for tool containment (see _cwd-utils.ts:119-128).
    const effectiveCwd = this.start?.cwd ?? meta.cwd ?? process.cwd();
    writer.record({
      kind: 'meta',
      sessionId: id,
      model,
      cwd: effectiveCwd,
      // Correlate this id-keyed ledger to its witness trace: fresh sessions
      // label the trace dir with a random UUID (not the session id), so the
      // ledger is the durable id→label bridge. `null` when tracing is
      // disabled/unwired, so absence is explicit rather than silent.
      traceLabel,
    });
    // Best-effort identity sidecar (#4429). Not awaited here so session startup
    // is never blocked by it, but seal() awaits it: a close that resolved while
    // this tmp+rename was still in flight let the session dir change after
    // close (#4959). writeSessionMeta never rejects.
    this.metaWrite = writeSessionMeta({
      v: 1,
      sessionId: id,
      model,
      cwd: effectiveCwd,
      traceLabel,
      // Persist the initialization baseline, never recapture on the first turn.
      // No snapshot means initialization did not opt into git tracking.
      gitHead: this.start?.gitHead,
      ...(ctx.credentialSource !== undefined ? { credentialSource: ctx.credentialSource } : {}),
    });
  }

  /** Record the outbound user message summary. No-op when unledgered. */
  recordUser(text: string, input?: string): void {
    this.writer?.recordUser(text, input);
  }

  /** Record a transformed provider output event. No-op when unledgered. */
  recordEvent(event: OutputEvent): void {
    this.writer?.recordEvent(event);
  }

  /**
   * Append an AFK remote-control `elicitation` record. No-op when the session
   * is unledgered (subagent, ledger disabled, or no provider session id yet).
   */
  recordElicitation(reqId: string, request: ElicitationRequest): void {
    this.writer?.record({ kind: 'elicitation', reqId, request });
  }

  /**
   * Seal the ledger with a terminal record and flush. Idempotent. Resets the
   * internal writer + attempt latch so the instance is reusable after a
   * `reset()` cycle. Callers on the close/reset paths await the returned
   * promise; the abort path fire-and-forgets it.
   *
   * Invariant: resolves only after the session-meta.json sidecar write has
   * settled, so nothing writes into `sessions/<id>/` after close (#4959).
   */
  async seal(reason: string): Promise<void> {
    this.beforeSeal?.(reason);
    const writer = this.writer;
    const metaWrite = this.metaWrite;
    this.metaWrite = null;
    if (writer) {
      this.writer = null;
      this.initAttempted = false;
    }
    // Chain onto any earlier seal still in flight (the abort path does not
    // await its seal), so a later close() still waits for those writes.
    const settled = Promise.all([this.sealing, writer?.close(reason), metaWrite]).then(() => undefined);
    this.sealing = settled;
    await settled;
  }
}
