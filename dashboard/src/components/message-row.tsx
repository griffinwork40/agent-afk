import { cn } from '@/lib/utils';
import { AlertTriangle, Info, OctagonX } from 'lucide-react';
import { MarkdownContent } from './markdown-content';
import { StreamingText } from './streaming-text';
import { MessageActions } from './message-actions';
import type { TranscriptItem } from '@/lib/ledger-adapter';

// ---------------------------------------------------------------------------
// UserMessage
// ---------------------------------------------------------------------------

/**
 * Right-anchored bubble with left-aligned copy for long messages.
 */
export function UserMessage({
  text,
  ts,
  onEdit,
  isBusy,
}: {
  text: string;
  ts?: number;
  onEdit?: (text: string) => void;
  isBusy?: boolean;
}) {
  return (
    <div className="flex flex-col items-end gap-1" role="article" aria-label="Your message">
      <span className="sr-only">You</span>
      <div className="afk-user-bubble">
        <p className="whitespace-pre-wrap text-[0.9375rem] leading-relaxed text-foreground">
          {text}
        </p>
      </div>
      <MessageActions kind="user" text={text} ts={ts} onEdit={onEdit} isBusy={isBusy} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// AssistantRow
// ---------------------------------------------------------------------------

/**
 * Left-aligned assistant turn. Full-width prose column capped at max-w-3xl.
 * Renders content via MarkdownContent for proper GFM support.
 */
export function AssistantRow({
  text,
  ts,
  isStreaming = false,
  onRetry,
  isBusy,
}: {
  text: string;
  ts?: number;
  isStreaming?: boolean;
  onRetry?: () => void;
  isBusy?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2" role="article" aria-label="Agent message">
      <span className="afk-eyebrow flex items-center gap-2">
        <span aria-hidden="true" className="afk-agent-mark" />
        Agent
      </span>
      <div className="afk-prose min-w-0 max-w-3xl">
        {isStreaming ? (
          <StreamingText text={text} isStreaming={true} />
        ) : (
          <MarkdownContent text={text} />
        )}
      </div>
      <MessageActions kind="assistant" text={text} ts={ts} onRetry={onRetry} isBusy={isBusy} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// NoticeItem
// ---------------------------------------------------------------------------

/** Compact muted info row for system notices. */
export function NoticeItem({ text }: { text: string }) {
  return (
    <div className="mx-auto flex w-fit max-w-full items-start gap-2 rounded-2xl bg-secondary px-3.5 py-1.5">
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <p className="text-xs text-muted-foreground">{text}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// AttentionNoticeItem
// ---------------------------------------------------------------------------

/**
 * Amber-tinted inline status row for failure-class notices (turn failed,
 * rate limited, paused on usage limit). Visually distinct from the muted
 * NoticeItem so the user can tell something went wrong at a glance.
 */
export function AttentionNoticeItem({ text }: { text: string }) {
  return (
    <div
      data-testid="attention-notice"
      className="flex items-start gap-2 rounded-2xl border border-status-blocked/40 bg-card px-3.5 py-2.5"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-blocked" />
      <p className="text-xs text-status-blocked">{text}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// StoppedItem
// ---------------------------------------------------------------------------

/**
 * Amber-tinted row shown after a user-interrupted turn.
 * Replaces the generic "turn complete" notice so the user knows the turn
 * was stopped, not finished naturally.
 */
export function StoppedItem({ text, onRetry, isBusy }: { text: string; onRetry?: () => void; isBusy?: boolean }) {
  return (
    <div data-testid="stopped-item" className="flex items-center gap-2.5 rounded-2xl border border-status-blocked/40 bg-card px-4 py-2.5">
      <OctagonX className="h-3.5 w-3.5 shrink-0 text-status-blocked" />
      <p className="flex-1 text-xs text-status-blocked">{text}</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={isBusy}
          className={cn(
            'tap afk-press rounded-full px-3 py-1 text-xs font-semibold',
            'border border-input text-status-blocked',
            'hover:bg-secondary',
            'disabled:opacity-40 disabled:cursor-not-allowed',
          )}
        >
          Retry
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// BgJobItem
// ---------------------------------------------------------------------------

/** Compact background-job status row. Keeps the existing design. */
export function BgJobItem({ item }: { item: Extract<TranscriptItem, { kind: 'bg_job' }> }) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-1.5">
      <span className="text-xs text-muted-foreground">BG</span>
      <span className="text-xs text-foreground">{item.label}</span>
      <span
        className={cn(
          'ml-auto font-mono text-xs capitalize',
          item.status === 'completed' ? 'text-status-running' : '',
          item.status === 'failed' ? 'text-status-failed' : '',
          item.status === 'running' ? 'text-status-blocked' : '',
        )}
      >
        {item.status}
      </span>
    </div>
  );
}
