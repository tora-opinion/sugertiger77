import { PLAN_MONTHLY_UPLOAD_OPS, type PlanId, type UploadLimitScope, type UploadOpsUsage } from 'r2-vault-contracts';
import type { Env } from '../env.js';

export const DEFAULT_MANIFEST_OPS_LIMIT = 10_000;

const usageTables = {
  data: 'upload_ops_usage',
  manifest: 'manifest_upload_ops_usage',
} as const;

const uploadOpsLimitEnv = {
  free: 'UPLOAD_OPS_LIMIT_FREE',
  plus: 'UPLOAD_OPS_LIMIT_PLUS',
  pro: 'UPLOAD_OPS_LIMIT_PRO',
  ultra: 'UPLOAD_OPS_LIMIT_ULTRA',
} as const;

function configuredLimit(value: string | undefined, defaultLimit: number): number {
  const limit = Number(value);
  return value !== undefined && /^[0-9]+$/.test(value) && Number.isSafeInteger(limit) && limit > 0
    ? limit
    : defaultLimit;
}

function uploadOpsLimit(env: Env, plan: PlanId): number {
  return configuredLimit(env[uploadOpsLimitEnv[plan]], PLAN_MONTHLY_UPLOAD_OPS[plan]);
}

function uploadOpsPeriod(now: Date) {
  return {
    monthKey: now.toISOString().slice(0, 7),
    resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
  };
}

function manifestOpsLimit(env: Env): number {
  return configuredLimit(env.MANIFEST_OPS_LIMIT, DEFAULT_MANIFEST_OPS_LIMIT);
}

async function usedInMonth(env: Env, userId: string, monthKey: string, kind: UploadLimitScope): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT used FROM ${usageTables[kind]} WHERE user_id = ? AND month_key = ?`,
  ).bind(userId, monthKey).first<{ used: number }>();
  return row?.used ?? 0;
}

export async function getUploadOpsUsage(env: Env, userId: string, plan: PlanId | null) {
  const { monthKey, resetsAt } = uploadOpsPeriod(new Date());
  const [dataUsed, manifestUsed] = await Promise.all([
    usedInMonth(env, userId, monthKey, 'data'),
    usedInMonth(env, userId, monthKey, 'manifest'),
  ]);
  return {
    uploadOps: { used: dataUsed, limit: plan === null ? 0 : uploadOpsLimit(env, plan), resetsAt },
    manifestUploadOps: { used: manifestUsed, limit: manifestOpsLimit(env), resetsAt },
  };
}

export class UploadLimitError extends Error {
  constructor(
    readonly limitScope: UploadLimitScope,
    readonly uploadOps: UploadOpsUsage,
    readonly manifestUploadOps?: UploadOpsUsage,
  ) {
    super('monthly upload operation limit exceeded');
  }
}

export async function reserveUploadOps(
  env: Env,
  userId: string,
  plan: PlanId,
  kind: UploadLimitScope,
  operations: number,
  multipart?: { createdAt: Date; pendingWindowMs: number },
): Promise<void> {
  const { monthKey, resetsAt } = uploadOpsPeriod(multipart?.createdAt ?? new Date());
  const table = usageTables[kind];
  const dataLimit = uploadOpsLimit(env, plan);
  const manifestLimit = manifestOpsLimit(env);
  const limit = kind === 'manifest' ? manifestLimit : dataLimit;
  const pendingThroughReset = multipart !== undefined
    && multipart.createdAt.getTime() + multipart.pendingWindowMs >= Date.parse(resetsAt);
  const requested = [{ month: monthKey, operations }];
  // Creation can also reach R2 after the UTC month changes.
  // Keep reservations even when the R2 outcome is unknown or the slots are never used.
  if (pendingThroughReset) requested.push({ month: resetsAt.slice(0, 7), operations });
  // Materialize admission before mutating either row. A multipart reservation
  // covering two months must debit both months or neither.
  const manifestGate = kind === 'data' ? `
       UNION ALL
       SELECT month_key, used, 'manifest' FROM manifest_upload_ops_usage
       WHERE user_id = ?2 AND month_key = ?4 AND used >= ?5` : '';
  const admissionCtes = `WITH requested AS (
       SELECT json_extract(value, '$.month') AS month_key, json_extract(value, '$.operations') AS operations
       FROM json_each(?1)
     ), blocked AS (
       SELECT requested.month_key, COALESCE(usage.used, 0) AS used, '${kind}' AS limit_scope
       FROM requested LEFT JOIN ${table} AS usage
         ON usage.user_id = ?2 AND usage.month_key = requested.month_key
       WHERE COALESCE(usage.used, 0) > ?3 - requested.operations
       ${manifestGate}
     )`;
  const params = [JSON.stringify(requested), userId, limit, ...(kind === 'data' ? [monthKey, manifestLimit] : [])];
  const reserve = env.DB.prepare(
    `${admissionCtes}, admission AS MATERIALIZED (
       SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM blocked)
     )
     INSERT INTO ${table} (user_id, month_key, used)
     SELECT ?2, month_key, operations FROM requested WHERE EXISTS (SELECT 1 FROM admission)
     ON CONFLICT(user_id, month_key) DO UPDATE SET used = ${table}.used + excluded.used
    `,
  ).bind(...params);

  // Read the cause in the same transaction as admission, prioritizing the
  // manifest gate when both current-month limits block a data write.
  const [blocked, result] = await env.DB.batch<{
    month_key: string; used: number; limit_scope: UploadLimitScope; data_used: number;
  }>([
    env.DB.prepare(`${admissionCtes}
       SELECT blocked.*, COALESCE(data.used, 0) AS data_used
       FROM blocked LEFT JOIN upload_ops_usage AS data
         ON data.user_id = ?2 AND data.month_key = blocked.month_key
       ORDER BY blocked.month_key, blocked.limit_scope DESC LIMIT 1`).bind(...params),
    reserve,
  ]);
  if (result.meta.changes === requested.length) return;
  const month = blocked.results[0];
  if (!month) throw new Error('upload operation reservation failed');
  const blockedResetsAt = uploadOpsPeriod(new Date(`${month.month_key}-01T00:00:00Z`)).resetsAt;
  throw new UploadLimitError(
    month.limit_scope,
    { used: month.data_used, limit: dataLimit, resetsAt: blockedResetsAt },
    month.limit_scope === 'manifest' ? { used: month.used, limit: manifestLimit, resetsAt: blockedResetsAt } : undefined,
  );
}
