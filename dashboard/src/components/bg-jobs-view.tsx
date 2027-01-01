/**
 * Background-jobs panel for the AFK React dashboard.
 *
 * Auto-refresh contract:
 *   - Polls every 5 s while any job has status 'running'.
 *   - Polling stops once all jobs are settled (completed/failed/cancelled).
 *   - A live 1-second tick keeps relative time fresh for running jobs without
 *     re-fetching from the server.
 *   - Manual refresh button is always available.
 *
 * Cancel note (A3): background job cancel requires a cross-process signal
 * channel that does not yet exist. The cancel button is disabled with a
 * tooltip directing the operator to use `/bgsub:cancel <id>` from the
 * owning session. This will be revisited in Stage 1.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Briefcase, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { keepFocus } from '@/lib/keep-focus';
import { cn } from '@/lib/utils';
import {
  type BgJobMeta,
  formatDuration,
  formatRelative,
  isSettled,
  shortModel,
  STATUS_STYLES,
} from './bg-jobs-view.types';

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function StatusBadge({ status }: { status: BgJobMeta['status'] }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs font-medium',
        STATUS_STYLES[status],
      )}
    >
      {status === 'running' && (
        <span className="size-1.5 rounded-full bg-green-400 animate-pulse" />
      )}
      {status}
    </span>
  );
}

/** Expandable card for one background job. */
function JobCard({
  job,
  now,
}: {
  job: BgJobMeta;
  /** Current epoch ms — passed from parent so all cards tick together. */
  now: number;
}) {
  const [expanded, setExpanded] = useState(false);

  // Duration ticks live for running jobs (parent increments `now` every 1 s).
  const duration = formatDuration(job.startedAt, job.status === 'running' ? now : job.endedAt);
  const relTime = formatRelative(job.startedAt);
  const ChevronIcon = expanded ? ChevronDown : ChevronRight;

  return (
    // The card is dark in both themes, so its text takes the dark colours (styles/accessibility.css).
    <div className="on-dark rounded-lg border border-neutral-800 bg-neutral-900 overflow-hidden">
      {/* The whole header toggles for the mouse. The title button is the real
          control, so Cancel is not nested inside another button. */}
      <div
        onClick={() => setExpanded((v) => !v)}
        className="w-full text-left px-4 py-3 flex flex-col gap-2 hover:bg-neutral-800/50 transition-colors cursor-pointer"
      >
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={(e) => { e.stopPropagation(); setExpanded((v) => !v); }}
            className="flex min-h-6 min-w-0 items-center gap-1.5 rounded text-left"
          >
            <ChevronIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="text-sm font-medium text-neutral-100 truncate">
              {job.label || job.jobId}
            </span>
          </button>
          <div className="flex items-center gap-2 shrink-0">
            <StatusBadge status={job.status} />
            {job.status === 'running' && (
              <button
                type="button"
                disabled
                title={`Cancel from the owning session with /bgsub:cancel ${job.jobId}${job.ownerPid !== undefined ? ` (owner PID: ${job.ownerPid})` : ''}`}
                aria-label={`Cancel job ${job.jobId} — use /bgsub:cancel from the owning session`}
                className={cn(
                  'flex items-center gap-1 rounded px-1.5 py-0.5 text-xs',
                  'text-neutral-600 cursor-not-allowed opacity-40',
                )}
              >
                Cancel
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3 text-xs text-muted-foreground pl-5">
          <span className="font-mono bg-neutral-800 rounded px-1.5 py-0.5 text-neutral-300">
            {shortModel(job.model)}
          </span>
          <span>{duration}</span>
          <span>{relTime}</span>
        </div>

        {/* Stop reason for terminal-but-not-completed jobs */}
        {(job.status === 'failed' || job.status === 'cancelled') && job.stopReason && (
          <div className="pl-5 text-xs text-muted-foreground">
            <span>reason:</span>{' '}
            <span className="font-mono text-neutral-400 line-clamp-2" title={job.stopReason}>{job.stopReason}</span>
          </div>
        )}


      </div>

      {/* Expandable detail panel */}
      {expanded && (
        <div className="border-t border-neutral-800 px-4 py-3 bg-neutral-950 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
          <DetailRow label="Job ID" value={job.jobId} mono />
          <DetailRow label="Subagent ID" value={job.subagentId} mono />
          <DetailRow label="Model" value={job.model} mono />
          <DetailRow label="Status" value={job.status} />
          <DetailRow label="Started" value={new Date(job.startedAt).toLocaleString()} />
          {job.endedAt !== undefined && (
            <DetailRow label="Ended" value={new Date(job.endedAt).toLocaleString()} />
          )}
          <DetailRow label="Duration" value={duration} />
          {job.parentSessionId && (
            <DetailRow label="Parent session" value={job.parentSessionId} mono />
          )}
          {job.stopReason && (
            <DetailRow label="Stop reason" value={job.stopReason.length > 200 ? job.stopReason.slice(0, 200) + '\u2026' : job.stopReason} mono />
          )}
          <DetailRow label="Prompt hash" value={job.promptHash} mono />
          <DetailRow label="Schema version" value={String(job.schemaVersion)} />
        </div>
      )}
    </div>
  );
}

function DetailRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <>
      <span className="text-muted-foreground whitespace-nowrap">{label}</span>
      <span className={cn('text-neutral-300 break-all', mono && 'font-mono')}>{value}</span>
    </>
  );
}

