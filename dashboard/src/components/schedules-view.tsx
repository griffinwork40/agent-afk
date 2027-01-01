import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { describeFailure } from '@/lib/describe-failure';
import { keepFocus } from '@/lib/keep-focus';
import { cn } from '@/lib/utils';
import type { DaemonStatus, ScheduleConfig } from '@/types/api';
import { ScheduleHistoryModal } from './schedule-history-modal';

interface SchedulesResponse {
  schedules: ScheduleConfig[];
}

interface ToggleResponse {
  ok: boolean;
  enabled: boolean;
  daemonSynced: boolean;
  syncNote?: string;
}

interface CreateScheduleBody {
  name: string;
  command: string;
  cron: string;
  trigger: 'cron' | 'sessionstart' | 'both';
  notifyOn: 'failure' | 'always' | 'never';
  enabled: boolean;
}

interface CreateScheduleResponse {
  schedule: ScheduleConfig;
  daemonSynced: boolean;
  syncDetail?: string;
  syncNote?: string;
}

// ---------------------------------------------------------------------------
// Daemon status indicator
// ---------------------------------------------------------------------------

function DaemonIndicator({ status }: { status: DaemonStatus | null }) {
  if (!status) return null;
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          'size-2 rounded-full',
          status.running ? 'animate-pulse bg-status-done' : 'bg-status-failed',
        )}
      />
      <span className="text-sm text-muted-foreground">
        {status.running
          ? `Running${status.tasks != null ? ` (${status.tasks} task${status.tasks !== 1 ? 's' : ''})` : ''}`
          : 'Stopped'}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Toggle switch
// ---------------------------------------------------------------------------

