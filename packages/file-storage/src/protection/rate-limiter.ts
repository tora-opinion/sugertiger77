import type { Env } from '../types';
import { checkDurableRateLimit, unavailable, type RateLimitResult } from '../../../rate-limiter/src/client';
import { getConfig } from '../config';

export type LimiterName = 'upload' | 'part' | 'cdn';

export async function checkApiKeyRateLimit(
  env: Env,
  limiterName: 'upload' | 'part',
  apiKeyId: string,
): Promise<RateLimitResult> {
  const { max, windowSec } = getConfig(env).rateLimits[limiterName];
  return checkRateLimit(env, `${limiterName}:${apiKeyId}`, max, windowSec, limiterName);
}

export async function checkRateLimit(
  env: Env,
  key: string,
  max: number,
  windowSec: number,
  limiterName: LimiterName,
): Promise<RateLimitResult> {
  try {
    const native = {
      upload: env.RATE_LIMITER_UPLOAD,
      part: env.RATE_LIMITER_PART,
      cdn: env.RATE_LIMITER_CDN,
    }[limiterName];
    if (native) {
      const { success } = await native.limit({ key });
      if (typeof success !== 'boolean') return unavailable();
      return { allowed: success, remaining: -1, resetAt: 0 };
    }

    return checkDurableRateLimit(env.RATE_LIMITER_DO, `file-storage:${key}`, max, windowSec);
  } catch {
    return unavailable();
  }
}
