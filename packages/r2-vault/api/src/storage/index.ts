import { AwsClient } from 'aws4fetch';
import {
  MULTIPART_MAX_OBJECT_BYTES,
  PLAN_QUOTA_BYTES,
  SINGLE_PUT_MAX_BYTES,
  isSubscriptionUsable,
  multipartPartCount,
  multipartPartSize,
} from 'r2-vault-contracts';
import type { PlanId, UploadUrlsRequest } from 'r2-vault-contracts';
import { authenticate } from '../auth/index.js';
import type { Env } from '../env.js';

const MAX_BATCH_SIZE = 500;
const URL_TTL_SECONDS = 900;
const MULTIPART_URL_TTL_SECONDS = 60 * 60;
const MULTIPART_PENDING_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_MULTIPARTS = 10;
const MAX_MULTIPART_ETAG_LENGTH = 1024;
const MULTIPART_PART_DOMAIN = 'r2-vault/multipart-part/v1';
const OBJECT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}(?:\.enc)?$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();

type StorageErrorCode = 'invalid_request' | 'unauthorized' | 'subscription_inactive' | 'quota_exceeded' | 'rate_limited' | 'not_found' | 'internal';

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

interface MultipartUploadRow {
  upload_id: string;
  user_id: string;
  object_key: string;
  size: number;
  part_size: number;
  part_count: number;
  status: 'pending' | 'completed' | 'aborted';
  created_at: string;
}

interface MultipartReservationRow {
  pending_count: number;
  pending_bytes: number;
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
      item.size > SINGLE_PUT_MAX_BYTES
    ) {
      throw new StorageError(400, 'invalid_request', 'invalid object size; use multipart upload for larger objects');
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

function requireUploadId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 1024) {
    throw new StorageError(400, 'invalid_request', 'invalid upload id');
  }
  return value;
}

function requireMultipartSize(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MULTIPART_MAX_OBJECT_BYTES
  ) {
    throw new StorageError(400, 'invalid_request', 'invalid object size');
  }
  return value;
}

function pendingCutoff(): string {
  return new Date(Date.now() - MULTIPART_PENDING_WINDOW_MS).toISOString();
}

