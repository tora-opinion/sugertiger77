import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { VaultServiceError } from 'r2-vault-client';
import type { AccountInfo, DesktopEvent, ScheduleConfig, VaultService } from 'r2-vault-client';
import { PLAN_MONTHLY_SYNC_LIMIT, PLAN_QUOTA_BYTES } from 'r2-vault-contracts';
import { createScheduler, latestRunAt, MAX_NETWORK_RETRIES, missedRunAt, networkRetryAt, nextRunAt } from '../src/main/scheduler.js';

const originalTimezone = process.env.TZ;

beforeAll(() => { process.env.TZ = 'America/New_York'; });
afterAll(() => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
});
afterEach(() => { vi.useRealTimers(); });

const paidPlan = 'plus';
const paidAccount: AccountInfo = {
  userId: 'user',
  email: 'user@example.invalid',
  plan: paidPlan,
  subscriptionStatus: 'active',
  usage: { bytesUsed: 0, quotaBytes: PLAN_QUOTA_BYTES[paidPlan] },
  limits: {
    monthlySyncLimit: PLAN_MONTHLY_SYNC_LIMIT[paidPlan],
    syncsUsedThisMonth: 0,
    aiAddon: false,
    llmEnabled: false,
  },
};

function scheduledService(schedule: ScheduleConfig, lastBackupAt: string): VaultService {
  const result = {
    startedAt: lastBackupAt,
    finishedAt: lastBackupAt,
    uploaded: 0,
    failed: [],
    retainedVersionBytes: 0,
    warnings: [],
  };
  return {
    getConfig: vi.fn(async () => ({
      apiUrl: 'https://example.invalid', retentionDays: 0 as const, roots: 'all' as const,
      exclude: [], include: [], schedule,
      destination: { kind: 'cloud' as const },
    })),
    getStatus: vi.fn(async () => ({ running: null, lastBackup: result })),
    getSession: vi.fn(async () => ({ userId: 'user', email: 'user@example.invalid' })),
    hasKey: vi.fn(async () => true),
    getAccount: vi.fn(async () => paidAccount),
  } as unknown as VaultService;
}

function successfulScheduledBackup<T>(result: T) {
  return vi.fn(async (onStart: () => Promise<void>) => {
    await onStart();
    return result;
  });
}

describe('nextRunAt', () => {
  it('turns off scheduling and rounds hourly runs to the next local hour', () => {
    expect(nextRunAt(new Date('2026-05-02T10:30:00-04:00'), { mode: 'off' })).toBeNull();
    expect(nextRunAt(new Date('2026-05-02T10:30:00-04:00'), { mode: 'hourly' })?.toISOString())
      .toBe('2026-05-02T15:00:00.000Z');
  });

  it('moves daily runs across midnight and month boundaries using local calendar days', () => {
    const now = new Date('2026-01-31T23:59:00-05:00');
    expect(nextRunAt(now, { mode: 'daily', time: '00:05' })?.toISOString())
      .toBe('2026-02-01T05:05:00.000Z');
    expect(nextRunAt(new Date('2026-01-31T10:00:00-05:00'), { mode: 'daily', time: '09:00' })?.toISOString())
      .toBe('2026-02-01T14:00:00.000Z');
  });

  it('skips today after the scheduled minute and always returns a strictly future run', () => {
    const now = new Date('2026-04-10T09:00:00-04:00');
    expect(nextRunAt(now, { mode: 'daily', time: '09:00' })?.toISOString())
      .toBe('2026-04-11T13:00:00.000Z');
    expect(nextRunAt(new Date('2026-04-10T08:00:00-04:00'), { mode: 'daily', time: '09:00' }, '2026-04-10T13:00:00.000Z')?.toISOString())
      .toBe('2026-04-11T13:00:00.000Z');
  });

  it('handles weekly wraparound across the end of a month', () => {
    // 2026-01-31 is Saturday; weekday 1 is Monday.
    expect(nextRunAt(new Date('2026-01-31T12:00:00-05:00'), { mode: 'weekly', weekday: 1, time: '08:15' })?.toISOString())
      .toBe('2026-02-02T13:15:00.000Z');
  });

  it('moves a missing spring DST time forward and chooses the first repeated autumn time', () => {
    expect(nextRunAt(new Date('2026-03-07T12:00:00-05:00'), { mode: 'daily', time: '02:30' })?.toISOString())
      .toBe('2026-03-08T07:30:00.000Z');
    expect(nextRunAt(new Date('2026-10-31T12:00:00-04:00'), { mode: 'daily', time: '01:30' })?.toISOString())
      .toBe('2026-11-01T05:30:00.000Z');
  });

  it('handles hourly DST skips and repeated local hours', () => {
    expect(nextRunAt(new Date('2026-03-08T01:30:00-05:00'), { mode: 'hourly' })?.toISOString())
      .toBe('2026-03-08T07:00:00.000Z');
    expect(nextRunAt(new Date('2026-11-01T01:30:00-04:00'), { mode: 'hourly' })?.toISOString())
      .toBe('2026-11-01T06:00:00.000Z');
  });
});

