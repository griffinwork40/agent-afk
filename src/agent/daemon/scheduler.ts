/**
 * Cron-based task scheduler for the daemon.
 *
 * Each tick spawns a fresh `AgentSession`, sends the task's `command` as a
 * user message, drains the response, and appends a telemetry record to
 * `~/.afk/agent-framework/forge-telemetry.jsonl`. Errors in one task
 * never halt the scheduler — they're logged and the next tick proceeds.
 *
 * Phase 6 adds `fireOnStart()` for `sessionstart` and `both` triggers,
 * gated by cooldown + brief-queue checks (see `daemon/gates.ts`).
 *
 * @module agent/daemon/scheduler
 */

import { writeSchedulerTelemetry } from './scheduler.telemetry.js';
import { stampLatchSuppressed, type CompletionCallback, type NotificationDecision } from './scheduler.notification.js';
import type { StreakSnapshot } from './scheduler.streak-history.js';
import * as cron from 'node-cron';
import { IdleDetector } from './idle-detector.js';
import { recoverDaemonQueues } from './pull-recovery.js';
import { startHandoffMaintenance, type HandoffMaintenanceHandle, type HandoffMaintenanceOpts } from './handoff-maintenance.js';
import { getQueueDir, getTelemetryPath } from '../../paths.js';
import type { ScheduledTask as CronTask } from 'node-cron';
import type { TraceWriter } from '../trace/index.js';
import type { AgentSession } from '../session/agent-session.js';
import type { AgentConfig } from '../types.js';
import type { Telegraf } from 'telegraf';

import { ScheduledTask, validateScheduledTask } from './triggers.js';
import { runBuiltinTask } from './builtin-task.js';
import { runShellTask } from './shell-task.js';
import { checkTaskCwdAtRuntime, warnIfBuiltinHasCwd } from './cwd-validator.js';
export { resolveWorktreePruneRoot } from './worktree-prune-task.js';
export { daemonTraceLabel } from './session-spawn.js';
import { spawnDaemonSession, daemonDefaultCwd } from './session-spawn.js';
import { executeAgentTask, type ModelFallbackFields, type TaskTurnCompleteArgs } from './scheduler.execute-agent-task.js';
import {
  DEFAULT_SESSIONSTART_COOLDOWN_MS,
  evaluateSessionStartGates,
  type SessionStartSkipReason,
} from './gates.js';
import { sweepAnsweredHandoffs, executePullTick, fireOnTaskComplete, type PullTickContext } from './scheduler.pull-tick.js';
import { makeCwdErrorRecord, snapshotInFlightTasks, makeOverlapSkipRecord, makeSessionStartSkipRecord, makeBudgetSkipRecord, makeTelemetryUnwritableSkipRecord, makeDisabledSkipRecord, OverlapAlertLatch, formatOverlapAlertMessage } from './scheduler.overlap-guard.js';
import { BudgetAlertLatch, evaluateBudgetGate, formatBudgetSkipMessage, resolveDaemonUsageTarget } from './budget-gate.js';
import { ensureTelemetrySink, probeTelemetryWritable, TelemetryAlertLatch } from './telemetry-write-guard.js';
import { FailureStreakTracker } from './scheduler.failure-streak.js';
import { evaluateRunAtGate, applyAutoDisable, warnMalformedDate } from './scheduler.runat-gate.js';
import { overlapKeyOf } from './handoff-resume-context.js';
import { buildSpawnOptions } from './scheduler.spawn-options.js';
import { backfillRegisteredTasks, MissedSlotNotifyLatch } from './scheduler.missed-slots.js';