async function getMultipartReservation(env: Env, userId: string, cutoff: string): Promise<MultipartReservationRow> {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM multipart_uploads WHERE user_id = ? AND status = 'pending' AND created_at >= ?) AS pending_count,
       COALESCE(SUM(size), 0) AS pending_bytes
     FROM multipart_uploads
     WHERE user_id = ? AND status = 'pending' AND created_at >= ?`,
  )
    .bind(userId, cutoff, userId, cutoff)
    .first<MultipartReservationRow>();
  return row ?? { pending_count: 0, pending_bytes: 0 };
}

function checkMultipartCapacity(user: UserStorageRow, reservation: MultipartReservationRow, size: number): void {
  if (reservation.pending_count >= MAX_PENDING_MULTIPARTS) {
    throw new StorageError(429, 'rate_limited', 'too many pending multipart uploads');
  }
  if (user.bytes_used + reservation.pending_bytes + size > quotaFor(user.plan)) {
    throw new StorageError(413, 'quota_exceeded', 'storage quota exceeded');
  }
}

async function abortR2Multipart(env: Env, objectKey: string, uploadId: string): Promise<void> {
  await env.BUCKET.resumeMultipartUpload(objectKey, uploadId).abort();
}

function isMissingR2MultipartUpload(error: unknown): boolean {
  return error instanceof Error && (error.message.includes('10024') || error.message.includes('NoSuchUpload'));
}

async function bestEffortAbortR2Multipart(env: Env, objectKey: string, uploadId: string): Promise<void> {
  try {
    await abortR2Multipart(env, objectKey, uploadId);
  } catch {
    return;
  }
}

async function handleMultipartCreate(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKey = requireObjectKey(value.objectKey);
  const size = requireMultipartSize(value.size);
  const partSize = multipartPartSize(size);
  const partCount = multipartPartCount(size);

  const user = await env.DB.prepare(
    'SELECT id, plan, subscription_status, bytes_used FROM users WHERE id = ?',
  )
    .bind(userId)
    .first<UserStorageRow>();
  if (!user) throw new StorageError(401, 'unauthorized', 'unauthorized');
  if (!isSubscriptionUsable(user.subscription_status)) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }

  const cutoff = pendingCutoff();
  const reservation = await getMultipartReservation(env, userId, cutoff);
  checkMultipartCapacity(user, reservation, size);

  const r2Key = `u/${userId}/${objectKey}`;
  const multipart = await env.BUCKET.createMultipartUpload(r2Key);
  const createdAt = new Date().toISOString();
  try {
    const inserted = await env.DB.prepare(
      `INSERT INTO multipart_uploads
         (upload_id, user_id, object_key, size, part_size, part_count, status, created_at)
       SELECT ?, ?, ?, ?, ?, ?, 'pending', ?
       WHERE EXISTS (
         SELECT 1 FROM users
         WHERE id = ?
           AND bytes_used + ? + COALESCE((
             SELECT SUM(size) FROM multipart_uploads
             WHERE user_id = ? AND status = 'pending' AND created_at >= ?
           ), 0) <= ?
       )
         AND (SELECT COUNT(*) FROM multipart_uploads
              WHERE user_id = ? AND status = 'pending' AND created_at >= ?) < ?`,
    )
      .bind(
        multipart.uploadId,
        userId,
        objectKey,
        size,
        partSize,
        partCount,
        createdAt,
        userId,
        size,
        userId,
        cutoff,
        quotaFor(user.plan),
        userId,
        cutoff,
        MAX_PENDING_MULTIPARTS,
      )
      .run();
    if (inserted.meta.changes === 0) {
      const latestUser = await env.DB.prepare(
        'SELECT id, plan, subscription_status, bytes_used FROM users WHERE id = ?',
      ).bind(userId).first<UserStorageRow>();
      if (!latestUser) throw new StorageError(404, 'not_found', 'account not found');
      const latest = await getMultipartReservation(env, userId, cutoff);
      checkMultipartCapacity(latestUser, latest, size);
      throw new StorageError(404, 'not_found', 'account not found');
    }
  } catch (error) {
    await bestEffortAbortR2Multipart(env, r2Key, multipart.uploadId);
    throw error;
  }

  return Response.json({ uploadId: multipart.uploadId, partSize, partCount });
}

function requirePartNumbers(value: unknown, partCount: number): number[] {
  if (!Array.isArray(value) || value.length > MAX_BATCH_SIZE) {
    throw new StorageError(400, 'invalid_request', 'invalid part numbers');
  }
  const unique = new Set<number>();
  for (const partNumber of value) {
    if (!Number.isSafeInteger(partNumber) || (partNumber as number) < 1 || (partNumber as number) > partCount) {
      throw new StorageError(400, 'invalid_request', 'invalid part number');
    }
    unique.add(partNumber as number);
  }
  return [...unique];
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(value: string): Uint8Array | null {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return null;
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    return base64UrlEncode(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

async function multipartSigningKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  if (!secret) throw new Error('JWT secret is not configured');
  const rootKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const derived = await crypto.subtle.sign('HMAC', rootKey, encoder.encode(MULTIPART_PART_DOMAIN));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

function expectedPartLength(upload: MultipartUploadRow, partNumber: number): number {
  return partNumber === upload.part_count
    ? upload.size - upload.part_size * (upload.part_count - 1)
    : upload.part_size;
}

function multipartMessage(userId: string, objectKey: string, uploadId: string, partNumber: number, exp: number, length: number): string {
  return `${userId}|${objectKey}|${uploadId}|${partNumber}|${exp}|${length}`;
}

async function signMultipartPart(env: Env, message: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await multipartSigningKey(env.JWT_SECRET, ['sign']), encoder.encode(message));
  return base64UrlEncode(new Uint8Array(signature));
}

async function verifyMultipartPart(env: Env, message: string, signature: string): Promise<boolean> {
  const signatureBytes = base64UrlDecode(signature);
  if (!signatureBytes || signatureBytes.length !== 32) return false;
  try {
    return await crypto.subtle.verify(
      'HMAC',
      await multipartSigningKey(env.JWT_SECRET, ['verify']),
      (() => {
        const copy = new Uint8Array(signatureBytes.length);
        copy.set(signatureBytes);
        return copy.buffer;
      })(),
      encoder.encode(message),
    );
  } catch {
    return false;
  }
}

async function requireOwnedPendingUpload(
  env: Env,
  userId: string,
  objectKey: string,
  uploadId: string,
): Promise<MultipartUploadRow> {
  const upload = await env.DB.prepare(
    `SELECT upload_id, user_id, object_key, size, part_size, part_count, status, created_at
     FROM multipart_uploads
     WHERE upload_id = ? AND user_id = ? AND object_key = ? AND status = 'pending'`,
  )
    .bind(uploadId, userId, objectKey)
    .first<MultipartUploadRow>();
  if (!upload) throw new StorageError(404, 'not_found', 'upload not found');
  return upload;
}

async function handleMultipartPartUrls(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKey = requireObjectKey(value.objectKey);
  const uploadId = requireUploadId(value.uploadId);
  const upload = await requireOwnedPendingUpload(env, userId, objectKey, uploadId);
  const partNumbers = requirePartNumbers(value.partNumbers, upload.part_count);
  const exp = Math.floor(Date.now() / 1000) + MULTIPART_URL_TTL_SECONDS;
  const requestUrl = new URL(req.url);
  const urls = await Promise.all(partNumbers.map(async (partNumber) => {
    const length = expectedPartLength(upload, partNumber);
    const sig = await signMultipartPart(env, multipartMessage(userId, objectKey, uploadId, partNumber, exp, length));
    const url = new URL('/v1/storage/multipart/part', `https://${requestUrl.host}`);
    url.searchParams.set('uid', userId);
    url.searchParams.set('k', objectKey);
    url.searchParams.set('u', uploadId);
    url.searchParams.set('n', String(partNumber));
    url.searchParams.set('exp', String(exp));
    url.searchParams.set('sig', sig);
    return { partNumber, url: url.toString(), expiresAt: new Date(exp * 1000).toISOString() };
  }));
  return Response.json({ urls });
}

