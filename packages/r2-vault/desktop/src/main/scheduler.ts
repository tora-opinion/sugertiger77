import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSubscriptionUsable } from 'r2-vault-contracts';
import { hasReachedMonthlySyncLimit, VaultServiceError } from 'r2-vault-client';
import type { BackupResult, DesktopEvent, RunStatus, ScheduleConfig, VaultService } from 'r2-vault-client';

const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
const BUSY_RECHECK_MS = 5 * MINUTE_MS;
const NETWORK_RETRY_MS = 15 * MINUTE_MS;
export const MAX_NETWORK_RETRIES = 3;

interface PersistedSchedulerState {
  /** Wall-clock time when the backup operation actually began. */
  lastAttemptAt?: string;
  /** Wall-clock time when that attempt settled, whether it succeeded or failed. */
  lastCompletedAt?: string;
  /** Schedule point claimed by the most recently started attempt. */
  lastScheduledAt?: string;
  /** Schedule point intentionally skipped before starting (for example, on battery). */
  lastSkippedAt?: string;
  retryAt?: string;
  retryCount?: number;
}

export interface SchedulerTimerApi {
  setTimeout(callback: () => void, delayMs: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
}

export interface SchedulerDeps {
  service: Pick<VaultService, 'getConfig' | 'getStatus' | 'getSession' | 'hasKey' | 'getAccount'>;
  dataDir: string;
  isBusy(): boolean;
  isOnBatteryPower(): boolean;
  runScheduledBackup(onStart: () => Promise<void>): Promise<BackupResult>;
  emit(event: DesktopEvent): void;
  now?: () => Date;
  timers?: SchedulerTimerApi;
}

export interface Scheduler {
  start(): Promise<void>;
  stop(): void;
  onResume(): Promise<void>;
  updateSchedule(schedule: ScheduleConfig): Promise<void>;
  noteBackupFinished(finishedAt: string): void;
  nextRunAt(now?: Date): Date | null;
}

function isValidDate(value: Date): boolean {
  return Number.isFinite(value.getTime());
}

function parseTimestamp(value: string | Date | undefined): number | undefined {
  if (value === undefined) return undefined;
  const result = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(result) ? result : undefined;
}

function parseTime(value: unknown): { hour: number; minute: number } | null {
  if (typeof value !== 'string') return null;
  const match = /^(?:([01]\d|2[0-3])):([0-5]\d)$/.exec(value);
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

function dateWithLocalTime(day: Date, hour: number, minute: number): Date {
  // Date normalizes a nonexistent local time during the spring DST jump forward.
  // For a repeated time in autumn, the platform's earlier occurrence is used.
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0);
}

function shiftCalendarDay(day: Date, offset: number): Date {
  const shifted = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  shifted.setDate(shifted.getDate() + offset);
  return shifted;
}

function makeOccurrence(day: Date, schedule: ScheduleConfig): Date | null {
  if (schedule.mode === 'daily') {
    const time = parseTime(schedule.time);
    return time ? dateWithLocalTime(day, time.hour, time.minute) : null;
  }
  if (schedule.mode === 'weekly') {
    if (!Number.isInteger(schedule.weekday) || schedule.weekday < 0 || schedule.weekday > 6) return null;
    const time = parseTime(schedule.time);
    return time ? dateWithLocalTime(day, time.hour, time.minute) : null;
  }
  return null;
}

function latestHourlyOccurrenceAtOrBefore(nowMs: number): Date | null {
  // Walk local minute boundaries so repeated DST hours are both considered and
  // skipped wall-clock hours are never invented.
  let cursor = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  for (let steps = 0; steps <= 4 * 60; steps += 1, cursor -= MINUTE_MS) {
    const candidate = new Date(cursor);
    if (candidate.getMinutes() === 0 && candidate.getSeconds() === 0 && candidate.getMilliseconds() === 0) {
      return candidate;
    }
  }
  return null;
}

function nextHourlyOccurrence(nowMs: number, afterMs: number): Date | null {
  let cursor = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let steps = 0; steps <= 4 * 60; steps += 1, cursor += MINUTE_MS) {
    const candidate = new Date(cursor);
    if (cursor > nowMs && cursor > afterMs && candidate.getMinutes() === 0
      && candidate.getSeconds() === 0 && candidate.getMilliseconds() === 0) {
      return candidate;
    }
  }
  return null;
}