describe('missed runs and retry calculation', () => {
  it('returns only the latest missed occurrence and respects an already completed run', () => {
    const now = new Date('2026-04-12T11:00:00-04:00');
    const schedule = { mode: 'daily', time: '09:00' } as const;
    expect(latestRunAt(now, schedule)?.toISOString()).toBe('2026-04-12T13:00:00.000Z');
    expect(missedRunAt(now, schedule)?.toISOString()).toBe('2026-04-12T13:00:00.000Z');
    expect(missedRunAt(now, schedule, '2026-04-12T13:01:00.000Z')).toBeNull();
    expect(missedRunAt(now, schedule, '2026-04-12T12:59:00.000Z')?.toISOString()).toBe('2026-04-12T13:00:00.000Z');
  });

  it('retries network failures every 15 minutes at most three times', () => {
    const failedAt = new Date('2026-04-12T15:00:00.000Z');
    expect(MAX_NETWORK_RETRIES).toBe(3);
    expect(networkRetryAt(failedAt, 1)?.toISOString()).toBe('2026-04-12T15:15:00.000Z');
    expect(networkRetryAt(failedAt, 3)?.toISOString()).toBe('2026-04-12T15:15:00.000Z');
    expect(networkRetryAt(failedAt, 4)).toBeNull();
  });
});

