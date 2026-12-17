export type WindowState = { count: number; resetAt: number };

export function checkWindow(
  previous: WindowState | undefined,
  now: number,
  max: number,
  windowSec: number,
) {
  const { count, resetAt } = previous && previous.resetAt > now
    ? previous
    : { count: 0, resetAt: now + windowSec };

  if (count >= max) {
    return { allowed: false, count, remaining: 0, resetAt };
  }
  return { allowed: true, count: count + 1, remaining: max - count - 1, resetAt };
}