/** Returns the latest scheduled instant at or before now, if one exists. */
export function latestRunAt(now: Date, schedule: ScheduleConfig): Date | null {
  if (!isValidDate(now) || schedule.mode === 'off') return null;
  if (schedule.mode === 'hourly') return latestHourlyOccurrenceAtOrBefore(now.getTime());
  if (schedule.mode !== 'daily' && schedule.mode !== 'weekly') return null;

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = shiftCalendarDay(today, -offset);
    if (schedule.mode === 'weekly' && day.getDay() !== schedule.weekday) continue;
    const candidate = makeOccurrence(day, schedule);
    if (candidate && candidate.getTime() <= now.getTime()) return candidate;
  }
  return null;
}

/** Pure local-time schedule calculation. The returned instant is strictly after now and lastRunAt. */
export function nextRunAt(now: Date, schedule: ScheduleConfig, lastRunAt?: Date | string): Date | null {
  if (!isValidDate(now) || schedule.mode === 'off') return null;
  const nowMs = now.getTime();
  const lastMs = parseTimestamp(lastRunAt) ?? Number.NEGATIVE_INFINITY;
  const afterMs = Math.max(nowMs, lastMs);

  if (schedule.mode === 'hourly') return nextHourlyOccurrence(nowMs, lastMs);
  if (schedule.mode !== 'daily' && schedule.mode !== 'weekly') return null;

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = shiftCalendarDay(today, offset);
    if (schedule.mode === 'weekly' && day.getDay() !== schedule.weekday) continue;
    const candidate = makeOccurrence(day, schedule);
    if (candidate && candidate.getTime() > afterMs) return candidate;
  }
  return null;
}

/** Returns one catch-up instant only when the latest schedule point was missed. */
export function missedRunAt(now: Date, schedule: ScheduleConfig, lastRunAt?: Date | string): Date | null {
  const latest = latestRunAt(now, schedule);
  if (!latest) return null;
  const lastMs = parseTimestamp(lastRunAt);
  return lastMs === undefined || latest.getTime() > lastMs ? latest : null;
}

/** The retry number is 1-based; the initial failed attempt is retry number 0. */
export function networkRetryAt(failedAt: Date, retryNumber: number): Date | null {
  if (!isValidDate(failedAt) || !Number.isInteger(retryNumber)
    || retryNumber < 1 || retryNumber > MAX_NETWORK_RETRIES) return null;
  return new Date(failedAt.getTime() + NETWORK_RETRY_MS);
}