export interface SchedulerOptions {
  /** Per-tick session config; merged with defaults at spawn time. */
  sessionConfig?: Partial<AgentConfig>;
  /** Override the telemetry sink (tests). Defaults to `~/.afk/agent-framework/forge-telemetry.jsonl`. */
  telemetryPath?: string;
  /** Override the session factory (tests). Defaults to `new AgentSession(config, ownedTraceWriter)`. */
  sessionFactory?: (config: AgentConfig, ownedTraceWriter?: TraceWriter) => AgentSession;
  /**
   * Default cooldown (ms) between sessionstart fires of the same task.
   * Can be overridden per-task via `ScheduledTask.debounceMs`. Defaults to
   * 6 hours. `0` disables the cooldown check.
   */
  cooldownMs?: number;
  /** Clock injection (tests). Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Optional callback invoked after every task completion (success, error, or
   * skipped). A telemetry write failure is logged to stderr and never suppresses
   * the callback — it fires unconditionally. Callback errors are caught so
   * notification failures never crash the scheduler. Used for out-of-band
   * notifications (Telegram push, webhooks, etc.).
   *
   * Contract: the `record` argument reflects the in-memory TelemetryRecord that
   * was *attempted* to be written to disk. When the underlying `appendFileSync`
   * call throws (e.g. ENOSPC), the callback still fires with that record, but the
   * record may not have been persisted to the telemetry file. Callers that require
   * durability guarantees must verify the write independently.
   */
  onTaskComplete?: CompletionCallback;
  /**
   * Poll interval (ms) for the pull-trigger queue. When > 0, `startPullLoop()`
   * will set up a `setInterval` that dequeues one task per tick when idle.
   * Set to 0 or omit to disable pull mode.
   */
  pullPollIntervalMs?: number;
  /** Override the queue directory for pull-mode dequeue (defaults to `getQueueDir()`). */
  queueDir?: string;
  /**
   * "Done"-verification probe (opt-in; injected by the CLI daemon wiring).
   *
   * Given a tick's `responseText` and the names of the tools that ran
   * successfully this turn (from `Message.metadata.successfulToolNames`),
   * returns `true` when the response self-certifies a `Done` terminal state
   * with NO corroborating evidence — the daemon analog of the REPL's
   * terminal-state gate. Result is threaded onto `TaskCompletionDetails.
   * doneUnverified` for the push formatter to act on.
   *
   * INJECTED (not imported) because the real implementation composes
   * `parseTerminalState` + `doneHasCorroboratingEvidence`, both of which live in
   * `src/cli/commands/interactive/` — and `src/agent/` must never import from
   * `src/cli/` (layering invariant; see `agent/facets/schema.ts`). The CLI
   * daemon command supplies the wired probe; when omitted (standalone scheduler,
   * most tests), `runOnce` simply never computes `doneUnverified` (fail-open,
   * push unchanged). The probe MUST be pure and MUST NOT throw — `runOnce` still
   * guards it defensively so a bug can never crash a tick.
   */
  doneUnverifiedProbe?: (args: { responseText: string; successfulToolNames: readonly string[] }) => boolean;
  /**
   * Persist a completed agent-task turn as a resumable session sidecar.
   * INJECTED for the same layering reason as `doneUnverifiedProbe`: the
   * sidecar store lives in `src/cli/`. Optional; must not throw (guarded).
   */
  onTaskTurnComplete?: (args: TaskTurnCompleteArgs) => void;
  /**
   * Telegraf bot instance for rich elicitation in daemon tasks. When provided
   * together with `primaryChatId`, daemon ask_question calls use
   * `sendHandoffQuestion` (inline keyboards, reply-to matching) instead of
   * using the raw Telegram push path when no bot is available.
   * Applies to both pull tasks and cron/sessionstart tasks (#3243 item 2).
   * Has no effect when absent — fallback is always preserved.
   */
  bot?: Telegraf;
  /** Primary Telegram chat ID for handoff question delivery. */
  primaryChatId?: number;
  /** Optional topic thread ID for supergroup delivery. */
  primaryThreadId?: number;
  /**
   * Override the budget gate (tests). When absent, the real `evaluateBudgetGate`
   * from `./budget-gate.ts` is used. Provide `async () => ({ skip: false })` to
   * bypass the gate in tests that exercise other scheduler logic.
   */
  budgetGate?: () => Promise<import('./budget-gate.js').BudgetGateResult>;
  /** Override the retry backoff sleep (tests). Defaults to `sleepWithAbort`. */
  retrySleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Override the handoffs directory (tests). Forwarded to the cron elicitation handler. */
  handoffsDir?: string;
  /**
   * Resolve a task's `notifyChat` to an allowlisted chat id (#3243 item 2).
   * Injected by the CLI layer; `src/agent/` must never import `src/cli/`.
   * Signature mirrors `AgentTaskOptions.resolveNotifyChat` in
   * `scheduler.execute-agent-task.ts` — both fields flow from the same
   * `DaemonOptions` spread in `daemon.ts`.
   */
  resolveNotifyChat?: (notifyChat: number | string | undefined, taskId: string) => number | undefined;
}