/** `label` is the thing being switched, never the state: aria-checked says that. */
function ToggleSwitch({
  label,
  checked,
  onChange,
  busy = false,
}: {
  label: string;
  checked: boolean;
  onChange: () => void;
  /** Saving. Clicks wait, but the switch is not disabled: that would drop focus. */
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={busy}
      onClick={(e) => {
        e.stopPropagation();
        if (!busy) onChange();
      }}
      className={cn(
        'relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border-2 transition-colors',
        busy && 'opacity-50',
        // The ring colour is the brand orange, dark enough in light mode to be seen as an edge.
        checked ? 'border-ring bg-ring' : 'border-input bg-muted',
      )}
    >
      <span
        className={cn(
          'block size-5 rounded-full border bg-white shadow transition-transform',
          checked ? 'translate-x-4 border-transparent' : 'translate-x-0 border-input',
        )}
      />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Schedule card
// ---------------------------------------------------------------------------

function ScheduleCard({
  schedule,
  onToggle,
  onDelete,
  onShowHistory,
}: {
  schedule: ScheduleConfig;
  /** Both handle their own failures and never reject. */
  onToggle: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onShowHistory: (schedule: ScheduleConfig) => void;
}) {
  const [toggling, setToggling] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleToggle = async () => {
    setToggling(true);
    await onToggle(schedule.id).finally(() => setToggling(false));
  };

  const handleDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`Delete schedule "${schedule.name}"? This cannot be undone.`)) return;
    setDeleting(true);
    await onDelete(schedule.id).finally(() => setDeleting(false));
  };

  const triggerLabel =
    schedule.trigger === 'both'
      ? 'cron + session start'
      : schedule.trigger ?? 'cron';

  return (
    <div
      className={cn(
        'group flex cursor-pointer flex-col gap-3 rounded-xl border border-border bg-card p-4',
        'transition-colors hover:border-brand/40 hover:bg-accent/30',
      )}
      onClick={() => onShowHistory(schedule)}
    >
      {/* Top row: name + controls */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          {/* A switched-off schedule is quieter, but its text still has to be readable. */}
          <h3 className={cn('truncate text-sm font-semibold', !schedule.enabled && 'text-muted-foreground')}>{schedule.name}</h3>
          <p className="mt-0.5 font-mono text-xs text-muted-foreground">{schedule.cron}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ToggleSwitch
            label={`${schedule.name} schedule`}
            checked={schedule.enabled}
            onChange={() => { void handleToggle(); }}
            busy={toggling}
          />
          <button
            type="button"
            onClick={(e) => { void handleDelete(e); }}
            disabled={deleting}
            aria-label={`Delete schedule ${schedule.name}`}
            className={cn(
              'flex size-7 items-center justify-center rounded-md text-muted-foreground',
              'reveal-on-hover transition-opacity',
              'hover:bg-destructive/20 hover:text-status-failed',
              'disabled:cursor-not-allowed disabled:opacity-40',
            )}
          >
            <span aria-hidden="true">🗑</span>
          </button>
        </div>
      </div>

      {/* Command */}
      <code className={cn('block truncate rounded-md bg-secondary px-3 py-2 font-mono text-xs', schedule.enabled ? 'text-secondary-foreground' : 'text-muted-foreground')}>
        {schedule.command}
      </code>

      {/* Footer meta */}
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span className="rounded bg-muted px-1.5 py-0.5 capitalize">{triggerLabel}</span>
        {schedule.notifyOn && schedule.notifyOn !== 'never' && (
          <span className="rounded bg-muted px-1.5 py-0.5">
            notify: {schedule.notifyOn}
          </span>
        )}
        {/* The card opens history for the mouse; this is the same action for the
            keyboard and for screen readers. */}
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`Run history for ${schedule.name}`}
          onClick={(e) => { e.stopPropagation(); onShowHistory(schedule); }}
          className="ml-auto min-h-6 rounded hover:text-foreground"
        >
          Run history
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create schedule form
// ---------------------------------------------------------------------------

const EMPTY_FORM: CreateScheduleBody = {
  name: '',
  command: '',
  cron: '',
  trigger: 'cron',
  notifyOn: 'failure',
  enabled: true,
};

function CreateScheduleForm({
  onCreated,
  onCancel,
}: {
  onCreated: (schedule: ScheduleConfig, syncNote?: string) => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState<CreateScheduleBody>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    // Basic client-side validation
    if (!form.name.trim()) {
      setFormError('Name is required.');
      return;
    }
    if (!form.command.trim()) {
      setFormError('Command is required.');
      return;
    }
    if (!form.cron.trim()) {
      setFormError('Cron expression is required.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<CreateScheduleResponse>('/api/schedules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      onCreated(res.schedule, res.syncNote);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to create schedule.');
    } finally {
      setSubmitting(false);
    }
  };

  const field = (label: string, el: React.ReactNode) => (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {el}
    </label>
  );

  const inputClass = cn(
    'h-8 rounded-md border border-input bg-card px-3 text-sm',
    'placeholder:text-muted-foreground',
    'disabled:cursor-not-allowed disabled:opacity-50',
  );

  return (
    <form
      aria-label="New schedule"
      onSubmit={(e) => { void keepFocus(() => handleSubmit(e)); }}
      className="flex flex-col gap-4 rounded-xl border border-brand/40 bg-card p-4"
    >
      <h3 className="text-sm font-semibold">New Schedule</h3>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {field(
          'Name *',
          <input
            autoFocus
            type="text"
            className={inputClass}
            placeholder="e.g. Nightly cleanup"
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            required
            disabled={submitting}
          />,
        )}
        {field(
          'Cron expression *',
          <input
            type="text"
            className={cn(inputClass, 'font-mono')}
            placeholder="0 2 * * *"
            value={form.cron}
            onChange={(e) => setForm((f) => ({ ...f, cron: e.target.value }))}
            required
            disabled={submitting}
          />,
        )}
      </div>

      {field(
        'Command *',
        <input
          type="text"
          className={cn(inputClass, 'font-mono')}
          placeholder="/my-skill --auto"
          value={form.command}
          onChange={(e) => setForm((f) => ({ ...f, command: e.target.value }))}
          required
          disabled={submitting}
        />,
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {field(
          'Trigger',
          <select
            className={inputClass}
            value={form.trigger}
            onChange={(e) =>
              setForm((f) => ({ ...f, trigger: e.target.value as CreateScheduleBody['trigger'] }))
            }
            disabled={submitting}
          >
            <option value="cron">cron</option>
            <option value="sessionstart">session start</option>
            <option value="both">both</option>
          </select>,
        )}
        {field(
          'Notify on',
          <select
            className={inputClass}
            value={form.notifyOn}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                notifyOn: e.target.value as CreateScheduleBody['notifyOn'],
              }))
            }
            disabled={submitting}
          >
            <option value="failure">failure</option>
            <option value="always">always</option>
            <option value="never">never</option>
          </select>,
        )}
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground" aria-hidden="true">Enabled</span>
          <div className="flex h-8 items-center">
            <ToggleSwitch
              label="Enabled"
              checked={form.enabled}
              onChange={() => setForm((f) => ({ ...f, enabled: !f.enabled }))}
              busy={submitting}
            />
          </div>
        </div>
      </div>

      {formError && (
        <p role="alert" className="rounded-md border border-status-failed/30 bg-status-failed/10 px-3 py-2 text-xs text-status-failed">
          {formError}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={submitting}
          className={cn(
            'h-8 rounded-md px-3 text-sm text-muted-foreground',
            'hover:bg-accent hover:text-foreground',
            'disabled:cursor-not-allowed disabled:opacity-50',
          )}
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={submitting}
          className={cn(
            'h-8 rounded-md bg-brand px-4 text-sm font-medium text-primary-foreground',
            'hover:bg-brand/90',
            'disabled:cursor-not-allowed disabled:opacity-50',
          )}
        >
          {submitting ? 'Creating…' : 'Create'}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export function SchedulesView() {
  const [schedules, setSchedules] = useState<ScheduleConfig[]>([]);
  const [daemon, setDaemon] = useState<DaemonStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ScheduleConfig | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  /** A failed toggle or delete: shown beside the list, which stays usable. */
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);

  // Fetch schedules + daemon status in parallel on mount
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    Promise.all([
      apiFetch<SchedulesResponse>('/api/schedules'),
      apiFetch<DaemonStatus>('/api/daemon/status'),
    ])
      .then(([schRes, daemonRes]) => {
        if (cancelled) return;
        setSchedules(schRes.schedules);
        setDaemon(daemonRes);
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : 'Failed to load schedules');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const newButtonRef = useRef<HTMLButtonElement>(null);
  // The form takes focus when it opens; closing it gives focus back.
  const formWasOpen = useRef(false);
  useEffect(() => {
    if (formWasOpen.current && !showCreateForm) newButtonRef.current?.focus();
    formWasOpen.current = showCreateForm;
  }, [showCreateForm]);

  const handleToggle = useCallback(async (id: string) => {
    setActionError(null);
    let res: ToggleResponse;
    try {
      res = await apiFetch<ToggleResponse>(`/api/schedules/${id}/toggle`, { method: 'POST' });
    } catch (err) {
      setActionError(`Could not change the schedule: ${describeFailure(err).message}`);
      return;
    }
    setSchedules((prev) =>
      prev.map((s) => (s.id === id ? { ...s, enabled: res.enabled } : s)),
    );
    if (res.syncNote) {
      setSyncWarning(res.syncNote);
      setTimeout(() => setSyncWarning(null), 8000);
    }
  }, []);

  const handleDelete = useCallback(async (id: string) => {
    setActionError(null);
    try {
      await apiFetch<{ ok: boolean }>(`/api/schedules/${id}`, { method: 'DELETE' });
    } catch (err) {
      setActionError(`Could not delete the schedule: ${describeFailure(err).message}`);
      return;
    }
    setSchedules((prev) => prev.filter((s) => s.id !== id));
    // The Delete button is about to go. If it still had focus, keep the
    // keyboard on this view; if the user has moved on, leave them there.
    setTimeout(() => {
      if (document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus();
    }, 0);
  }, []);

  const handleCreated = useCallback((schedule: ScheduleConfig, syncNote?: string) => {
    setSchedules((prev) => [...prev, schedule]);
    setShowCreateForm(false);
    if (syncNote) {
      setSyncWarning(syncNote);
      setTimeout(() => setSyncWarning(null), 8000);
    }
  }, []);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <p className="text-sm text-muted-foreground">Loading schedules…</p>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 ref={headingRef} tabIndex={-1} className="text-base font-semibold">Schedules</h2>
        <div className="flex items-center gap-3">
          <DaemonIndicator status={daemon} />
          <button
            ref={newButtonRef}
            type="button"
            onClick={() => setShowCreateForm((v) => !v)}
            className={cn(
              'h-7 rounded-md px-3 text-xs font-medium',
              showCreateForm
                ? 'bg-muted text-muted-foreground hover:bg-muted/80'
                : 'bg-brand text-primary-foreground hover:bg-brand/90',
            )}
          >
            {showCreateForm ? 'Cancel' : '+ New Schedule'}
          </button>
        </div>
      </div>

      {/* Create form (collapsed by default) */}
      {showCreateForm && (
        <CreateScheduleForm
          onCreated={handleCreated}
          onCancel={() => setShowCreateForm(false)}
        />
      )}

      {syncWarning && (
        <p role="status" className="rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-4 py-3 text-sm text-status-blocked">
          {syncWarning}
        </p>
      )}

      {(error ?? actionError) && (
        <p role="alert" className="rounded-lg border border-status-failed/30 bg-status-failed/10 px-4 py-3 text-sm text-status-failed">
          {error ?? actionError}
        </p>
      )}

      {!error && schedules.length === 0 && !showCreateForm && (
        <p className="mt-8 text-center text-sm text-muted-foreground">
          No schedules configured.
        </p>
      )}

      <div className="grid gap-3">
        {schedules.map((s) => (
          <ScheduleCard
            key={s.id}
            schedule={s}
            onToggle={handleToggle}
            onDelete={handleDelete}
            onShowHistory={setSelected}
          />
        ))}
      </div>

      {selected && (
        <ScheduleHistoryModal
          schedule={selected}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}
