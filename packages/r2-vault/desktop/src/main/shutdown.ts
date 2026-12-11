export interface QuitWhenIdleDeps {
  isBusy(): boolean;
  abort(): void;
  quit(): void;
  now?: () => number;
  wait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

const DEFAULT_QUIT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

function waitFor(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const handle = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(handle);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Requests cancellation, then quits as soon as work settles or the deadline passes. */
export async function quitWhenIdle(
  deps: QuitWhenIdleDeps,
  timeoutMs = DEFAULT_QUIT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
): Promise<'idle' | 'timeout' | 'shutdown'> {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? waitFor;
  if (!deps.isBusy()) {
    deps.quit();
    return 'idle';
  }

  deps.abort();
  const deadline = now() + Math.max(0, timeoutMs);
  while (deps.isBusy() && !deps.signal?.aborted) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await wait(Math.min(Math.max(1, pollIntervalMs), remaining), deps.signal);
  }

  if (deps.signal?.aborted) {
    deps.quit();
    return 'shutdown';
  }
  const result = deps.isBusy() ? 'timeout' : 'idle';
  deps.quit();
  return result;
}