export type TelemetryTrigger = 'cron' | 'sessionstart' | 'pull';
/**
 * `'blocked'` is legacy: only the removed autonomous-mode gate wrote it. New
 * runs never record it, but readers still accept it in old telemetry rows.
 */
type TelemetryStatus = 'success' | 'error' | 'skipped' | 'blocked';

export interface TelemetryRecord extends ModelFallbackFields {
  runId?: string;
  failureStreak?: StreakSnapshot;
  notificationDecision?: NotificationDecision;
  taskId: string;
  command: string;
  trigger: TelemetryTrigger;
  cronExpression?: string;
  triggeredAt: string;
  durationMs: number;
  status: TelemetryStatus;
  errorMessage?: string;
  responseExcerpt?: string;
  skipReason?: SessionStartSkipReason;
  /** Human-readable label from ScheduledTaskConfig, if available. */
  name?: string;
  /**
   * True when the tick's response self-certified a `Done` terminal state with
   * NO corroborating evidence (no successful file-write/edit/shell call this
   * turn). Absent when verification did not run, when the response was
   * verified, or when the terminal state is not `Done`. Enables post-hoc
   * review tools to distinguish a verified success from an unverified claim.
   * The `status` field remains `'success'` for backward compatibility.
   */
  doneUnverified?: boolean;
  /**
   * Attempts made for this run (#3243). Present only when the task opted
   * into retries (`maxAttempts > 1`); absent = single attempt, as before.
   */
  attempts?: number;
  /** Legacy decision marker, read for migration only; never proof of delivery.
   * New run rows use notificationDecision and separate notification-delivery rows.
   */
  notifySent?: 'failure' | 'escalation' | 're-escalation' | 'recovery' | 'none';
  /** Compatibility alias for failureStreak.failingSince, including first failures and skips. */
  failingSince?: string;
}

export interface TaskCompletionDetails {
  /** Full successful task response for out-of-band notifications; not persisted to telemetry. */
  responseText?: string;
  /**
   * True when this tick's response self-certified a `Done` terminal state with
   * NO corroborating evidence this turn (no successful file write/edit or
   * executed command — the daemon analog of the REPL's terminal-state gate).
   * Additive/optional: absent on non-`Done` ticks, on ticks with evidence, and
   * on any parse failure (fail-open). The push formatter downgrades the
   * completion message to "⚠️ Done (unverified)" only when this is `true` AND
   * `daemon.verifyDone` is enabled — see `formatTaskCompletion` in
   * `src/cli/commands/daemon.ts`. Persisted to telemetry as `TelemetryRecord.doneUnverified` (only when `true`) as of #2307.
   */
  doneUnverified?: boolean;
  /**
   * Explicit chat target for this task's completion notification, copied from
   * the triggering `ScheduledTask.notifyChat`. A number is a raw chat id; a
   * string is a numeric id or an alias name (resolved by the CLI push wiring
   * against `telegram.chatAliases`). The scheduler itself does NOT resolve or
   * validate it — routing/allowlist enforcement lives in the injected
   * `onTaskComplete` callback (`src/cli/commands/daemon.ts`), preserving the
   * `src/agent/` → no-`src/cli/`-import layering invariant. Absent when the task
   * has no `notifyChat` (default routing). Never persisted to telemetry.
   */
  notifyChat?: number | string;
}

interface RegisteredEntry {
  task: ScheduledTask;
  cronTask?: CronTask;
}

export class CronScheduler {
  private readonly registry = new Map<string, RegisteredEntry>();
  private readonly options: SchedulerOptions;
  private readonly defaultCooldownMs: number;
  private readonly now: () => number;
  private readonly idleDetector = new IdleDetector();
  private pullPollTimer: ReturnType<typeof setInterval> | undefined;
  private handoffMaintenance: HandoffMaintenanceHandle | undefined;
  private isDequeuing = false;

