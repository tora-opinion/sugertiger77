import type { Env } from '../env.js';

export async function isAccountUnavailable(env: Env, userId: string): Promise<boolean> {
  const account = await env.DB.prepare('SELECT deletion_started_at FROM users WHERE id = ?')
    .bind(userId).first<{ deletion_started_at: string | null }>();
  return !account || account.deletion_started_at !== null;
}
