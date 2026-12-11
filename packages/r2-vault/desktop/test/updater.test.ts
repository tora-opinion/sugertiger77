import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { UpdaterDependencies, UpdateState } from '../src/main/updater.js';
import { setupAutoUpdate } from '../src/main/updater.js';

interface ScheduledTask {
  callback: () => void;
  delayMs: number;
}

function fakeTimers() {
  const timeouts: ScheduledTask[] = [];
  const intervals: ScheduledTask[] = [];
  const timeoutHandle = { timer: 'timeout' } as unknown as ReturnType<typeof setTimeout>;
  const intervalHandle = { timer: 'interval' } as unknown as ReturnType<typeof setInterval>;
  const timers = {
    timeouts,
    intervals,
    setTimeout: vi.fn((callback: () => void, delayMs: number) => {
      timeouts.push({ callback, delayMs });
      return timeoutHandle;
    }) as unknown as typeof setTimeout,
    setInterval: vi.fn((callback: () => void, delayMs: number) => {
      intervals.push({ callback, delayMs });
      return intervalHandle;
    }) as unknown as typeof setInterval,
    clearTimeout: vi.fn() as unknown as typeof clearTimeout,
    clearInterval: vi.fn() as unknown as typeof clearInterval,
  };
  return timers;
}

function fakeUpdater() {
  const emitter = new EventEmitter();
  const checkForUpdates = vi.fn<() => Promise<unknown>>().mockResolvedValue(null);
  const quitAndInstall = vi.fn();
  const autoUpdater = Object.assign(emitter, {
    allowDowngrade: true,
    allowPrerelease: true,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checkForUpdates,
    quitAndInstall,
  }) as unknown as UpdaterDependencies['autoUpdater'];
  return { autoUpdater, checkForUpdates, quitAndInstall, emitter };
}

function dependencies(packaged = true) {
  const timers = fakeTimers();
  const updater = fakeUpdater();
  const states: UpdateState[] = [];
  const log = vi.fn<(message: string) => void>();
  const onStatus = vi.fn<(status: UpdateState) => void>((status) => states.push(status));
  const deps: UpdaterDependencies = {
    ...timers,
    app: { isPackaged: packaged },
    autoUpdater: updater.autoUpdater,
    log,
    onStatus,
  };
  return { deps, timers, updater, states, log, onStatus };
}

describe('setupAutoUpdate', () => {
  it('does nothing in development', () => {
    const fixture = dependencies(false);
    const controller = setupAutoUpdate(fixture.deps);

    expect(fixture.timers.setTimeout).not.toHaveBeenCalled();
    expect(fixture.updater.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(fixture.updater.autoUpdater.autoDownload).toBe(false);
    expect(fixture.onStatus).not.toHaveBeenCalled();
    expect(controller.installUpdateNow(() => false)).toBe(false);
    controller.dispose();
  });

  it('checks once after 30 seconds and then schedules checks every six hours', async () => {
    const fixture = dependencies();
    setupAutoUpdate(fixture.deps);

    expect(fixture.timers.timeouts).toHaveLength(1);
    expect(fixture.timers.timeouts[0]?.delayMs).toBe(30_000);
    expect(fixture.updater.checkForUpdates).not.toHaveBeenCalled();

    fixture.timers.timeouts[0]?.callback();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(fixture.updater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(fixture.timers.intervals[0]?.delayMs).toBe(6 * 60 * 60 * 1_000);
    fixture.timers.intervals[0]?.callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fixture.updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('sets safe updater defaults and maps updater events to status notifications', () => {
    const fixture = dependencies();
    setupAutoUpdate(fixture.deps);

    expect(fixture.updater.autoUpdater.autoDownload).toBe(true);
    expect(fixture.updater.autoUpdater.autoInstallOnAppQuit).toBe(true);
    expect(fixture.updater.autoUpdater.allowPrerelease).toBe(false);
    expect(fixture.updater.autoUpdater.allowDowngrade).toBe(false);

    fixture.updater.emitter.emit('checking-for-update');
    fixture.updater.emitter.emit('update-available', { version: '1.2.3' });
    fixture.updater.emitter.emit('update-not-available', { version: '1.2.3' });
    fixture.updater.emitter.emit('update-downloaded', { version: '1.2.4' });

    expect(fixture.states).toEqual([
      { state: 'checking' },
      { state: 'available', version: '1.2.3' },
      { state: 'none', version: '1.2.3' },
      { state: 'downloaded', version: '1.2.4' },
    ]);
  });

  it('passes safe error details to the callback without forwarding paths or raw messages', async () => {
    const fixture = dependencies();
    setupAutoUpdate(fixture.deps);
    const unsafeError = Object.assign(new Error('C:\\Users\\person\\private-token'), {
      code: 'ERR_UPDATER_NETWORK',
    });

    fixture.updater.emitter.emit('error', unsafeError);

    expect(fixture.states.at(-1)).toEqual({
      state: 'error',
      message: 'アップデート処理に失敗しました。',
      code: 'ERR_UPDATER_NETWORK',
    });
    expect(JSON.stringify(fixture.states)).not.toContain('private-token');

    fixture.updater.checkForUpdates.mockRejectedValueOnce(new Error('sensitive path data'));
    fixture.timers.timeouts[0]?.callback();
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.states.at(-1)).toEqual({ state: 'error', message: 'アップデート処理に失敗しました。' });
  });

  it('reports a synchronous check failure through the status callback', () => {
    const fixture = dependencies();
    setupAutoUpdate(fixture.deps);
    fixture.updater.checkForUpdates.mockImplementationOnce(() => {
      throw new Error('local path data');
    });

    fixture.timers.timeouts[0]?.callback();

    expect(fixture.states.at(-1)).toEqual({ state: 'error', message: 'アップデート処理に失敗しました。' });
  });

  it('refuses install during backup and only installs a downloaded update on explicit request', () => {
    const fixture = dependencies();
    const controller = setupAutoUpdate(fixture.deps);

    expect(controller.installUpdateNow(() => false)).toBe(false);
    fixture.updater.emitter.emit('update-downloaded', { version: '1.2.4' });
    expect(controller.installUpdateNow(() => true)).toBe(false);
    expect(fixture.updater.quitAndInstall).not.toHaveBeenCalled();
    expect(controller.installUpdateNow(() => false)).toBe(true);
    expect(fixture.updater.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('clears timers and listeners when disposed', () => {
    const fixture = dependencies();
    const controller = setupAutoUpdate(fixture.deps);

    controller.dispose();
    fixture.updater.emitter.emit('update-downloaded', { version: '1.2.4' });

    expect(fixture.timers.clearTimeout).toHaveBeenCalledOnce();
    expect(fixture.states).toEqual([]);
    expect(fixture.updater.emitter.listenerCount('update-downloaded')).toBe(0);
  });
});
