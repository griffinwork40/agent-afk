/**
 * Mid-run message queue panel for the React dashboard.
 *
 * Renders queued prompts above the composer with reorder (up/down), inline
 * edit, and remove controls. Each row shows a truncated preview of the queued
 * text with action buttons.
 *
 * Port of src/web-server/frontend/queue-panel.ts to React + Tailwind.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, ArrowDown, Pencil, X, Check } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { UseQueueResult, QueueEntry } from '@/hooks/use-queue';

interface QueuePanelProps {
  queue: UseQueueResult;
}

export function QueuePanel({ queue }: QueuePanelProps) {
  const { entries, moveItemUp, moveItemDown, removeItem, editItem, retry } = queue;

  if (entries.length === 0) return null;

  return (
    <div role="region" aria-label="Queued messages" className="flex max-h-[30dvh] flex-col gap-1 overflow-y-auto border-b border-border/50 px-3 py-2 short:max-h-14 short:py-1">
      <p className="text-[0.625rem] font-medium uppercase tracking-wider text-muted-foreground">
        Queued ({entries.length})
      </p>
      {entries.map((entry: QueueEntry, i) => (
        <QueueRow
          key={entry.id}
          text={entry.text}
          error={entry.error}
          retrying={entry.retrying}
          onRetry={i === 0 ? retry : undefined}
          isFirst={i === 0}
          isLast={i === entries.length - 1}
          onMoveUp={() => moveItemUp(i)}
          onMoveDown={() => moveItemDown(i)}
          onRemove={() => removeItem(i)}
          onEdit={(value) => editItem(i, value)}
        />
      ))}
    </div>
  );
}

// ---- QueueRow ---------------------------------------------------------------

interface QueueRowProps {
  text: string;
  /** Why the last send failed (shown under the row). */
  error?: string;
  retrying?: boolean;
  onRetry?: () => void;
  isFirst: boolean;
  isLast: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
  onEdit: (value: string) => void;
}

function QueueRow({
  text,
  error,
  retrying,
  onRetry,
  isFirst,
  isLast,
  onMoveUp,
  onMoveDown,
  onRemove,
  onEdit,
}: QueueRowProps) {
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(text);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const startEdit = useCallback(() => {
    setEditValue(text);
    setEditing(true);
  }, [text]);

  const commitEdit = useCallback(() => {
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== text) {
      onEdit(trimmed);
    }
    setEditing(false);
  }, [editValue, text, onEdit]);

  const cancelEdit = useCallback(() => {
    setEditing(false);
    setEditValue(text);
  }, [text]);

  return (
    <div className="flex flex-col gap-0.5">
    <div
      className={cn(
        'group flex items-center gap-1.5 rounded-md border border-border/50',
        'bg-secondary/50 px-2 py-1 text-sm animate-fade-in',
        error && !retrying && 'border-status-failed/60',
      )}
    >
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          aria-label="Edit queued message"
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitEdit();
            if (e.key === 'Escape') cancelEdit();
          }}
          onBlur={commitEdit}
          className="min-w-0 flex-1 bg-transparent text-sm"
        />
      ) : (
        <span className="min-w-0 flex-1 truncate text-foreground/80">{text}</span>
      )}

      <div className="flex shrink-0 items-center gap-0.5">
        {editing ? (
          <QueueButton label="Confirm edit" onClick={commitEdit}>
            <Check className="h-3 w-3" />
          </QueueButton>
        ) : (
          <QueueButton label="Edit" about={text} onClick={startEdit}>
            <Pencil className="h-3 w-3" />
          </QueueButton>
        )}
        <QueueButton label="Move up" about={text} onClick={onMoveUp} disabled={isFirst}>
          <ArrowUp className="h-3 w-3" />
        </QueueButton>
        <QueueButton label="Move down" about={text} onClick={onMoveDown} disabled={isLast}>
          <ArrowDown className="h-3 w-3" />
        </QueueButton>
        <QueueButton label="Remove" about={text} onClick={onRemove} destructive>
          <X className="h-3 w-3" />
        </QueueButton>
      </div>
    </div>
    {error && (
      <p
        role={retrying ? 'status' : 'alert'}
        className={cn('flex items-center gap-2 px-2 text-xs', retrying ? 'text-muted-foreground' : 'text-status-failed')}
      >
        <span className="min-w-0 flex-1">{error}</span>
        {!retrying && onRetry && (
          <button type="button" className="min-h-6 shrink-0 underline underline-offset-2 hover:opacity-80" onClick={onRetry}>
            Send now
          </button>
        )}
      </p>
    )}
    </div>
  );
}

// ---- tiny button helper -----------------------------------------------------

function QueueButton({
  label,
  about,
  onClick,
  disabled,
  destructive,
  children,
}: {
  label: string;
  /** The message acted on, so that five "Edit" buttons can be told apart. */
  about?: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={about ? `${label}: ${about.slice(0, 60)}` : label}
      title={label}
      className={cn(
        'flex size-6 items-center justify-center rounded text-muted-foreground',
        'transition-colors',
        disabled
          ? 'cursor-not-allowed opacity-30'
          : destructive
            ? 'hover:bg-destructive/20 hover:text-status-failed'
            : 'hover:bg-accent hover:text-accent-foreground',
      )}
    >
      {children}
    </button>
  );
}