function singleQueryParam(url: URL, key: string): string | null {
  const values = url.searchParams.getAll(key);
  return values.length === 1 ? values[0] : null;
}

async function handleMultipartPart(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const userId = singleQueryParam(url, 'uid');
  const objectKey = singleQueryParam(url, 'k');
  const uploadId = singleQueryParam(url, 'u');
  const partText = singleQueryParam(url, 'n');
  const expText = singleQueryParam(url, 'exp');
  const signature = singleQueryParam(url, 'sig');
  if (
    !userId || !UUID_PATTERN.test(userId) || !objectKey || !OBJECT_KEY_PATTERN.test(objectKey) ||
    !uploadId || uploadId.length > 1024 || !partText || !/^[1-9]\d*$/.test(partText) ||
    !expText || !/^\d+$/.test(expText) || !signature
  ) {
    throw new StorageError(403, 'unauthorized', 'invalid upload token');
  }
  const partNumber = Number(partText);
  const exp = Number(expText);
  if (!Number.isSafeInteger(partNumber) || !Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000)) {
    throw new StorageError(403, 'unauthorized', 'invalid upload token');
  }

  const upload = await env.DB.prepare(
    `SELECT upload_id, user_id, object_key, size, part_size, part_count, status, created_at
     FROM multipart_uploads
     WHERE upload_id = ? AND user_id = ? AND object_key = ? AND status = 'pending'`,
  )
    .bind(uploadId, userId, objectKey)
    .first<MultipartUploadRow>();
  if (!upload || partNumber > upload.part_count) throw new StorageError(403, 'unauthorized', 'invalid upload token');

  const length = expectedPartLength(upload, partNumber);
  const message = multipartMessage(userId, objectKey, uploadId, partNumber, exp, length);
  if (!await verifyMultipartPart(env, message, signature)) {
    throw new StorageError(403, 'unauthorized', 'invalid upload token');
  }

  const contentLength = req.headers.get('Content-Length');
  if (
    !contentLength || !/^\d+$/.test(contentLength) ||
    Number(contentLength) !== length || req.headers.has('Transfer-Encoding') || !req.body
  ) {
    throw new StorageError(400, 'invalid_request', 'invalid content length');
  }
  const part = await env.BUCKET.resumeMultipartUpload(`u/${userId}/${objectKey}`, uploadId)
    .uploadPart(partNumber, req.body);
  return Response.json({ etag: part.etag }, { headers: { ETag: part.etag } });
}

