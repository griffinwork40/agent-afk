/**
 * The /model picker: a filter field and one radio group of models.
 *
 * Keyboard: the filter has focus first. Down moves into the list. Up and Down
 * walk the models, Left and Right also reach a model's aliases and its 1M
 * variant. Enter or Space picks, Escape cancels.
 */
import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { describeFailure } from '@/lib/describe-failure';
import { cn } from '@/lib/utils';
import { useReportFailure } from '@/hooks/use-report-failure';
import { useModalFocus } from '@/hooks/use-modal-focus';
import { requestComposerFocus } from '@/lib/composer-focus';
import type { ChoiceRequest } from '@/hooks/use-choice-progress';

interface ModelRow {
  id: string;
  name: string;
  aliases: string[];
  /** Selectable id of the 1M variant; not always `${id}_1m`. */
  oneMId?: string;
}

export interface ModelGroup {
  label: string;
  rows: ModelRow[];
}

const MAX_VISIBLE_ALIASES = 2;

/** Aliases shown on a row, plus the 1M variant; `overflow` counts the rest. */
function rowChips(row: ModelRow): { chips: string[]; overflow: number } {
  const names = row.aliases.filter((a) => !a.endsWith('_1m'));
  return {
    chips: [...names.slice(0, MAX_VISIBLE_ALIASES), ...(row.oneMId !== undefined ? [row.oneMId] : [])],
    overflow: names.length - MAX_VISIBLE_ALIASES,
  };
}

const CHIP = 'rounded px-1.5 py-0.5 font-mono text-[0.625rem]';

function ModelRowRadios({ row, isCurrent, selected, tabStop, busy, onSelect, onSubmit }: {
  row: ModelRow;
  isCurrent: boolean;
  /** The selected id or alias anywhere in the list. */
  selected: string;
  /** The one value in the whole group that Tab lands on. */
  tabStop: string;
  busy: boolean;
  onSelect: (value: string) => void;
  onSubmit: (value: string) => void;
}) {
  const { chips, overflow } = rowChips(row);
  const inRow = row.id === selected || row.aliases.includes(selected) || row.oneMId === selected;
  // A chip that only repeats the row's own id is a label, not another choice.
  const chipSelected = chips.includes(selected) && selected !== row.id;
  const currentId = `model-current-${row.id}`;
  return (
    <div data-model-row className={cn(
      'flex items-center gap-1 rounded-md border pr-2 text-sm transition-colors',
      inRow ? 'border-ring bg-accent' : 'border-border hover:bg-accent/50',
    )}>
      <button type="button" role="radio" disabled={busy}
        aria-checked={inRow && !chipSelected} aria-label={row.name}
        aria-describedby={isCurrent ? currentId : undefined}
        tabIndex={tabStop === row.id ? 0 : -1}
        onClick={() => onSelect(row.id)}
        onDoubleClick={() => { onSelect(row.id); onSubmit(row.id); }}
        className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-3 py-2 text-left">
        <span className="truncate font-medium">{row.name}</span>
        {isCurrent && (
          <span id={currentId} className="shrink-0 rounded-full bg-status-done/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-status-done">
            current
          </span>
        )}
      </button>
      {chips.map((alias) => alias === row.id ? (
        // Mouse only: the row's own radio is the same choice for the keyboard.
        <span key={alias} onClick={() => onSelect(row.id)} className={cn(CHIP, 'cursor-pointer', selected === alias ? 'bg-brand text-primary-foreground' : 'bg-muted text-muted-foreground')}>{alias}</span>
      ) : (
        <button key={alias} type="button" role="radio" disabled={busy}
          aria-checked={selected === alias} aria-label={`${row.name}, ${alias}`}
          tabIndex={tabStop === alias ? 0 : -1}
          onClick={() => onSelect(alias)}
          className={cn(CHIP, 'min-h-6 cursor-pointer transition-colors', selected === alias
            ? 'bg-brand text-primary-foreground'
            : 'bg-muted text-muted-foreground hover:bg-muted/70')}>
          {alias}
        </button>
      ))}
      {overflow > 0 && <span className={cn(CHIP, 'bg-muted text-muted-foreground')}>+{overflow}</span>}
    </div>
  );
}

interface ModelPickerProps {
  sessionId: string;
  request: ChoiceRequest;
  onAnswered: () => void;
  groups: ModelGroup[];
  currentModel: string;
}

