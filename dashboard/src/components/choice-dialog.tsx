import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { describeFailure } from '@/lib/describe-failure';
import { useModalFocus } from '@/hooks/use-modal-focus';
import type { ChoiceRequest } from '@/hooks/use-choice-progress';
import { ModelPickerDialog, type ModelGroup } from './model-picker-dialog';

interface ChoiceDialogProps {
  sessionId: string;
  request: ChoiceRequest;
  onAnswered: () => void;
}

/** Whether the choice dialog is a model-picker (title contains "model"). */
function isModelPicker(title: string): boolean {
  return /model/i.test(title);
}

// ── Generic choice dialog ─────────────────────────────────────────────────

function GenericChoiceDialog({ sessionId, request, onAnswered }: ChoiceDialogProps) {
  const [selected, setSelected] = useState(() => {
    const idx = request.options.findIndex((o) => o.value === request.default);
    return idx < 0 ? 0 : idx;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const optionsRef = useRef<(HTMLButtonElement | null)[]>([]);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useModalFocus(dialogRef, {
    initialFocus: () => optionsRef.current[selected],
    onEscape: () => { if (request.cancellable && !busy) void answer(null); },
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
      if (mounted.current) { setError(`Could not submit choice: ${describeFailure(err).message}`); setBusy(false); }
    }
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      if (optionsRef.current.includes(document.activeElement as HTMLButtonElement)) {
        event.preventDefault();
        const next = (selected + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1) + request.options.length) % request.options.length;
        setSelected(next);
        optionsRef.current[next]?.focus();
      }
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div ref={dialogRef} role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby="choice-title"
        aria-describedby={error ? 'choice-error' : undefined} onKeyDown={onKeyDown}
        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col rounded-lg border bg-background p-5 shadow-xl">
        <h2 id="choice-title" className="text-lg font-semibold">{request.title}</h2>
        <div role="radiogroup" aria-label="Choices" className="mt-4 flex min-h-0 flex-col gap-2 overflow-y-auto">
          {request.options.map((option, index) => (
            <button key={option.value} ref={(el) => { optionsRef.current[index] = el; }}
              type="button" role="radio" aria-checked={selected === index} tabIndex={selected === index ? 0 : -1}
              disabled={busy} onClick={() => setSelected(index)}
              className={`rounded-md border p-3 text-left text-sm ${selected === index ? 'border-ring bg-accent' : 'border-border'}`}>
              <span className="font-medium">{option.label}</span>
              {option.description && <span className="mt-1 block text-muted-foreground">{option.description}</span>}
            </button>
          ))}
        </div>
        {error && <p id="choice-error" role="alert" className="mt-3 text-sm text-status-failed">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          {request.cancellable && <button type="button" disabled={busy}
            className="rounded border px-3 py-2 text-sm" onClick={() => void answer(null)}>Cancel</button>}
          <button type="button" disabled={busy}
            className="rounded bg-brand px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
            onClick={() => void answer(request.options[selected]!.value)}>
            {busy ? 'Submitting…' : 'Select'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Outer shell: fetches groups for model picker, renders generic otherwise ─

/** Keyboard-contained modal for a server-owned, correlated choice request. */
export function ChoiceDialog({ sessionId, request, onAnswered }: ChoiceDialogProps) {
  const [groups, setGroups] = useState<ModelGroup[] | null>(null);
  const [modelLabels, setModelLabels] = useState<Record<string, string>>({});
  const [currentModel, setCurrentModel] = useState<string>('');

  const isPicker = isModelPicker(request.title);

  useEffect(() => {
    if (!isPicker) return;
    let cancelled = false;
    apiFetch<{ groups?: ModelGroup[]; models?: Array<{ id: string; label: string }>; default?: string }>('/api/models').then((data) => {
      if (cancelled) return;
      if (data?.groups) setGroups(data.groups);
      // Build label lookup from flat models list for fallback display.
      if (data?.models) setModelLabels(Object.fromEntries(data.models.map((m) => [m.id, m.label])));
      if (data?.default) setCurrentModel(data.default);
    // Silent on purpose: the picker falls back to the request's own options.
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [isPicker]);

  if (isPicker) {
    // If we have server groups, use them. Otherwise build from request options,
    // resolving labels from the flat models list (so resolved names show up).
    const effectiveGroups: ModelGroup[] = groups ?? [{
      label: 'Models',
      rows: request.options.map((o) => ({
        id: o.value,
        name: modelLabels[o.value] ?? o.label,
        aliases: [o.value],
      })),
    }];
    return (
      <ModelPickerDialog
        sessionId={sessionId}
        request={request}
        onAnswered={onAnswered}
        groups={effectiveGroups}
        currentModel={currentModel}
      />
    );
  }

  return <GenericChoiceDialog sessionId={sessionId} request={request} onAnswered={onAnswered} />;
}