  private readonly queueDir: string;
  /**
   * Per-task in-flight guard: maps task id → start timestamp (ms) for tasks
   * whose runOnce promise is still pending. Intra-process only — no
   * cross-process coordination. The timestamp enables elapsed-time reporting
   * in crash notices (#3248).
   */
  private readonly inFlightTasks = new Map<string, number>();
  /** One Telegram alert per usage-budget episode (see BudgetAlertLatch). */
  private readonly budgetAlerts = new BudgetAlertLatch();
  /** One Telegram alert per overlap episode per task (see OverlapAlertLatch). */
  private readonly overlapAlerts = new OverlapAlertLatch();
  /** One Telegram alert per daemon process for a non-writable telemetry file. */
  private readonly telemetryAlerts = new TelemetryAlertLatch();
  /** Per-task consecutive-failure streak tracker (#5146). Snapshots are stamped on telemetry rows and read by `readStreakHistory`. */
  readonly failureStreaks = new FailureStreakTracker();
  /** One Telegram alert per consecutive-missed-slot streak episode per task (#4831 part 3). */
  private readonly missedSlotAlerts = new MissedSlotNotifyLatch();
  /** Aborted by `stop()` so an in-progress retry backoff ends promptly (#3243). */
  private shutdownController = new AbortController();
  // TODO(#337-hook): hook-driven dequeue path will share isDequeuing mutex

  constructor(options: SchedulerOptions = {}) {
    this.options = options;
    this.defaultCooldownMs = options.cooldownMs ?? DEFAULT_SESSIONSTART_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
    this.queueDir = options.queueDir ?? getQueueDir();
    ensureTelemetrySink(this.telemetryPath());
  }

  register(task: ScheduledTask): void {
    validateScheduledTask(task);
    if (this.registry.has(task.taskId)) {
      throw new Error(`task ${task.taskId} is already registered`);
    }
    let cronTask: CronTask | undefined;
    if (task.trigger === 'cron' || task.trigger === 'both') {
      // runAt one-shots have no cronExpression; poll every minute so the
      // scheduler can evaluate the wall-clock check on each tick.
      const expr = task.cronExpression ?? '* * * * *';
      cronTask = cron.schedule(
        expr,
        () => {
          // Invariant: runAt polls are a clock check, not independent scheduled
          // runs. While the one-shot is executing there is nothing to poll;
          // keep its overlap lock, but do not report these polls as missed work.
          if (task.runAt !== undefined && this.inFlightTasks.has(task.taskId)) return;
          // Fire-and-forget — the cron callback type doesn't await, but
          // catching here means a thrown promise can't leak as unhandled.
          void this.runOnce(task, 'cron').catch(() => undefined);
        },
        { name: task.taskId },
      );
    }
    this.registry.set(task.taskId, { task, cronTask });
  }

  unregister(taskId: string): void {
    const entry = this.registry.get(taskId);
    if (!entry) return;
    if (entry.cronTask) {
      void Promise.resolve(entry.cronTask.stop()).catch(() => undefined);
      void Promise.resolve(entry.cronTask.destroy()).catch(() => undefined);
    }
    this.registry.delete(taskId);
    this.failureStreaks.forget(taskId);
    this.missedSlotAlerts.clear(taskId);
  }

  list(): ScheduledTask[] {
    return Array.from(this.registry.values()).map((entry) => entry.task);
  }

  /**
   * Returns a point-in-time snapshot of currently-running tasks. Each entry
   * carries the task id, the head of its command, and the elapsed wall-clock
   * time since the tick started. Used by crash-notice formatting (#3248) to
   * give the operator context about what was running when the daemon died.
   *
   * The command head is redacted BEFORE truncation: crash notices are pushed
   * to Telegram verbatim (pushIfConfigured does not redact), and truncating
   * first could slice a secret below the redactor's minimum-length match.
   */
  getInFlightTasks(): Array<{ taskId: string; displayId: string; commandHead: string; elapsedMs: number }> {
    return snapshotInFlightTasks(this.inFlightTasks, (id) => this.registry.get(id)?.task.command, this.now());
  }

