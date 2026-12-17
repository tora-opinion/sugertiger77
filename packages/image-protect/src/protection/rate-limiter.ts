import type { Env } from '../types';
import { checkDurableRateLimit } from '../../../rate-limiter/src/client';

export function checkRateLimit(env: Env, key: string, max: number, windowSec: number) {
  return checkDurableRateLimit(env.RATE_LIMITER_DO, `image-protect:${key}`, max, windowSec);
}