export function ModelPickerDialog({ sessionId, request, onAnswered, groups, currentModel }: ModelPickerProps) {
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string>(
    request.default ?? currentModel ?? (groups[0]?.rows[0]?.id ?? '')
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reportFailure = useReportFailure();
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useModalFocus(dialogRef, {
    initialFocus: () => filterRef.current,
    onEscape: () => { if (!busy) cancel(); },
    // The composer may still be busy with the /model command, so ask it to
    // take focus when it can (see lib/composer-focus.ts).
    restoreFocus: () => !requestComposerFocus(),
  });

  async function answer(value: string | null) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/choices/${encodeURIComponent(request.corrId)}`, {
        method: 'POST', body: JSON.stringify({ value }),
      });
      if (mounted.current) onAnswered();
    } catch (err) {
      if (mounted.current) { setError(`Could not submit: ${describeFailure(err).message}`); setBusy(false); }
    }
  }

  function cancel() {
    // Close at once so the chat is usable again, then tell the server.
    onAnswered();
    void apiFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/choices/${encodeURIComponent(request.corrId)}`,
      { method: 'POST', body: JSON.stringify({ value: null }) },
    // The dialog is gone; if the server never heard the cancel, the turn
    // stays blocked until its choice timeout, so say so.
    ).catch((err: unknown) => reportFailure(err, { prefix: 'Could not cancel the choice on the server' }));
  }

  /** Radio-group arrows: moving also selects, as native radio buttons do. */
  function onListKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp';
    if (!vertical && event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const list = event.currentTarget;
    const here = document.activeElement as HTMLElement;
    const stops = [...list.querySelectorAll<HTMLElement>(
      vertical ? '[data-model-row] > [role="radio"]:first-child' : '[role="radio"]')];
    const from = vertical
      ? stops.findIndex((el) => el.parentElement === here.closest('[data-model-row]'))
      : stops.indexOf(here);
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
    const next = stops[(from + step + stops.length) % stops.length];
    next?.focus();
    next?.click();
  }

  const q = filter.trim().toLowerCase();
  const filteredGroups = groups.map((g) => ({
    ...g,
    rows: g.rows.filter((r) =>
      !q ||
      r.id.toLowerCase().includes(q) ||
      r.name.toLowerCase().includes(q) ||
      r.aliases.some((a) => a.toLowerCase().includes(q))
    ),
  })).filter((g) => g.rows.length > 0);

  // Exactly one radio is in the Tab order: the selected one when it is listed
  // (or its row, for an alias that is not shown), else the first match.
  const rows = filteredGroups.flatMap((g) => g.rows);
  const selectedRow = rows.find((r) => r.id === selected || r.aliases.includes(selected) || r.oneMId === selected);
  const tabStop = selectedRow === undefined ? rows[0]?.id ?? ''
    : rowChips(selectedRow).chips.includes(selected) ? selected : selectedRow.id;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="mpicker-title" tabIndex={-1}
        aria-describedby={error ? 'mpicker-error' : undefined}
        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col rounded-lg border bg-background shadow-xl">
        <div className="shrink-0 px-5 pt-5 pb-3 short:pt-3 short:pb-2">
          <h2 id="mpicker-title" className="mb-3 text-lg font-semibold short:mb-1 short:text-base">{request.title}</h2>
          <div className="relative">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input ref={filterRef} type="text" value={filter} onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowDown') return;
                e.preventDefault();
                listRef.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]')?.focus();
              }}
              placeholder="Filter models…" aria-label="Filter models"
              className="w-full rounded-md border bg-secondary py-1.5 pl-8 pr-3 text-sm" />
          </div>
        </div>
        <div ref={listRef} role="radiogroup" aria-label="Models" onKeyDown={onListKeyDown}
          className="flex min-h-0 flex-col gap-3 overflow-y-auto px-5 py-1">
          {filteredGroups.map((group) => (
            <div key={group.label}>
              <p className="mb-1 text-[0.6875rem] font-semibold uppercase tracking-wider text-muted-foreground">{group.label}</p>
              <div className="flex flex-col gap-1">
                {group.rows.map((row) => (
                  <ModelRowRadios key={row.id} row={row} selected={selected} tabStop={tabStop} busy={busy}
                    isCurrent={row.aliases.includes(currentModel) || row.id === currentModel}
                    onSelect={setSelected} onSubmit={(value) => void answer(value)} />
                ))}
              </div>
            </div>
          ))}
        </div>
        <p aria-live="polite" className={rows.length > 0 ? 'sr-only' : 'px-5 py-4 text-center text-sm text-muted-foreground'}>
          {rows.length === 0 ? <>No models match &ldquo;{filter}&rdquo;</> : q ? `${rows.length} ${rows.length === 1 ? 'model' : 'models'}` : ''}
        </p>
        {error && <p id="mpicker-error" role="alert" className="mx-5 mt-1 text-sm text-status-failed">{error}</p>}
        <div className="flex shrink-0 justify-end gap-2 border-t border-border/40 px-5 py-3 short:py-2">
          <button type="button" disabled={busy} onClick={() => void answer(null)}
            className="rounded border px-3 py-2 text-sm hover:bg-accent">Cancel</button>
          <button type="button" disabled={busy || !selected} onClick={() => void answer(selected)}
            className="rounded bg-brand px-3 py-2 text-sm text-primary-foreground disabled:opacity-50">
            {busy ? 'Switching…' : 'Select'}
          </button>
        </div>
      </div>
    </div>
  );
}