  /**
   * Run one tick of `taskId` immediately, bypassing the cron timer and gates.
   * Used by `--once` CLI mode and by tests. Recorded as `trigger: 'cron'`.
   *
   * Note: subject to the per-task in-flight overlap guard
   * ({@link CronScheduler.inFlightTasks}). If a cron run of the same task is
   * already in progress when `tick()` is called, it will be silently skipped
   * (a `status: 'skipped', skipReason: 'overlap'` telemetry record is written).
   * Operators running `--once` in the foreground while the daemon is live should
   * be aware of this — the skip is logged to telemetry but produces no terminal
   * output. To guarantee execution regardless of in-flight state, stop the
   * daemon before invoking `--once`.
   */
  async tick(taskId: string): Promise<TelemetryRecord> {
    const entry = this.registry.get(taskId);
    if (!entry) throw new Error(`task ${taskId} is not registered`);
    return this.runOnce(entry.task, 'cron');
  }

  /**
   * Evaluate sessionstart gates for every registered task with
   * `trigger: 'sessionstart' | 'both'`. For passing tasks, fire once and
   * record telemetry with `trigger: 'sessionstart'`. For gated tasks, write
   * a `status: 'skipped'` record naming the reason. Returns every record
   * (fired or skipped) so callers can inspect outcomes.
   */
  async fireOnStart(): Promise<TelemetryRecord[]> {
    const eligible = Array.from(this.registry.values())
      .map((entry) => entry.task)
      .filter((task) => task.trigger === 'sessionstart' || task.trigger === 'both');
    const records: TelemetryRecord[] = [];

    // Probe writability once for the whole fireOnStart call so we can send a
    // single Telegram alert rather than one per task.
    const writeError = probeTelemetryWritable(this.telemetryPath());
    if (writeError !== null) {
      void this.telemetryAlerts.notify(this.telemetryPath(), writeError);
    }

    for (const task of eligible) {
      // Agent tasks depend on the telemetry file to enforce the sessionstart
      // cooldown. If the file is not writable the cooldown record cannot be
      // saved, causing the task to re-fire on every daemon restart. Skip and
      // record the reason. Shell and builtin tasks are exempt — they don't
      // consume model quota and don't rely on the cooldown gate.
      const isAgentTask = (task.executor ?? 'agent') === 'agent';
      const cooldownMs = task.debounceMs ?? this.defaultCooldownMs;
      if (writeError !== null && isAgentTask && cooldownMs > 0) {
        const skipRecord = makeTelemetryUnwritableSkipRecord(task, this.now(), writeError);
        // Do NOT call writeTelemetry here — it calls appendFileSync to the same
        // unwritable path, which would silently fail. Keep only the in-memory
        // record and fire the completion callback directly for notifications.
        records.push(skipRecord);
        fireOnTaskComplete(skipRecord, { onTaskComplete: this.options.onTaskComplete }, task);
        continue;
      }
      const decision = await evaluateSessionStartGates({
        taskId: task.taskId,
        cooldownMs,
        nowMs: this.now(),
        telemetryPath: this.telemetryPath(),
      });
      if (decision.fire) {
        records.push(await this.runOnce(task, 'sessionstart'));
      } else {
        const skipRecord = makeSessionStartSkipRecord(task, decision, this.now());
        this.writeTelemetry(skipRecord, task);
        records.push(skipRecord);
      }
    }
    return records;
  }

  /** Backfill missed cron slots on daemon startup. See {@link backfillRegisteredTasks}. */
  async backfillOnStart(): Promise<Map<string, number>> {
    return backfillRegisteredTasks({
      entries: this.registry.values(),
      nowMs: this.now(),
      telemetryPath: this.telemetryPath(),
      writeTelemetry: (record, task) => this.writeTelemetry(record, task),
    });
  }

  async stop(): Promise<void> {
    // In-flight runs captured the old signal; a fresh controller keeps a
    // scheduler reused after stop() (tests) retry-capable.
    this.shutdownController.abort();
    this.shutdownController = new AbortController();
    if (this.pullPollTimer !== undefined) clearInterval(this.pullPollTimer);
    this.pullPollTimer = undefined;
    // Invariant: unregister (stop+destroy cron timers) BEFORE awaiting
    // handoffMaintenance.stop(). The await window is non-zero when startup
    // recovery is still in progress (e.g. a slow Telegram re-notification).
    // A live cron timer can fire runOnce() inside that window using the
    // freshly-reset, non-aborted shutdownController, spawning agent sessions
    // after shutdown has begun. Stopping the cron tasks first closes that gap.
    for (const taskId of this.registry.keys()) this.unregister(taskId);
    await this.handoffMaintenance?.stop();
    this.handoffMaintenance = undefined;
  }

