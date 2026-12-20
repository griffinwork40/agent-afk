/**
 * Rows for a failed turn and for a rate limit in progress.
 *
 * A failed turn shows a plain-language title for its class, a one-line hint,
 * the raw provider text behind a disclosure, and a Retry control styled like
 * the one on the interrupted ("Stopped") row. Copy: lib/failure-copy.ts.
 */
import { cn } from '@/lib/utils';
import { AlertCircle, Clock, CheckCircle2 } from 'lucide-react';
import type { TranscriptItem } from '@/lib/ledger-adapter';
import { copyForFailure, copyForStopReason, formatDelay, type FailureCopy } from '@/lib/failure-copy';
import type { RateLimitState } from '@/lib/fold-failures';

interface RetryProps { onRetry?: () => void; isBusy?: boolean }

export function RetryButton({ onRetry, isBusy, tone }: RetryProps & { tone: 'failed' | 'amber' }) {
  if (!onRetry) return null;
  return (
    <button
      type="button"
      onClick={onRetry}
      disabled={isBusy}
      className={cn(
        'rounded px-2 py-0.5 text-[11px] font-medium transition-colors',
        'disabled:opacity-40 disabled:cursor-not-allowed',
        tone === 'amber'
          ? 'border border-amber-500/30 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10'
          : 'border border-destructive/30 text-status-failed hover:bg-destructive/10',
      )}
    >
      Retry
    </button>
  );
}

function FailureCard({ copy, raw, onRetry, isBusy }: { copy: FailureCopy; raw?: string } & RetryProps) {
  return (
    <div data-testid="failure-row" className="flex items-start gap-2.5 rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-status-failed" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-status-failed">{copy.title}</p>
        <p className="mt-0.5 text-xs leading-relaxed text-foreground/80">{copy.hint}</p>
        {raw !== undefined && raw.length > 0 && (
          <details className="mt-1.5">
            <summary className="cursor-pointer select-none text-[11px] text-muted-foreground hover:text-foreground">Details</summary>
            <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">{raw}</pre>
          </details>
        )}
      </div>
      <RetryButton onRetry={onRetry} isBusy={isBusy} tone="failed" />
    </div>
  );
}

/** An `error` item. A legacy record (no class) keeps the old plain row, plus Retry. */
export function ErrorFailureRow({ item, onRetry, isBusy }: { item: Extract<TranscriptItem, { kind: 'error' }> } & RetryProps) {
  if (item.failure === undefined) {
    return (
      <div className="flex items-start gap-2.5 rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-status-failed" />
        <p className="flex-1 text-sm leading-relaxed text-status-failed">{item.message}</p>
        <RetryButton onRetry={onRetry} isBusy={isBusy} tone="failed" />
      </div>
    );
  }
  const copy = copyForFailure(item.failure, {
    ...(item.retryAfterMs !== undefined ? { retryAfterMs: item.retryAfterMs } : {}),
    ...(item.resetsAt !== undefined ? { resetsAt: item.resetsAt } : {}),
  });
  return <FailureCard copy={copy} raw={item.message} onRetry={onRetry} isBusy={isBusy} />;
}

/** A fatal `done` with no error row in its turn (budget ceiling, stall). */
export function TurnFailedRow({ item, onRetry, isBusy }: { item: Extract<TranscriptItem, { kind: 'notice' }> } & RetryProps) {
  return <FailureCard copy={copyForStopReason(item.stopReason)} raw={item.text} onRetry={onRetry} isBusy={isBusy} />;
}

/** Rate limit: "waiting, will retry" while pending; resolves once the turn moves on. */
export function RateLimitRow({ text, state, retryAfterMs }: { text: string; state: RateLimitState; retryAfterMs?: number }) {
  if (state === 'resolved') {
    return (
      <div data-testid="rate-limit-row" data-state="resolved" className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-1.5">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <p className="text-xs text-muted-foreground">Rate limited briefly — retried and continued</p>
      </div>
    );
  }
  const wait = retryAfterMs !== undefined ? `, retrying in ${formatDelay(retryAfterMs)}` : ', will retry automatically';
  return (
    <div data-testid="rate-limit-row" data-state={state} className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2" title={text}>
      <Clock className="h-3.5 w-3.5 shrink-0 text-amber-500" />
      <p className="text-xs text-amber-600 dark:text-amber-400">
        {state === 'failed' ? 'Rate limited — the retry did not get through' : `Rate limited — waiting${wait}`}
      </p>
    </div>
  );
}
