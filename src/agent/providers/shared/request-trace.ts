import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { emitSessionPhase } from '../../trace/emit.js';
import type { TraceSink } from '../../trace/index.js';
import type { ProviderId } from '../provider-id.js';

type Metadata = Record<string, string | number | boolean>;
type Status = 'completed' | 'error' | 'aborted' | 'retry' | 'deadline' | 'overload-exhausted';
type Provider = Extract<ProviderId, 'anthropic' | 'openai-compatible'>;
const firstEvents = new Set(['delta.text', 'delta.reasoning', 'tool.use.start', 'tool.use', 'turn-result']);
const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const elapsed = (since: number): number => Math.max(0, Date.now() - since);

/** SDK-owned fetch callbacks cannot take an extra parameter. Scope ONLY the
 * timing counters to the opener's async chain, never a current request or sink. */
const waits = new AsyncLocalStorage<Metadata>();
export function recordRequestWait(key: 'admissionMs' | 'semaphoreMs' | 'connectionBackoffMs', since: number): void {
  const metrics = waits.getStore();
  if (metrics) metrics[key] = Number(metrics[key] ?? 0) + elapsed(since);
}

/** One per inbound turn, retained across outer auth/transport replays. */
export class RequestTurn {
  private sequence = 0;
  private retryOf: { requestId: string; endedAt: number } | undefined;
  private authMs: number | undefined;
  turn = 1;
  parentTurnId: string | undefined;

  constructor(readonly turnId: string) {}

  authWait(since: number): void {
    this.authMs = (this.authMs ?? 0) + elapsed(since);
  }

  start(writer: TraceSink | undefined, provider: Provider, model: string, subagentId: string | undefined,
    effort: string | undefined, startedAt: number): RequestTrace | undefined {
    if (!writer) return undefined;
    const requestId = randomUUID();
    const identity: Metadata = {
      requestId, provider, turnId: this.turnId, turn: this.turn, requestIndex: ++this.sequence,
      ...(subagentId !== undefined ? { subagentId } : {}),
      ...(this.parentTurnId !== undefined ? { parentTurnId: this.parentTurnId } : {}),
      ...(effort && efforts.has(effort) ? { effort } : {}),
      ...(this.retryOf ? {
        retryOf: this.retryOf.requestId,
        retryGapMs: Math.max(0, startedAt - this.retryOf.endedAt),
      } : {}),
      ...(this.authMs !== undefined ? { authMs: this.authMs } : {}),
    };
    this.authMs = undefined;
    return new RequestTrace(writer, model, startedAt, identity, status => {
      this.retryOf = status === 'completed' ? undefined : { requestId, endedAt: Date.now() };
    });
  }
}

/** One stream attempt (including any connection retries), not one HTTP fetch.
 * Only scalar allowlisted projections reach witness; never spread wire data. */
export class RequestTrace {
  private firstAt: number | undefined;
  private ended = false;
  private readonly metrics: Metadata = {};
  private readonly counts: Metadata = {};

  constructor(private readonly writer: TraceSink, private readonly model: string,
    readonly startedAt: number, private readonly identity: Metadata,
    private readonly onEnd: (status: Status) => void) {
    void emitSessionPhase(writer, { phase: 'model_request_start', resolvedModel: model, metadata: { ...identity } });
  }

  static open<T>(request: RequestTrace | undefined, create: () => T): T {
    return request ? waits.run(request.metrics, create) : create();
  }

  connected(): void { this.metrics['openMs'] = elapsed(this.startedAt); }

  static connectionRetry(): void {
    const metrics = waits.getStore();
    if (metrics) metrics['connectionRetries'] = Number(metrics['connectionRetries'] ?? 0) + 1;
  }

  first(type: string): void {
    if (this.firstAt !== undefined || this.ended) return;
    this.firstAt = Date.now();
    this.metrics['firstEvent'] = firstEvents.has(type) ? type : 'other';
    const durationMs = Math.max(0, this.firstAt - this.startedAt);
    this.metrics['ttfbMs'] = durationMs;
    void emitSessionPhase(this.writer, {
      phase: 'model_ttfb', durationMs, resolvedModel: this.model, metadata: { ...this.identity, ...this.metrics },
    });
  }

  usage(input: unknown, output: unknown, read: unknown, write: unknown): void {
    const count = (key: string, n: unknown): void => {
      if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) this.counts[key] = n;
    };
    count('inputTokens', input);
    count('outputTokens', output);
    count('cacheReadTokens', read);
    count('cacheWriteTokens', write);
  }

  /** Close before yielding a terminal event: consumers may never pull again. */
  end(status: Status, retryReason?: 'ttfb' | 'overload' | 'stream-incomplete' | 'stream'): void {
    if (this.ended) return;
    this.ended = true;
    this.onEnd(status);
    const durationMs = elapsed(this.startedAt);
    void emitSessionPhase(this.writer, {
      phase: 'model_request_done', resolvedModel: this.model, durationMs,
      metadata: {
        ...this.identity, ...this.metrics, ...this.counts, status,
        ...(retryReason ? { retryReason } : {}),
        ...(this.firstAt !== undefined ? { generationMs: Math.max(0, durationMs - (this.firstAt - this.startedAt)) } : {}),
      },
    });
  }
}