  /**
   * Start the pull-mode polling loop. Dequeues one task per tick from the
   * queue directory when the scheduler is idle (no in-flight tasks). Calling
   * this method more than once is safe — subsequent calls are no-ops.
   *
   * The interval is `.unref()`-ed so it won't prevent Node from exiting
   * if the process has nothing else to wait on.
   */
  startPullLoop(): void {
    if (this.pullPollTimer !== undefined) return;
    const interval = this.options.pullPollIntervalMs;
    if (!interval || interval <= 0) return;

    // Main-queue lease recovery is deferred — see startHandoffMaintenance (#3880).

    // Pick up any answers that arrived while the daemon was down.
    sweepAnsweredHandoffs(this.queueDir, this.options.handoffsDir);
    this.pullPollTimer = setInterval(() => { void this.pullTick(this.queueDir); }, interval).unref();
  }

  /**
   * Start handoff maintenance (#1416) for EVERY trigger mode: startup recovery
   * once, then a periodic unref'd tick that expires stale questions and resumes
   * answered ones from a resume-only queue. Idempotent; cleared by `stop()`.
   */
  startHandoffMaintenance(intervalMs?: number): void {
    if (this.handoffMaintenance !== undefined) return;
    const maintenanceOpts: HandoffMaintenanceOpts = {
      queueDir: this.queueDir,
      ...(this.options.handoffsDir !== undefined && { handoffsDir: this.options.handoffsDir }),
      ...(this.options.bot !== undefined && { bot: this.options.bot }),
      resolveNotifyChat: this.options.resolveNotifyChat,
      ...(intervalMs !== undefined && { intervalMs }),
      drainResumeQueue: (resumeDir: string) => this.pullTick(resumeDir),
      ...((this.options.pullPollIntervalMs ?? 0) > 0 && { recoverMainQueue: () => recoverDaemonQueues(this.queueDir) }),
      isInFlight: (id: string) => this.inFlightTasks.has(id),
    };
    this.handoffMaintenance = startHandoffMaintenance(maintenanceOpts);
  }

  /** One dequeue-and-run tick against `queueDir` (pull queue or resume queue). */
  private async pullTick(queueDir: string): Promise<void> {
    const ctx: PullTickContext = {
      queueDir,
      ...(this.options.handoffsDir !== undefined ? { handoffsDir: this.options.handoffsDir } : {}),
      isIdle: () => this.idleDetector.isIdle(),
      getIsDequeuing: () => this.isDequeuing,
      setIsDequeuing: (v) => { this.isDequeuing = v; },
      // The run's lease lives in `queueDir`, so the elicitation handler must
      // park it there (resume-queue tasks are not in the main pull queue).
      runOnce: (task, trigger) => this.runOnce(task, trigger, queueDir),
      isOverlapBusy: (key) => this.inFlightTasks.has(key),
    };
    return executePullTick(ctx);
  }

