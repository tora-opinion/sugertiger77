export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  unavailable?: boolean;
};

export function unavailable(): RateLimitResult {
  return { allowed: false, remaining: 0, resetAt: 0, unavailable: true };
}

export async function checkDurableRateLimit(
  namespace: DurableObjectNamespace | undefined,
  key: string,
  max: number,
  windowSec: number,
): Promise<RateLimitResult> {
  if (!namespace) return unavailable();
  try {
    const stub = namespace.get(namespace.idFromName(key));
    const response = await stub.fetch('https://rate-limiter.internal/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ max, windowSec }),
    });
    if (!response.ok) return unavailable();

    const { allowed, remaining, resetAt, unavailable: failed } = await response.json<RateLimitResult>();
    if (failed || typeof allowed !== 'boolean' ||
        !Number.isSafeInteger(remaining) || remaining < 0 || remaining >= max ||
        (!allowed && remaining !== 0) || !Number.isSafeInteger(resetAt) || resetAt <= 0) {
      return unavailable();
    }
    return { allowed, remaining, resetAt };
  } catch {
    return unavailable();
  }
}
