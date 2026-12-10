import { AwsClient } from 'aws4fetch';
import { PLAN_QUOTA_BYTES, isSubscriptionUsable } from 'r2-vault-contracts';
import type { PlanId, UploadUrlsRequest } from 'r2-vault-contracts';
import { authenticate } from '../auth/index.js';
import type { Env } from '../env.js';

const MAX_BATCH_SIZE = 500;
const MAX_OBJECT_SIZE = 5 * 1024 ** 3;
const URL_TTL_SECONDS = 900;
const OBJECT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}(?:\.enc)?$/;

type StorageErrorCode = 'invalid_request' | 'unauthorized' | 'subscription_inactive' | 'quota_exceeded' | 'not_found' | 'internal';

class StorageError extends Error {
  constructor(
    readonly status: number,
    readonly code: StorageErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface UserStorageRow {
  id: string;
  plan: PlanId | null;
  subscription_status: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
  bytes_used: number;
}

function jsonError(status: number, code: StorageErrorCode, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

function errorResponse(error: unknown): Response {
  if (error instanceof StorageError) {
    return jsonError(error.status, error.code, error.message);
  }
  return jsonError(500, 'internal', 'internal error');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new StorageError(400, 'invalid_request', 'invalid request');
  }
}

function requireObjectKey(value: unknown): string {
  if (typeof value !== 'string' || !OBJECT_KEY_PATTERN.test(value)) {
    throw new StorageError(400, 'invalid_request', 'invalid object key');
  }
  return value;
}

function requireObjectKeys(value: unknown, field: string, max = MAX_BATCH_SIZE): string[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new StorageError(400, 'invalid_request', `invalid ${field}`);
  }
  return value.map(requireObjectKey);
}

function quotaFor(plan: PlanId | null): number {
  return plan && Object.prototype.hasOwnProperty.call(PLAN_QUOTA_BYTES, plan) ? PLAN_QUOTA_BYTES[plan] : 0;
}

async function requireUser(req: Request, env: Env): Promise<{ userId: string }> {
  const user = await authenticate(req, env);
  if (!user) throw new StorageError(401, 'unauthorized', 'unauthorized');
  return user;
}

function awsClient(env: Env): AwsClient {
  return new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto',
  });
}

