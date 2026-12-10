// 担当E: Stripe課金。このファイルと billing/ 配下だけ編集してよい。
import type { Env } from '../env.js';

/** POST /v1/billing/checkout, /portal, /webhook を担当 */
export async function handleBilling(
  _req: Request,
  _env: Env,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  return null; // E が実装
}