function parseMultipartCompleteParts(value: unknown, partCount: number): Array<{ partNumber: number; etag: string }> {
  if (!Array.isArray(value) || value.length !== partCount) {
    throw new StorageError(400, 'invalid_request', 'invalid multipart parts');
  }
  return value.map((part, index) => {
    const expectedPartNumber = index + 1;
    if (
      !isRecord(part) || part.partNumber !== expectedPartNumber ||
      typeof part.etag !== 'string' || part.etag.length < 1 || part.etag.length > MAX_MULTIPART_ETAG_LENGTH
    ) {
      throw new StorageError(400, 'invalid_request', 'invalid multipart parts');
    }
    return { partNumber: expectedPartNumber, etag: part.etag };
  });
}

async function handleMultipartComplete(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKey = requireObjectKey(value.objectKey);
  const uploadId = requireUploadId(value.uploadId);
  const upload = await requireOwnedPendingUpload(env, userId, objectKey, uploadId);
  const parts = parseMultipartCompleteParts(value.parts, upload.part_count);

  try {
    await env.BUCKET.resumeMultipartUpload(`u/${userId}/${objectKey}`, uploadId).complete(parts);
  } catch {
    throw new StorageError(400, 'invalid_request', 'multipart upload could not be completed');
  }

  const object = await env.BUCKET.head(`u/${userId}/${objectKey}`);
  const actualSize = object?.size ?? -1;
  if (!Number.isSafeInteger(actualSize) || actualSize !== upload.size) {
    let cleanupFailed = false;
    try {
      await env.BUCKET.delete(`u/${userId}/${objectKey}`);
    } catch {
      cleanupFailed = true;
    }
    try {
      const marked = await env.DB.prepare(
        "UPDATE multipart_uploads SET status = 'aborted' WHERE upload_id = ? AND user_id = ? AND status = 'pending'",
      ).bind(uploadId, userId).run();
      if (marked.meta.changes === 0) cleanupFailed = true;
    } catch {
      cleanupFailed = true;
    }
    if (cleanupFailed) throw new Error('multipart cleanup failed');
    throw new StorageError(400, 'invalid_request', 'completed object size did not match');
  }
  const updated = await env.DB.prepare(
    "UPDATE multipart_uploads SET status = 'completed' WHERE upload_id = ? AND user_id = ? AND status = 'pending'",
  ).bind(uploadId, userId).run();
  if (updated.meta.changes === 0) throw new StorageError(404, 'not_found', 'upload not found');
  return Response.json({ size: actualSize });
}

async function handleMultipartAbort(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKey = requireObjectKey(value.objectKey);
  const uploadId = requireUploadId(value.uploadId);
  const upload = await env.DB.prepare(
    `SELECT upload_id, user_id, object_key, size, part_size, part_count, status, created_at
     FROM multipart_uploads WHERE upload_id = ?`,
  ).bind(uploadId).first<MultipartUploadRow>();
  if (!upload) return new Response(null, { status: 200 });
  if (upload.user_id !== userId || upload.object_key !== objectKey) {
    throw new StorageError(404, 'not_found', 'upload not found');
  }
  if (upload.status !== 'pending') return new Response(null, { status: 200 });

  try {
    await abortR2Multipart(env, `u/${userId}/${objectKey}`, uploadId);
  } catch (error) {
    if (!isMissingR2MultipartUpload(error)) throw error;
  }
  await env.DB.prepare(
    "UPDATE multipart_uploads SET status = 'aborted' WHERE upload_id = ? AND user_id = ? AND status = 'pending'",
  ).bind(uploadId, userId).run();
  return new Response(null, { status: 200 });
}

export async function handleStorage(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  const { pathname } = new URL(req.url);
  const { method } = req;
  try {
    if (pathname === '/v1/storage/multipart/part' && method === 'PUT') return await handleMultipartPart(req, env);
    if (pathname === '/v1/storage/upload-urls' && method === 'POST') return await handleUploadUrls(req, env);
    if (pathname === '/v1/storage/download-urls' && method === 'POST') return await handleDownloadUrls(req, env);
    if (pathname === '/v1/storage/commit' && method === 'POST') return await handleCommit(req, env);
    if (pathname === '/v1/storage/multipart/create' && method === 'POST') return await handleMultipartCreate(req, env);
    if (pathname === '/v1/storage/multipart/part-urls' && method === 'POST') return await handleMultipartPartUrls(req, env);
    if (pathname === '/v1/storage/multipart/complete' && method === 'POST') return await handleMultipartComplete(req, env);
    if (pathname === '/v1/storage/multipart/abort' && method === 'POST') return await handleMultipartAbort(req, env);
    return null;
  } catch (error) {
    return errorResponse(error);
  }
}