function laterTimestamp(...values: Array<string | undefined>): string | undefined {
  const valid = values
    .map((value) => ({ value, timestamp: value === undefined ? Number.NEGATIVE_INFINITY : Date.parse(value) }))
    .filter((item) => Number.isFinite(item.timestamp))
    .sort((a, b) => b.timestamp - a.timestamp);
  return valid[0]?.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeFailure(error: unknown): Pick<Extract<DesktopEvent, { type: 'backup-failed' }>, 'code' | 'message' | 'limitScope'> {
  if (error instanceof VaultServiceError) {
    return {
      code: error.code, message: error.message.slice(0, 500) || 'Backup failed.',
      ...(error.limitScope ? { limitScope: error.limitScope } : {}),
    };
  }
  return { code: 'internal', message: 'Backup failed because of an internal error.' };
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const now = deps.now ?? (() => new Date());
  const timers: SchedulerTimerApi = deps.timers ?? {
    setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay) as unknown as NodeJS.Timeout,
    clearTimeout: (handle) => globalThis.clearTimeout(handle),
  };
  const statePath = join(deps.dataDir, 'scheduler-state.json');
  let schedule: ScheduleConfig = { mode: 'off' };
  let state: PersistedSchedulerState = {};
  let lastBackupAt: string | undefined;
  let scheduleTimer: NodeJS.Timeout | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let stopped = true;
  let retryGeneration = 0;
  let busyRecheckAt: Date | undefined;

  async function persistState(): Promise<void> {
    await mkdir(dirname(statePath), { recursive: true });
    const temporaryPath = `${statePath}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporaryPath, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(state), 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporaryPath, statePath);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function loadState(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(statePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)
        || (parsed.lastAttemptAt !== undefined && (typeof parsed.lastAttemptAt !== 'string' || !Number.isFinite(Date.parse(parsed.lastAttemptAt))))
        || (parsed.lastCompletedAt !== undefined && (typeof parsed.lastCompletedAt !== 'string' || !Number.isFinite(Date.parse(parsed.lastCompletedAt))))
        || (parsed.lastScheduledAt !== undefined && (typeof parsed.lastScheduledAt !== 'string' || !Number.isFinite(Date.parse(parsed.lastScheduledAt))))
        || (parsed.lastSkippedAt !== undefined && (typeof parsed.lastSkippedAt !== 'string' || !Number.isFinite(Date.parse(parsed.lastSkippedAt))))
        || (parsed.retryAt !== undefined && (typeof parsed.retryAt !== 'string' || !Number.isFinite(Date.parse(parsed.retryAt))))
        || (parsed.retryCount !== undefined && (typeof parsed.retryCount !== 'number'
          || !Number.isInteger(parsed.retryCount) || parsed.retryCount < 1 || parsed.retryCount > MAX_NETWORK_RETRIES))) {
        return;
      }
      state = {
        ...(typeof parsed.lastAttemptAt === 'string' && typeof parsed.lastScheduledAt === 'string'
          ? { lastAttemptAt: parsed.lastAttemptAt }
          : {}),
        ...(typeof parsed.lastCompletedAt === 'string' ? { lastCompletedAt: parsed.lastCompletedAt } : {}),
        ...(typeof parsed.lastScheduledAt === 'string'
          ? { lastScheduledAt: parsed.lastScheduledAt }
          // Older state files used lastAttemptAt for the scheduled point.
          : typeof parsed.lastAttemptAt === 'string' ? { lastScheduledAt: parsed.lastAttemptAt } : {}),
        ...(typeof parsed.lastSkippedAt === 'string' ? { lastSkippedAt: parsed.lastSkippedAt } : {}),
        ...(typeof parsed.retryAt === 'string' ? { retryAt: parsed.retryAt } : {}),
        ...(typeof parsed.retryCount === 'number' ? { retryCount: parsed.retryCount } : {}),
      };
    } catch {
      state = {};
    }
  }

  function latestKnownRunAt(): string | undefined {
    return laterTimestamp(state.lastScheduledAt, state.lastSkippedAt, lastBackupAt);
  }

  function clearScheduleTimer(): void {
    if (scheduleTimer !== undefined) timers.clearTimeout(scheduleTimer);
    scheduleTimer = undefined;
  }

  function clearRetryTimer(): void {
    retryGeneration += 1;
    if (retryTimer !== undefined) timers.clearTimeout(retryTimer);
    retryTimer = undefined;
  }

  function nextRunAtForStatus(at = now()): Date | null {
    return nextRunAt(at, schedule, latestKnownRunAt());
  }

  async function publishStatus(): Promise<void> {
    try {
      const status = await deps.service.getStatus();
      if (status.lastBackup?.finishedAt) {
        lastBackupAt = laterTimestamp(lastBackupAt, status.lastBackup.finishedAt);
      }
      const next = nextRunAtForStatus();
      const nextStatus: RunStatus = { ...status, ...(next ? { nextRunAt: next.toISOString() } : {}) };
      if (!next) delete nextStatus.nextRunAt;
      deps.emit({ type: 'status', status: nextStatus });
    } catch {
      // Status refresh is best-effort and must not interrupt scheduled backups.
    }
  }

  function arm(): void {
    clearScheduleTimer();
    if (stopped || schedule.mode === 'off') return;
    const next = nextRunAtForStatus();
    const nowMs = now().getTime();
    const scheduleDelay = next ? Math.min(Math.max(next.getTime() - nowMs, 0), 24 * HOUR_MS) : Number.POSITIVE_INFINITY;
    const busyDelay = busyRecheckAt ? Math.max(busyRecheckAt.getTime() - nowMs, 0) : Number.POSITIVE_INFINITY;
    const delay = Math.min(scheduleDelay, busyDelay);
    if (!Number.isFinite(delay)) return;
    scheduleTimer = timers.setTimeout(() => {
      scheduleTimer = undefined;
      if (busyRecheckAt && busyRecheckAt.getTime() <= now().getTime()) busyRecheckAt = undefined;
      void handleScheduledTime().catch(() => undefined).finally(() => arm());
    }, delay);
    scheduleTimer?.unref?.();
  }

  async function checkPrerequisites(): Promise<boolean> {
    // The service checks the disk and the paid entitlement, including its offline grace period.
    if ((await deps.service.getConfig()).destination.kind === 'disk') return false;
    if (!(await deps.service.getSession())) throw new VaultServiceError('not_signed_in', 'Sign in before scheduled backup.');
    if (!(await deps.service.hasKey())) throw new VaultServiceError('no_key', 'Set up a recovery key before scheduled backup.');
    const account = await deps.service.getAccount();
    if (!isSubscriptionUsable(account.subscriptionStatus)) {
      throw new VaultServiceError('subscription_inactive', 'An active subscription is required for scheduled backup.');
    }
    return hasReachedMonthlySyncLimit(account);
  }

  async function deferBusyAttempt(scheduledAt: Date, retryCount: number): Promise<void> {
    const recheckAt = new Date(now().getTime() + BUSY_RECHECK_MS);
    if (retryCount > 0) {
      state = { ...state, retryAt: recheckAt.toISOString(), retryCount };
      await persistState();
      armRetryTimer(recheckAt, scheduledAt, retryCount);
    } else {
      // Do not consume the schedule point. A later check uses the latest due
      // point, so long busy periods coalesce instead of replaying every point.
      busyRecheckAt = recheckAt;
    }
    await publishStatus();
  }

  async function executeAttempt(scheduledAt: Date, retryCount: number): Promise<void> {
    if (stopped) return;
    if (deps.isBusy()) {
      await deferBusyAttempt(scheduledAt, retryCount);
      return;
    }
    const skipAttempt = async (): Promise<void> => {
      state = { ...state, lastSkippedAt: scheduledAt.toISOString(), retryAt: undefined, retryCount: undefined };
      busyRecheckAt = undefined;
      await persistState();
      await publishStatus();
    };
    if (schedule.mode === 'hourly' && deps.isOnBatteryPower()) {
      await skipAttempt();
      return;
    }

    let started = false;
    const previousState = state;
    try {
      if (await checkPrerequisites()) {
        await skipAttempt();
        return;
      }
      if (deps.isBusy()) {
        await deferBusyAttempt(scheduledAt, retryCount);
        return;
      }
      const markStarted = async (): Promise<void> => {
        const attemptAt = now().toISOString();
        state = {
          ...state,
          lastAttemptAt: attemptAt,
          lastScheduledAt: scheduledAt.toISOString(),
          lastCompletedAt: undefined,
          retryAt: undefined,
          retryCount: undefined,
        };
        busyRecheckAt = undefined;
        try {
          await persistState();
          started = true;
        } catch (error) {
          state = previousState;
          throw error;
        }
      };

      await deps.runScheduledBackup(markStarted);
      if (!started) throw new Error('Scheduled backup did not report its start.');
      state = { ...state, lastCompletedAt: now().toISOString(), retryAt: undefined, retryCount: undefined };
      await persistState();
      await publishStatus();
    } catch (error) {
      if (error instanceof VaultServiceError && error.code === 'busy' && !started) {
        state = previousState;
        await deferBusyAttempt(scheduledAt, retryCount);
        return;
      }
      const failure = safeFailure(error);
      deps.emit({ type: 'backup-failed', ...failure, trigger: 'schedule' });
      if (started) {
        state = { ...state, lastCompletedAt: now().toISOString() };
      } else {
        // Preflight failures do not count as attempts, but are recorded as a
        // handled schedule point to avoid replaying the same failure on launch.
        state = { ...state, lastSkippedAt: scheduledAt.toISOString() };
      }
      const nextRetryNumber = retryCount + 1;
      const retryAt = failure.code === 'network' ? networkRetryAt(now(), nextRetryNumber) : null;
      if (retryAt) {
        state = { ...state, retryAt: retryAt.toISOString(), retryCount: nextRetryNumber };
        await persistState();
        armRetryTimer(retryAt, scheduledAt, nextRetryNumber);
      } else {
        state = { ...state, retryAt: undefined, retryCount: undefined };
        await persistState();
      }
      await publishStatus();
    }
  }

  function armRetryTimer(retryAt: Date, scheduledAt: Date, retryCount: number): void {
    clearRetryTimer();
    if (stopped) return;
    const generation = retryGeneration;
    const delay = Math.max(0, retryAt.getTime() - now().getTime());
    retryTimer = timers.setTimeout(() => {
      retryTimer = undefined;
      if (generation !== retryGeneration || stopped) return;
      void executeAttempt(scheduledAt, retryCount).catch(() => undefined).finally(() => arm());
    }, delay);
    retryTimer?.unref?.();
  }

  async function consumeScheduledTime(scheduledAt: Date): Promise<void> {
    if (stopped) return;
    if (scheduledAt.getTime() <= (parseTimestamp(latestKnownRunAt()) ?? Number.NEGATIVE_INFINITY)) {
      if (busyRecheckAt && busyRecheckAt.getTime() <= now().getTime()) busyRecheckAt = undefined;
      return;
    }
    clearRetryTimer();
    if (state.retryAt !== undefined || state.retryCount !== undefined) {
      state = { ...state, retryAt: undefined, retryCount: undefined };
      await persistState();
    }
    if (deps.isBusy()) {
      await deferBusyAttempt(scheduledAt, 0);
      return;
    }
    await executeAttempt(scheduledAt, 0);
  }

  async function handleScheduledTime(): Promise<void> {
    if (stopped) return;
    const due = latestRunAt(now(), schedule);
    if (due) await consumeScheduledTime(due);
  }

  async function catchUp(): Promise<void> {
    if (stopped || schedule.mode === 'off') return;
    const missed = missedRunAt(now(), schedule, latestKnownRunAt());
    if (missed) await consumeScheduledTime(missed);
  }

  return {
    async start() {
      if (!stopped) return;
      stopped = false;
      await loadState();
      const config = await deps.service.getConfig();
      schedule = config.schedule;
      const status = await deps.service.getStatus();
      lastBackupAt = status.lastBackup?.finishedAt;

      if (state.retryAt && state.retryCount && schedule.mode !== 'off') {
        const retryAt = new Date(state.retryAt);
        const retryScheduledAt = state.lastScheduledAt ?? state.lastSkippedAt;
        const lastAttempt = retryScheduledAt ? new Date(retryScheduledAt) : now();
        armRetryTimer(retryAt, lastAttempt, state.retryCount);
      } else {
        await catchUp();
      }
      arm();
      await publishStatus();
    },
    stop() {
      stopped = true;
      clearScheduleTimer();
      clearRetryTimer();
      busyRecheckAt = undefined;
    },
    async onResume() {
      if (stopped) return;
      await catchUp();
      if (state.retryAt && state.retryCount && Date.parse(state.retryAt) <= now().getTime()) {
        const retryScheduledAt = state.lastScheduledAt ?? state.lastSkippedAt;
        const scheduledAt = retryScheduledAt ? new Date(retryScheduledAt) : now();
        armRetryTimer(now(), scheduledAt, state.retryCount);
      }
      arm();
      await publishStatus();
    },
    async updateSchedule(nextSchedule) {
      const changed = JSON.stringify(schedule) !== JSON.stringify(nextSchedule);
      schedule = nextSchedule;
      if (changed) {
        busyRecheckAt = undefined;
        clearRetryTimer();
        state = { ...state, retryAt: undefined, retryCount: undefined };
        await persistState();
      }
      arm();
      await publishStatus();
    },
    noteBackupFinished(finishedAt) {
      if (Number.isFinite(Date.parse(finishedAt))) {
        lastBackupAt = laterTimestamp(lastBackupAt, finishedAt);
        void publishStatus();
      }
    },
    nextRunAt(at = now()) {
      return nextRunAtForStatus(at);
    },
  };
}
