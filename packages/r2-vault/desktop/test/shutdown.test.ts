import { describe, expect, it, vi } from 'vitest';
import { quitWhenIdle } from '../src/main/shutdown.js';

describe('quitWhenIdle', () => {
  it('requests abort, waits for idle, and then quits', async () => {
    let busy = true;
    const abort = vi.fn();
    const quit = vi.fn();
    const wait = vi.fn(async () => { busy = false; });

    await expect(quitWhenIdle({ isBusy: () => busy, abort, quit, wait })).resolves.toBe('idle');
    expect(abort).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('forces quit after the deadline while work stays busy', async () => {
    let elapsed = 0;
    const abort = vi.fn();
    const quit = vi.fn();
    const wait = vi.fn(async (delayMs: number) => { elapsed += delayMs; });

    await expect(quitWhenIdle({ isBusy: () => true, abort, quit, now: () => elapsed, wait }, 3, 2))
      .resolves.toBe('timeout');
    expect(elapsed).toBe(3);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('quits immediately when idle without aborting or waiting', async () => {
    const abort = vi.fn();
    const quit = vi.fn();
    const wait = vi.fn(async () => undefined);

    await expect(quitWhenIdle({ isBusy: () => false, abort, quit, wait })).resolves.toBe('idle');
    expect(abort).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('leaves the wait immediately when the operating system is shutting down', async () => {
    const controller = new AbortController();
    const quit = vi.fn();
    const wait = vi.fn(async (_delayMs: number, signal?: AbortSignal) => {
      if (signal?.aborted === false) controller.abort();
    });

    await expect(quitWhenIdle({
      isBusy: () => true,
      abort: vi.fn(),
      quit,
      signal: controller.signal,
      wait,
    })).resolves.toBe('shutdown');
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
