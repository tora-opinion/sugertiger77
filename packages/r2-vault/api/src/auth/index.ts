// 担当D: 認証。このファイルと auth/ 配下だけ編集してよい。
import type { AuthedUser, SubscriptionStore } from 'r2-vault-contracts';
import type { Env } from '../env.js';

/** /v1/auth/register, /v1/auth/login, GET /v1/me, DELETE /v1/account を担当 */
export async function handleAuth(
  _req: Request,
  _env: Env,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  return null; // D が実装
}

/** Bearer トークンを検証してユーザーを返す。無効なら null。E も import して使う */
export async function authenticate(_req: Request, _env: Env): Promise<AuthedUser | null> {
  return null; // D が実装
}

/** D1 実装の SubscriptionStore。E は handleBilling 内でこれを使う */
export function createSubscriptionStore(_env: Env): SubscriptionStore {
  throw new Error('not implemented'); // D が実装
}
