/**
 * REPL side of the attach protocol (`agent/attach/protocol.ts`): owns the
 * per-session {@link AttachServer}, tees the session's OutputEvents for every
 * tracked turn, and maps `send` / `interrupt` onto the terminal's own input
 * paths so a browser behaves as a second keyboard.
 *
 * Contract (send): text is committed to the compositor's typed-ahead FIFO
 * (the queue mid-turn Enter uses). When the prompt is idle, flipping the
 * compositor to `'idle'` drains it through the live readLine's `onSubmit`, so
 * slash commands, history, echo and queue display all match typing. Busy, it
 * waits in the same visible queue and drains at the next idle transition.
 *
 * Contract (session identity): one server per session id. {@link ReplAttach.sync}
 * runs before and after every tracked span and on a timer; when the live id
 * differs from the server's, the old server says `bye` and closes BEFORE the
 * new one listens, and the event subscription of a tracked span is bound to
 * the server captured at span start, so no client ever sees another session.
 *
 * Failure policy: everything here is best-effort and debug-logged only.
 *
 * @module cli/commands/interactive/repl-attach
 */

import { unlinkSync } from 'node:fs';
import { env } from '../../../config/env.js';
import { getAttachSocketPath } from '../../../paths.attach.js';
import { patchPresenceFile, patchPresenceFileSync, type PresenceFileInfo } from '../../../agent/awareness/presence.js';
import { AttachServer, type AttachServerHost } from '../../../agent/attach/server.js';
import { onBlockedChange } from '../../../agent/attach/blocked-signal.js';
import type { AttachState, AttachTurnEndReason } from '../../../agent/attach/protocol.js';
import type { OutputEvent } from '../../../agent/types/session-types.js';
import { enqueueSubmission, queuedTexts } from '../../terminal-compositor.queued-access.js';
import { palette } from '../../palette.js';
import { debugLog } from '../../../utils/debug.js';
import type { PromptRelay } from './prompt-relay.js';

/** What the controller needs from the REPL. Structural so tests can fake it. */
export interface ReplAttachDeps {
  getSessionId(): string | undefined;
  getOutputStream(): AsyncIterable<OutputEvent>;
  surface: {
    isAwaitingInput(): boolean;
    getCompositor(): import('../../terminal-compositor.js').TerminalCompositor | null;
  };
  turnState: { turnInFlight: boolean; requestSoftStop?: (() => void) | null };
  writeLine(text: string): void;
  /** Socket path override (tests). */
  socketPathFor?: (sessionId: string) => string;
  /** Mirrors the terminal's pending prompt to clients and accepts their answers. */
  promptRelay?: PromptRelay;
  /** State-poll interval in ms; 0 disables. Default 500. */
  pollMs?: number;
}

export function isReplAttachEnabled(): boolean {
  return env.AFK_REPL_ATTACH !== '0';
}

/** Classify how a tracked span ended from the events it produced. */
export function classifyTurnEnd(events: readonly OutputEvent[], threw: boolean, interrupted = false): AttachTurnEndReason {
  if (threw || events.some((e) => e.type === 'error')) return 'error';
  const done = events.find((e): e is Extract<OutputEvent, { type: 'done' }> => e.type === 'done');
  // No events at all: a local slash command that never reached the model.
  if (done === undefined) return events.length === 0 && !interrupted ? 'done' : 'aborted';
  return done.metadata?.stopReason === 'interrupted' ? 'aborted' : 'done';
}

function clearAttachFields(rec: PresenceFileInfo): void {
  delete rec.attachSocket;
  delete rec.attachToken;
}

export class ReplAttach {
  private server: AttachServer | null = null;
  private inSpan = false;
  private interruptedInSpan = false;
  private blocked = false;
  private disposed = false;
  private syncing: Promise<void> = Promise.resolve();
  private readonly timer: NodeJS.Timeout | undefined;
  private readonly offBlocked: () => void;
  private readonly offPrompt: () => void;
  /** Exit: withdraw the advertised socket + token synchronously, then unlink the socket. */
  private readonly onExit = (): void => {
    const server = this.server;
    if (!server) return;
    patchPresenceFileSync(server.sessionId, clearAttachFields);
    if (process.platform !== 'win32') { try { unlinkSync(server.socketPath); } catch { /* gone */ } }
  };

  constructor(private readonly deps: ReplAttachDeps) {
    this.offBlocked = onBlockedChange((id, blocked) => {
      if (id !== this.server?.sessionId) return;
      this.blocked = blocked;
      this.server.broadcastState();
    });
    this.offPrompt = deps.promptRelay?.subscribe({
      onPrompt: (prompt, sessionId) => { if (this.ownsPrompt(sessionId)) this.server?.broadcastPrompt(prompt); },
      onPromptEnd: (id, by) => this.server?.broadcastPromptEnd(id, by),
    }) ?? (() => undefined);
    const pollMs = deps.pollMs ?? 500;
    if (pollMs > 0) {
      this.timer = setInterval(() => { void this.sync(); this.server?.broadcastState(); }, pollMs);
      this.timer.unref();
    }
    process.once('exit', this.onExit);
    void this.sync();
  }

  /** The live server's socket path (tests / diagnostics). */
  get socketPath(): string | undefined { return this.server?.socketPath; }
  get sessionId(): string | undefined { return this.server?.sessionId; }
  /** The live server's auth token (tests / diagnostics; clients read it from presence). */
  get token(): string | undefined { return this.server?.token; }
  /** Run the process-exit cleanup now (tests). */
  runExitCleanup(): void { this.onExit(); }

  /** Restart the server if the REPL's session id changed. Serialized. */
  sync(): Promise<void> {
    this.syncing = this.syncing.then(() => this.doSync()).catch((err: unknown) => {
      debugLog(`[attach] sync failed: ${String(err)}`);
    });
    return this.syncing;
  }