describe('scheduler timer', () => {
  it.each([true, false])('delegates disk schedules to backup even without cloud preflight (connected=%s)', async (connected) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-disk-schedule-'));
    const schedule = { mode: 'daily', time: '09:00' } as const;
    const service = scheduledService(schedule, '2026-04-11T13:00:00.000Z');
    const config = await service.getConfig();
    const destination = { kind: 'disk', path: join(dataDir, 'disk') } as const;
    service.getConfig = vi.fn(async () => ({ ...config, destination }));
    service.getSession = vi.fn(async () => { throw new VaultServiceError('network', 'Offline'); });
    const runScheduledBackup = vi.fn(async (onStart: () => Promise<void>) => {
      await onStart();
      if (!connected) throw new VaultServiceError('destination_unavailable', 'Disk disconnected');
      return (await service.getStatus()).lastBackup!;
    });
    const emit = vi.fn();
    const scheduler = createScheduler({
      service, dataDir, isBusy: () => false, isOnBatteryPower: () => false, runScheduledBackup, emit,
      now: () => new Date('2026-04-12T15:00:00.000Z'),
    });
    try {
      await scheduler.start();
      expect(service.getSession).not.toHaveBeenCalled();
      expect(service.getAccount).not.toHaveBeenCalled();
      expect(runScheduledBackup).toHaveBeenCalledOnce();
      const failures = emit.mock.calls.flat().filter((event) => event.type === 'backup-failed');
      expect(failures).toEqual(connected ? [] : [expect.objectContaining({ code: 'destination_unavailable', trigger: 'schedule' })]);
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('rearms after the 24-hour wake and runs weekly schedules through two continuous weeks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-weekly-rearm-'));
    const result = {
      startedAt: '2026-04-06T15:00:00.000Z', finishedAt: '2026-04-06T15:00:01.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    const service = scheduledService({ mode: 'weekly', weekday: 1, time: '11:00' }, '2026-04-06T15:00:00.000Z');
    let returnedRuns = 0;
    let completedStatusRuns = 0;
    const completionWaiters: Array<() => void> = [];
    const waitForRunCompletion = () => new Promise<void>((resolve) => { completionWaiters.push(resolve); });
    const runScheduledBackup = vi.fn(async (onStart: () => Promise<void>) => {
      await onStart();
      returnedRuns += 1;
      return result;
    });
    const scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => false,
      isOnBatteryPower: () => false,
      runScheduledBackup,
      emit: (event) => {
        if (event.type === 'status' && completedStatusRuns < returnedRuns) {
          completedStatusRuns += 1;
          completionWaiters.shift()?.();
        }
      },
    });
    try {
      await scheduler.start();

      // The capped timer wakes one minute before the next weekly point. It
      // must rearm rather than treating the previous week's point as handled.
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(runScheduledBackup).not.toHaveBeenCalled();
      const firstCompletion = waitForRunCompletion();
      await vi.advanceTimersByTimeAsync(60_000);
      await firstCompletion;
      await vi.advanceTimersByTimeAsync(0);
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
      expect(scheduler.nextRunAt()?.toISOString()).toBe('2026-04-20T15:00:00.000Z');
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      for (let day = 0; day < 6; day += 1) {
        await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      }
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
      const secondCompletion = waitForRunCompletion();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      await secondCompletion;
      expect(runScheduledBackup).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('runs one catch-up for the latest missed daily point, even after another resume', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T11:00:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-catchup-'));
    const result = {
      startedAt: '2026-04-12T14:00:00.000Z', finishedAt: '2026-04-12T15:00:00.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    const service = {
      getConfig: vi.fn(async () => ({
        apiUrl: 'https://example.invalid', retentionDays: 0 as const, roots: 'all' as const,
        exclude: [], include: [], schedule: { mode: 'daily' as const, time: '09:00' },
        destination: { kind: 'cloud' as const },
      })),
      getStatus: vi.fn(async () => ({ running: null, lastBackup: { ...result, finishedAt: '2026-04-11T12:00:00.000Z' } })),
      getSession: vi.fn(async () => ({ userId: 'user', email: 'user@example.invalid' })),
      hasKey: vi.fn(async () => true),
      getAccount: vi.fn(async () => paidAccount),
    } as unknown as VaultService;
    const runScheduledBackup = successfulScheduledBackup(result);
    const scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => false,
      isOnBatteryPower: () => false,
      runScheduledBackup,
      emit: () => {},
    });
    try {
      await scheduler.start();
      await scheduler.onResume();
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('skips an hourly schedule on battery power and runs it at the next hour on AC', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-battery-'));
    const result = {
      startedAt: '2026-04-12T14:59:00.000Z', finishedAt: '2026-04-12T15:00:00.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    let onBattery = true;
    const service = {
      getConfig: vi.fn(async () => ({
        apiUrl: 'https://example.invalid', retentionDays: 0 as const, roots: 'all' as const,
        exclude: [], include: [], schedule: { mode: 'hourly' as const },
        destination: { kind: 'cloud' as const },
      })),
      getStatus: vi.fn(async () => ({ running: null, lastBackup: { ...result, finishedAt: '2026-04-12T14:30:00.000Z' } })),
      getSession: vi.fn(async () => ({ userId: 'user', email: 'user@example.invalid' })),
      hasKey: vi.fn(async () => true),
      getAccount: vi.fn(async () => paidAccount),
    } as unknown as VaultService;
    const runScheduledBackup = successfulScheduledBackup(result);
    const statuses: Array<() => void> = [];
    const scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => false,
      isOnBatteryPower: () => onBattery,
      runScheduledBackup,
      emit: (event) => {
        if (event.type === 'status') statuses.shift()?.();
      },
    });
    const waitForStatus = () => new Promise<void>((resolve) => { statuses.push(resolve); });
    try {
      await scheduler.start();
      let nextStatus = waitForStatus();
      await vi.advanceTimersByTimeAsync(60_000);
      await nextStatus;
      expect(runScheduledBackup).not.toHaveBeenCalled();
      onBattery = false;
      nextStatus = waitForStatus();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await nextStatus;
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('runs daily schedules on battery power', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-daily-battery-'));
    const result = {
      startedAt: '2026-04-12T14:59:00.000Z', finishedAt: '2026-04-12T15:00:00.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    const service = {
      getConfig: vi.fn(async () => ({
        apiUrl: 'https://example.invalid', retentionDays: 0 as const, roots: 'all' as const,
        exclude: [], include: [], schedule: { mode: 'daily' as const, time: '11:00' },
        destination: { kind: 'cloud' as const },
      })),
      getStatus: vi.fn(async () => ({ running: null, lastBackup: { ...result, finishedAt: '2026-04-12T13:30:00.000Z' } })),
      getSession: vi.fn(async () => ({ userId: 'user', email: 'user@example.invalid' })),
      hasKey: vi.fn(async () => true),
      getAccount: vi.fn(async () => paidAccount),
    } as unknown as VaultService;
    const runScheduledBackup = successfulScheduledBackup(result);
    const statuses: Array<() => void> = [];
    const scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => false,
      isOnBatteryPower: () => true,
      runScheduledBackup,
      emit: (event) => {
        if (event.type === 'status') statuses.shift()?.();
      },
    });
    const waitForStatus = () => new Promise<void>((resolve) => { statuses.push(resolve); });
    try {
      await scheduler.start();
      const nextStatus = waitForStatus();
      await vi.advanceTimersByTimeAsync(60_000);
      await nextStatus;
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('skips exhausted Free runs without failure notifications and runs again when a sync is available', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-free-schedule-'));
    const service = scheduledService({ mode: 'hourly' }, '2026-04-12T14:30:00.000Z');
    let syncsUsedThisMonth = 1;
    service.getAccount = vi.fn(async (): Promise<AccountInfo> => ({
      ...paidAccount,
      plan: 'free',
      limits: { monthlySyncLimit: 1, syncsUsedThisMonth, aiAddon: false, llmEnabled: false },
    }));
    const result = (await service.getStatus()).lastBackup!;
    const runScheduledBackup = successfulScheduledBackup(result);
    let statusPublished: (() => void) | undefined;
    const emit = vi.fn((event: DesktopEvent) => {
      if (event.type === 'status') statusPublished?.();
    });
    const scheduler = createScheduler({
      service, dataDir, isBusy: () => false, isOnBatteryPower: () => false, runScheduledBackup, emit,
    });
    async function advanceToNextRun(milliseconds: number) {
      const status = new Promise<void>((resolve) => { statusPublished = resolve; });
      await vi.advanceTimersByTimeAsync(milliseconds);
      await status;
    }
    try {
      await scheduler.start();
      await advanceToNextRun(60_000);
      await advanceToNextRun(60 * 60_000);
      expect(runScheduledBackup).not.toHaveBeenCalled();
      expect(emit.mock.calls.flat().every((event) => event.type === 'status')).toBe(true);
      const saved = JSON.parse(await readFile(join(dataDir, 'scheduler-state.json'), 'utf8'));
      expect(saved).toEqual({ lastSkippedAt: '2026-04-12T16:00:00.000Z' });

      syncsUsedThisMonth = 0;
      await advanceToNextRun(60 * 60_000);
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('retries a scheduled network failure three times, then waits for the next hourly run', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-scheduler-'));
    const result = {
      startedAt: '2026-04-12T14:59:00.000Z', finishedAt: '2026-04-12T14:59:01.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    const service = {
      getConfig: vi.fn(async () => ({
        apiUrl: 'https://example.invalid', retentionDays: 0 as const, roots: 'all' as const,
        exclude: [], include: [], schedule: { mode: 'hourly' as const },
        destination: { kind: 'cloud' as const },
      })),
      getStatus: vi.fn(async () => ({ running: null, lastBackup: { ...result, finishedAt: '2026-04-12T14:30:00.000Z' } })),
      getSession: vi.fn(async () => ({ userId: 'user', email: 'user@example.invalid' })),
      hasKey: vi.fn(async () => true),
      getAccount: vi.fn(async () => paidAccount),
    } as unknown as VaultService;
    const runScheduledBackup = vi.fn(async (onStart: () => Promise<void>) => {
      await onStart();
      throw new VaultServiceError('network', 'Network unavailable.');
    });
    const events: unknown[] = [];
    const statusWaiters: Array<() => void> = [];
    const waitForStatus = () => new Promise<void>((resolve) => { statusWaiters.push(resolve); });
    const scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => false,
      isOnBatteryPower: () => false,
      runScheduledBackup,
      emit: (event) => {
        events.push(event);
        if ((event as { type?: string }).type === 'status') statusWaiters.shift()?.();
      },
    });
    try {
      await scheduler.start();
      let nextStatus = waitForStatus();
      await vi.advanceTimersByTimeAsync(60_000);
      await nextStatus;
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
      for (let retry = 0; retry < 3; retry += 1) {
        nextStatus = waitForStatus();
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        await nextStatus;
      }
      expect(runScheduledBackup).toHaveBeenCalledTimes(4);
      expect(events.filter((event) => (event as { type?: string }).type === 'backup-failed')).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(runScheduledBackup).toHaveBeenCalledTimes(4);
      const message = 'マニフェスト書き込み回数の上限に達しました。';
      runScheduledBackup.mockImplementationOnce(async (onStart) => {
        await onStart();
        throw new VaultServiceError('upload_limit_exceeded', message, 'manifest');
      });
      nextStatus = waitForStatus();
      await vi.advanceTimersByTimeAsync(60_000);
      await nextStatus;
      expect(runScheduledBackup).toHaveBeenCalledTimes(5);
      expect(events).toContainEqual({
        type: 'backup-failed', code: 'upload_limit_exceeded', message, limitScope: 'manifest', trigger: 'schedule',
      });
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps a due point pending while busy, then starts it once and records start separately from completion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-busy-'));
    const result = {
      startedAt: '2026-04-12T15:05:00.000Z', finishedAt: '2026-04-12T15:05:01.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    const service = scheduledService({ mode: 'daily', time: '11:00' }, '2026-04-11T16:00:00.000Z');
    let busy = true;
    let runReturned = false;
    let signalCompletionStatus!: () => void;
    const runScheduledBackup = vi.fn(async (onStart: () => Promise<void>) => {
      await onStart();
      runReturned = true;
      return result;
    });
    const scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => busy,
      isOnBatteryPower: () => false,
      runScheduledBackup,
      emit: (event) => {
        if (runReturned && event.type === 'status') signalCompletionStatus();
      },
    });
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runScheduledBackup).not.toHaveBeenCalled();
      const pendingState = await readFile(join(dataDir, 'scheduler-state.json'), 'utf8').catch(() => '{}');
      expect(JSON.parse(pendingState)).not.toHaveProperty('lastAttemptAt');

      busy = false;
      const completionStatus = new Promise<void>((resolve) => { signalCompletionStatus = resolve; });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await completionStatus;
      await scheduler.onResume();
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
      const state = JSON.parse(await readFile(join(dataDir, 'scheduler-state.json'), 'utf8')) as Record<string, unknown>;
      expect(state.lastAttemptAt).toBe('2026-04-12T15:05:00.000Z');
      expect(state.lastScheduledAt).toBe('2026-04-12T15:00:00.000Z');
      expect(state.lastCompletedAt).toBe('2026-04-12T15:05:00.000Z');
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('coalesces busy hourly points and runs the latest one after the next point passes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-busy-hourly-'));
    const result = {
      startedAt: '2026-04-12T16:05:00.000Z', finishedAt: '2026-04-12T16:05:01.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    const service = scheduledService({ mode: 'hourly' }, '2026-04-12T14:30:00.000Z');
    let busy = true;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let scheduledPointAtStart: unknown;
    let runReturned = false;
    let signalCompletion!: () => void;
    const completion = new Promise<void>((resolve) => { signalCompletion = resolve; });
    const runScheduledBackup = vi.fn(async (onStart: () => Promise<void>) => {
      await onStart();
      const persisted = JSON.parse(await readFile(join(dataDir, 'scheduler-state.json'), 'utf8')) as Record<string, unknown>;
      scheduledPointAtStart = persisted.lastScheduledAt;
      signalStarted();
      runReturned = true;
      return result;
    });
    const scheduler = createScheduler({
      service,
      dataDir,
      isBusy: () => busy,
      isOnBatteryPower: () => false,
      runScheduledBackup,
      emit: (event) => {
        if (runReturned && event.type === 'status') signalCompletion();
      },
    });
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(62 * 60_000);
      expect(runScheduledBackup).not.toHaveBeenCalled();
      busy = false;
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await started;
      await completion;
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
      expect(scheduledPointAtStart).toBe('2026-04-12T16:00:00.000Z');
    } finally {
      scheduler.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('does not replay a start that was persisted immediately before a process restart', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-12T10:59:00-04:00'));
    const dataDir = await mkdtemp(join(tmpdir(), 'r2-vault-restart-started-'));
    const result = {
      startedAt: '2026-04-12T15:00:00.000Z', finishedAt: '2026-04-12T15:00:01.000Z',
      uploaded: 1, failed: [], retainedVersionBytes: 0, warnings: [],
    };
    const service = scheduledService({ mode: 'daily', time: '11:00' }, '2026-04-11T16:00:00.000Z');
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const runScheduledBackup = vi.fn(async (onStart: () => Promise<void>) => {
      await onStart();
      signalStarted();
      return new Promise<typeof result>(() => undefined);
    });
    const first = createScheduler({
      service,
      dataDir,
      isBusy: () => false,
      isOnBatteryPower: () => false,
      runScheduledBackup,
      emit: () => undefined,
    });
    const restarted = createScheduler({
      service,
      dataDir,
      isBusy: () => false,
      isOnBatteryPower: () => false,
      runScheduledBackup,
      emit: () => undefined,
    });
    try {
      await first.start();
      await vi.advanceTimersByTimeAsync(60_000);
      await started;
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
      const persisted = JSON.parse(await readFile(join(dataDir, 'scheduler-state.json'), 'utf8')) as Record<string, unknown>;
      expect(persisted.lastAttemptAt).toBe('2026-04-12T15:00:00.000Z');
      expect(persisted).not.toHaveProperty('lastCompletedAt');

      first.stop();
      await restarted.start();
      expect(runScheduledBackup).toHaveBeenCalledTimes(1);
    } finally {
      first.stop();
      restarted.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