async function presign(
  client: AwsClient,
  env: Env,
  userId: string,
  objectKey: string,
  method: 'PUT' | 'GET',
): Promise<string> {
  const url = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/u/${userId}/${objectKey}?X-Amz-Expires=${URL_TTL_SECONDS}`;
  const signed = await client.sign(url, { method, aws: { signQuery: true } });
  return signed.url;
}

function parseUploadRequest(value: unknown): UploadUrlsRequest {
  if (!isRecord(value) || !Array.isArray(value.objects) || value.objects.length > MAX_BATCH_SIZE) {
    throw new StorageError(400, 'invalid_request', 'invalid request');
  }
  const objects = value.objects.map((item) => {
    if (!isRecord(item)) throw new StorageError(400, 'invalid_request', 'invalid request');
    const objectKey = requireObjectKey(item.objectKey);
    if (
      typeof item.size !== 'number' ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      item.size > MAX_OBJECT_SIZE
    ) {
      throw new StorageError(400, 'invalid_request', 'invalid object size');
    }
    return { objectKey, size: item.size };
  });
  return { objects };
}

async function handleUploadUrls(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const request = parseUploadRequest(await readJson(req));
  const user = await env.DB.prepare(
    'SELECT id, plan, subscription_status, bytes_used FROM users WHERE id = ?',
  )
    .bind(userId)
    .first<UserStorageRow>();
  if (!user) throw new StorageError(401, 'unauthorized', 'unauthorized');
  if (!isSubscriptionUsable(user.subscription_status)) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }

  const requestedBytes = request.objects.reduce((sum, object) => sum + object.size, 0);
  const quotaBytes = quotaFor(user.plan);
  if (user.bytes_used + requestedBytes > quotaBytes) {
    throw new StorageError(413, 'quota_exceeded', 'storage quota exceeded');
  }

  const client = awsClient(env);
  const expiresAt = new Date(Date.now() + URL_TTL_SECONDS * 1000).toISOString();
  const urls = await Promise.all(request.objects.map(async ({ objectKey }) => ({
    objectKey,
    url: await presign(client, env, userId, objectKey, 'PUT'),
    expiresAt,
  })));
  return Response.json({ urls });
}

async function handleDownloadUrls(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKeys = requireObjectKeys(value.objectKeys, 'object keys');
  const client = awsClient(env);
  const expiresAt = new Date(Date.now() + URL_TTL_SECONDS * 1000).toISOString();
  const urls = await Promise.all(objectKeys.map(async (objectKey) => ({
    objectKey,
    url: await presign(client, env, userId, objectKey, 'GET'),
    expiresAt,
  })));
  return Response.json({ urls });
}

function parseCommitRequest(value: unknown): { uploaded: string[]; deleted: string[] } {
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const uploaded = Array.from(new Set(requireObjectKeys(value.uploaded, 'uploaded keys')));
  const deleted = Array.from(new Set(requireObjectKeys(value.deleted, 'deleted keys')));
  const deletedSet = new Set(deleted);
  if (uploaded.some((key) => deletedSet.has(key))) {
    throw new StorageError(400, 'invalid_request', 'uploaded and deleted keys must not overlap');
  }
  return { uploaded, deleted };
}

async function handleCommit(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const { uploaded, deleted } = parseCommitRequest(await readJson(req));

  const actualSizes: Array<{ objectKey: string; size: number }> = [];
  for (let offset = 0; offset < uploaded.length; offset += 20) {
    const chunk = uploaded.slice(offset, offset + 20);
    actualSizes.push(...await Promise.all(chunk.map(async (objectKey) => {
      const object = await env.BUCKET.head(`u/${userId}/${objectKey}`);
      if (!object) throw new StorageError(400, 'invalid_request', 'uploaded object was not found');
      if (!Number.isSafeInteger(object.size) || object.size < 0) throw new Error('invalid R2 object size');
      return { objectKey, size: object.size };
    })));
  }

  const deleteKeys = deleted.map((objectKey) => `u/${userId}/${objectKey}`);
  for (let offset = 0; offset < deleteKeys.length; offset += 1000) {
    const batch = deleteKeys.slice(offset, offset + 1000);
    if (batch.length) await env.BUCKET.delete(batch);
  }

  const now = new Date().toISOString();
  const usageUpdate = env.DB.prepare(
    `UPDATE users
     SET bytes_used = MAX(0, bytes_used
       + COALESCE((
         SELECT SUM(CAST(json_extract(upload.value, '$.size') AS INTEGER)
           - COALESCE((SELECT prior.size FROM object_usage AS prior
             WHERE prior.user_id = users.id
               AND prior.object_key = json_extract(upload.value, '$.objectKey')), 0))
         FROM json_each(?) AS upload
       ), 0)
       - COALESCE((
         SELECT SUM(COALESCE((SELECT prior.size FROM object_usage AS prior
           WHERE prior.user_id = users.id AND prior.object_key = deleted.value), 0))
         FROM json_each(?) AS deleted
       ), 0))
     WHERE id = ?
     RETURNING bytes_used, plan`,
  ).bind(JSON.stringify(actualSizes), JSON.stringify(deleted), userId);
  const upsertObjects = env.DB.prepare(
    `INSERT INTO object_usage (user_id, object_key, size, updated_at)
     SELECT ?, json_extract(items.value, '$.objectKey'), CAST(json_extract(items.value, '$.size') AS INTEGER), ?
     FROM json_each(?) AS items
     WHERE 1
     ON CONFLICT(user_id, object_key) DO UPDATE SET
       size = excluded.size,
       updated_at = excluded.updated_at`,
  ).bind(userId, now, JSON.stringify(actualSizes));
  const removeObjects = env.DB.prepare(
    `DELETE FROM object_usage
     WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))`,
  ).bind(userId, JSON.stringify(deleted));

  const results = await env.DB.batch([usageUpdate, upsertObjects, removeObjects]);
  const postCommit = results[0]?.results?.[0] as { bytes_used: number; plan: PlanId | null } | undefined;
  if (!postCommit) throw new StorageError(404, 'not_found', 'account not found');
  return Response.json({
    usage: { bytesUsed: postCommit.bytes_used, quotaBytes: quotaFor(postCommit.plan) },
  });
}

export async function handleStorage(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  const { pathname } = new URL(req.url);
  const { method } = req;
  try {
    if (pathname === '/v1/storage/upload-urls' && method === 'POST') return await handleUploadUrls(req, env);
    if (pathname === '/v1/storage/download-urls' && method === 'POST') return await handleDownloadUrls(req, env);
    if (pathname === '/v1/storage/commit' && method === 'POST') return await handleCommit(req, env);
    return null;
  } catch (error) {
    return errorResponse(error);
  }
}