  private async doSync(): Promise<void> {
    if (this.disposed) return;
    const id = this.deps.getSessionId();
    if (id === this.server?.sessionId) return;
    await this.retire('session-replaced');
    if (id === undefined || this.disposed) return;
    const socketPath = (this.deps.socketPathFor ?? getAttachSocketPath)(id);
    const server = new AttachServer({ socketPath, sessionId: id, host: this.host() });
    this.blocked = false;
    if (!(await server.start())) return;
    if (this.disposed) { await server.stop('shutdown'); return; }
    this.server = server;
    await this.advertise(server);
  }

  private async retire(reason: string): Promise<void> {
    const old = this.server;
    if (!old) return;
    this.server = null;
    await old.stop(reason);
    await patchPresenceFile(old.sessionId, clearAttachFields);
  }

  /** Publish socket + token (owner-only presence file). Each server instance has its own token. */
  private advertise(server: AttachServer): Promise<void> {
    return patchPresenceFile(server.sessionId, (rec) => {
      rec.attachSocket = server.socketPath;
      rec.attachToken = server.token;
    });
  }

  /**
   * Run one REPL span (a model turn or a slash dispatch) as an attach turn:
   * `turn_begin`, every OutputEvent the session emits meanwhile, `turn_end`.
   */
  async track<T>(text: string, run: () => Promise<T>): Promise<T> {
    await this.sync();
    const server = this.server;
    if (!server) return run();
    let iterator: AsyncIterator<OutputEvent>;
    try {
      iterator = this.deps.getOutputStream()[Symbol.asyncIterator]();
    } catch (err) {
      debugLog(`[attach] no output stream: ${String(err)}`);
      return run();
    }
    this.inSpan = true;
    this.interruptedInSpan = false;
    const events: OutputEvent[] = [];
    server.beginTurn(text);
    const pump = (async () => {
      for (;;) {
        const r = await iterator.next();
        if (r.done) return;
        events.push(r.value);
        server.pushEvent(r.value);
      }
    })().catch(() => undefined);
    let threw = false;
    try {
      return await run();
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      // Let already-buffered events drain (each resolves in a microtask).
      await new Promise<void>((resolve) => setImmediate(resolve));
      await iterator.return?.();
      await pump;
      this.inSpan = false;
      server.endTurn(classifyTurnEnd(events, threw, this.interruptedInSpan));
      // Re-advertise: a fresh session's presence file only exists after its first turn.
      if (this.server === server) void this.advertise(server);
      void this.sync();
    }
  }

  private state(): AttachState {
    const c = this.deps.surface.getCompositor();
    const busy = this.inSpan || this.deps.turnState.turnInFlight;
    return {
      turnState: this.blocked ? 'blocked' : busy ? 'busy' : 'idle',
      queued: c ? queuedTexts(c) : [],
    };
  }

  private host(): AttachServerHost {
    return {
      getState: () => this.state(),
      send: (text) => this.submit(text),
      interrupt: () => {
        if (!this.inSpan && !this.deps.turnState.turnInFlight) return;
        this.interruptedInSpan = true;
        this.deps.turnState.requestSoftStop?.();
      },
      getPrompt: () => (this.ownsPrompt(this.deps.promptRelay?.currentSessionId()) ? this.deps.promptRelay?.current() : undefined),
      answer: (promptId, response) => {
        const relay = this.deps.promptRelay;
        if (!relay || !this.ownsPrompt(relay.currentSessionId())) return { error: 'unknown_prompt' };
        return relay.answer(promptId, response);
      },
    };
  }

  /** A prompt raised for another session id (stale across a swap) is never shown or answerable here. */
  private ownsPrompt(sessionId: string | undefined): boolean {
    return sessionId === undefined || sessionId === this.server?.sessionId;
  }

  private submit(text: string): { queued: boolean } | { error: string } {
    const compositor = this.deps.surface.getCompositor();
    if (!compositor || !compositor.isArmed()) return { error: 'REPL prompt is not interactive' };
    // An open elicitation also reads through the compositor's onSubmit; never
    // let web text answer an approval prompt (a v1 non-goal).
    if (this.blocked) return { error: 'session is waiting on a prompt in the terminal' };
    // A picker (/model, the interrupt picker, ...) owns the keyboard: flipping
    // to 'idle' would dismiss it and the text could land in its query.
    if (compositor.getInputMode() === 'picker') return { error: 'a picker is open in the terminal; close it and try again' };
    const idle = this.deps.surface.isAwaitingInput();
    this.deps.writeLine(palette.dim(idle ? '⇄ message from afk web' : '⇄ queued from afk web'));
    enqueueSubmission(compositor, { text, attachments: [] });
    // Idle: the flush drains the FIFO head through readLine's onSubmit.
    if (idle) compositor.setInputMode('idle');
    return { queued: !idle };
  }

  /** Close clients with `bye`, unlink the socket, clear presence. Idempotent. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.offBlocked();
    this.offPrompt();
    process.off('exit', this.onExit);
    await this.syncing;
    await this.retire('shutdown');
  }
}

/** Start the attach controller unless opted out. Never throws. */
export function startReplAttach(deps: ReplAttachDeps): ReplAttach | undefined {
  if (!isReplAttachEnabled()) return undefined;
  try {
    return new ReplAttach(deps);
  } catch (err) {
    debugLog(`[attach] start failed: ${String(err)}`);
    return undefined;
  }
}

/** `run()` as a tracked attach turn when a controller is live, else plain. */
export function trackSpan<T>(attach: ReplAttach | undefined, text: string, run: () => Promise<T>): Promise<T> {
  return attach ? attach.track(text, run) : run();
}