  private async runOnce(
    task: ScheduledTask,
    trigger: TelemetryTrigger,
    leaseQueueDir: string = this.queueDir,
  ): Promise<TelemetryRecord> {
    // Overlap guard: skip and record telemetry when this task's previous run is
    // still in progress. Prevents stacked concurrent sessions on slow ticks
    // (the in-flight set is released in the outer finally block below, covering
    // all executor branches including the agent path in executeAgentTask).
    // The guard is intentionally checked BEFORE the cwd and executor branches
    // so it applies uniformly to all executor types.
    // Keyed by overlapKeyOf(task): a handoff resume guards as its ORIGINAL
    // task id, so a cron fire and that task's resume never overlap (#1416).
    const overlapKey = overlapKeyOf(task);
    if (this.inFlightTasks.has(overlapKey)) {
      const record = makeOverlapSkipRecord(task, trigger, this.now());
      // Alert once per overlap episode (OverlapAlertLatch), overriding the
      // task's notifyOn: 'always' for the first overlap so the operator hears
      // about the stacking, 'never' for subsequent ticks in the same episode
      // so a slow task does not spam once per cron interval.
      const shouldAlert = this.overlapAlerts.shouldAlert(overlapKey);
      const notifyTask = { ...task, notifyOn: shouldAlert ? ('always' as const) : ('never' as const) };
      this.writeTelemetry(
        shouldAlert ? record : stampLatchSuppressed(record),
        notifyTask,
        shouldAlert
          ? { responseText: formatOverlapAlertMessage(task.taskId, record.command, task.cronExpression) }
          : undefined,
      );
      return record;
    }
    // Disabled mid-window guard: write skipped/disabled telemetry when a cron
    // callback fires after the task was unregistered (#4831 item 1).
    if (trigger === 'cron' && !this.registry.has(task.taskId)) {
      const disabledRecord = makeDisabledSkipRecord(task, trigger, this.now());
      this.writeTelemetry(disabledRecord, task);
      return disabledRecord;
    }
    this.inFlightTasks.set(overlapKey, this.now());
    // Hoisted so the finally block can guard on kind:'pass' without a
    // second applyAutoDisable call when 'expired' already ran it above.
    let gateResult: ReturnType<typeof evaluateRunAtGate> | undefined;
    try {
      // ── expiresAt / runAt gate ───────────────────────────────────────────────
      // Delegates to scheduler.runat-gate.ts; see that module for the full spec.
      gateResult = evaluateRunAtGate(task, trigger, this.now());
      if (gateResult.kind === 'expired') {
        this.writeTelemetry(gateResult.record, task);
        applyAutoDisable(task.taskId, (id) => this.unregister(id));
        return gateResult.record;
      }
      if (gateResult.kind === 'not-yet') {
        // Silent skip — no telemetry write; pre-fire polling is noise-free.
        return gateResult.record;
      }
      if (gateResult.kind === 'malformed') {
        warnMalformedDate(task.taskId, gateResult.field, gateResult.value);
        this.writeTelemetry(gateResult.record, task);
        return gateResult.record;
      }

    // Resolve executor early so the cwd guard can skip builtin tasks (which
    // ignore cwd entirely and would produce spurious errors if the dir vanishes).
    // TODO(#2350): remove __BUILTIN_WORKTREE_PRUNE__ sentinel once all stored
    // schedules have migrated to executor:'builtin'/command:'worktree-prune'.
    // The sentinel was the pre-#2330 encoding; new schedules use the canonical
    // form. Remove after one major release cycle (safe to drop when the field
    // 'executor' is universally present in persisted schedules.json files).
    const isLegacySentinel = task.command === '__BUILTIN_WORKTREE_PRUNE__';
    const executor = task.executor ?? (isLegacySentinel ? 'builtin' as const : 'agent' as const);
    if (executor === 'builtin') {
      warnIfBuiltinHasCwd(task);
      // Normalize the legacy sentinel to the canonical builtin name here --
      // the single compat point -- so runBuiltinTask only sees canonical names.
      const normalizedTask = isLegacySentinel
        ? { ...task, command: 'worktree-prune' }
        : task;
      this.missedSlotAlerts.clear(task.taskId); // execution starts; see the invariant below
      return runBuiltinTask(normalizedTask, trigger, {
        now: this.now, telemetryPath: () => this.telemetryPath(),
        writeTelemetry: (r) => this.writeTelemetry(r, task),
      });
    }
    // Runtime cwd guard: fail loudly when the pinned directory has vanished
    // rather than silently falling back to $HOME. Skipped for builtin tasks
    // (handled above) because builtins ignore cwd entirely.
    if (task.cwd !== undefined) {
      const cwdError = checkTaskCwdAtRuntime(task.cwd);
      if (cwdError !== undefined) {
        const record = makeCwdErrorRecord(task, trigger, this.now(), cwdError);
        this.writeTelemetry(record, task);
        return record;
      }
    }
    if (executor === 'shell') {
      this.missedSlotAlerts.clear(task.taskId); // execution starts; see the invariant below
      this.idleDetector.increment();
      try {
        // Resolve shell cwd: task.cwd ?? daemon-wide sessionConfig.cwd ?? daemon-state-dir.
        // Use daemonDefaultCwd() as the last resort so shell tasks started from $HOME
        // (service-installed daemon) don't implicitly inherit the home directory as cwd.
        const shellCwd = task.cwd ?? this.options.sessionConfig?.cwd ?? daemonDefaultCwd();
        return await runShellTask(
          { ...task, cwd: shellCwd }, trigger,
          { now: this.now, writeTelemetry: (r) => this.writeTelemetry(r, task) });
      } finally { this.idleDetector.decrement(); }
    }

    // Budget gate: check subscription usage before spawning an agent session.
    // Shell and builtin tasks are never gated (they don't consume model quota).
    // Fail-open: if usage is unavailable the gate passes.
    const budgetResult = await (this.options.budgetGate ?? (() => evaluateBudgetGate({
      target: resolveDaemonUsageTarget(this.options.sessionConfig?.model, this.options.sessionConfig?.apiKey),
    })))();
    if (!budgetResult.skip) this.budgetAlerts.clear();
    else {
      const record = makeBudgetSkipRecord(task, trigger, this.now(), budgetResult);
      // Alert once per budget episode (BudgetAlertLatch), overriding the
      // task's notifyOn either way: 'always' for the first skip so the
      // operator hears about it, 'never' for the rest so a full window does
      // not page once per scheduled tick.
      const alert = this.budgetAlerts.shouldAlert(budgetResult);
      this.writeTelemetry(
        alert ? record : stampLatchSuppressed(record),
        { ...task, notifyOn: alert ? ('always' as const) : ('never' as const) },
        { responseText: formatBudgetSkipMessage(budgetResult, task.taskId, this.now()) },
      );
      return record;
    }

    // Invariant: the missed-slot streak resets only once no gate can skip this
    // slot any more. Resetting at inFlightTasks.set would let a budget skip
    // erase its own streak; resetting on the completion row would erase slots
    // skipped during the run.
    this.missedSlotAlerts.clear(task.taskId);
    return await executeAgentTask(
      {
        options: this.options,
        queueDir: leaseQueueDir,
        idleDetector: this.idleDetector,
        now: this.now,
        spawnSession: (t, tr) => spawnDaemonSession(t.taskId, buildSpawnOptions(this.options, t, tr)),
        writeTelemetry: (r, t, d) => this.writeTelemetry(r, t, d),
        shutdownSignal: this.shutdownController.signal,
        // Unregistered/replaced mid-run → no further retry attempts. Pull
        // tasks are synthetic (never in the registry) and never retry.
        isCancelled: () => trigger !== 'pull' && this.registry.get(task.taskId)?.task !== task,
        ...(this.options.retrySleep !== undefined ? { retrySleep: this.options.retrySleep } : {}),
        ...(this.options.handoffsDir !== undefined ? { handoffsDir: this.options.handoffsDir } : {}),
      }, task, trigger);
    } finally {
      this.inFlightTasks.delete(overlapKey);
      // Any non-overlap run (success or error) ends the overlap episode for
      // this task, so the next overlap will alert again.
      this.overlapAlerts.clear(overlapKey);
      // runAt one-shot: auto-disable + unregister after the run fires.
      // Guard on kind:'pass' so we don't call applyAutoDisable a second time
      // when the 'expired' branch above already called it and returned early
      // (the return exits the try body but the finally still runs).
      if (task.runAt !== undefined && gateResult?.kind === 'pass') {
        applyAutoDisable(task.taskId, (id) => this.unregister(id));
      }
    }
  }

  private telemetryPath(): string {
    return this.options.telemetryPath ?? getTelemetryPath();
  }

  private writeTelemetry(record: TelemetryRecord, task?: ScheduledTask, details?: TaskCompletionDetails): void {
    writeSchedulerTelemetry(this.telemetryPath(), this.failureStreaks, this.missedSlotAlerts, this.options.onTaskComplete, record, task, this.registry.get(record.taskId)?.task, details);
    if (!this.registry.has(record.taskId)) this.failureStreaks.forget(record.taskId);
  }

}