/** Section heading with job count badge. */
function SectionHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
      <span>{label}</span>
      <span className="rounded-full bg-neutral-800 px-1.5 py-0.5 text-neutral-400 normal-case">
        {count}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------

export function BgJobsView() {
  const [jobs, setJobs] = useState<BgJobMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Epoch ms updated every 1 s; used by running cards for live duration/reltime.
  const [now, setNow] = useState(() => Date.now());
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback((silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    return apiFetch<{ jobs: BgJobMeta[] }>('/api/bg-jobs')
      .then(({ jobs: data }) =>
        setJobs([...data].sort((a, b) => b.startedAt - a.startedAt)),
      )
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => { if (!silent) setLoading(false); });
  }, []);

  // Initial load.
  useEffect(() => { void load(); }, [load]);

  // Auto-refresh: poll every 5 s while any job is running; stop when all settled.
  useEffect(() => {
    const hasRunning = jobs.some((j) => !isSettled(j));
    if (hasRunning && !pollRef.current) {
      pollRef.current = setInterval(() => void load(true), 5000);
    }
    if (!hasRunning && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [jobs, load]);

  // 1-second live tick for running-job duration displays.
  useEffect(() => {
    const hasRunning = jobs.some((j) => !isSettled(j));
    if (!hasRunning) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [jobs]);



  const running = jobs.filter((j) => j.status === 'running');
  const settled = jobs.filter((j) => isSettled(j));
  const isPolling = jobs.some((j) => !isSettled(j));

  return (
    <div className="flex flex-col gap-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Briefcase className="size-4 text-muted-foreground" aria-hidden="true" />
          Background Jobs
          {isPolling && (
            <span className="text-xs font-normal text-muted-foreground">(auto-refreshing)</span>
          )}
        </h2>
        <button
          type="button"
          onClick={() => void keepFocus(() => load())}
          disabled={loading}
          className="focus-inset flex items-center gap-1.5 rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-50 transition-colors"
        >
          <RefreshCw className={cn('size-3', loading && 'animate-spin')} />
          Refresh
        </button>
      </div>

      {error && (
        <p role="alert" className="rounded border border-status-failed/30 bg-status-failed/10 px-3 py-2 text-xs text-status-failed">
          {error}
        </p>
      )}

      {!loading && jobs.length === 0 && !error && (
        <p className="text-sm text-muted-foreground text-center py-8">No background jobs</p>
      )}

      {/* Running section */}
      {running.length > 0 && (
        <div className="flex flex-col gap-2">
          <SectionHeader label="Running" count={running.length} />
          {running.map((job) => (
            <JobCard key={job.jobId} job={job} now={now} />
          ))}
        </div>
      )}

      {/* Completed / failed / cancelled section */}
      {settled.length > 0 && (
        <div className="flex flex-col gap-2">
          <SectionHeader label="Settled" count={settled.length} />
          {settled.map((job) => (
            <JobCard key={job.jobId} job={job} now={now} />
          ))}
        </div>
      )}
    </div>
  );
}
