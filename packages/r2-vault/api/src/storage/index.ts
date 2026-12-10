import { AwsClient } from 'aws4fetch';
import {
  MULTIPART_MAX_OBJECT_BYTES,
  MANIFEST_OBJECT_KEY,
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
const MANIFEST_URL_TTL_SECONDS = 300;
const MULTIPART_URL_TTL_SECONDS = 60 * 60;
const MULTIPART_PENDING_WINDOW_MS = 24 * 60 * 60 * 1000;
const ORPHAN_GRACE_MS = 2 * 60 * 60 * 1000;
export const MAX_SWEEP_USERS_PER_RUN = 200;
export const MAX_SWEEP_OBJECTS_PER_RUN = 1_000;
const MAX_SWEEP_MULTIPARTS_PER_RUN = 100;
const SWEEP_PAGE_SIZE = 1_000;
const MAX_PENDING_MULTIPARTS = 10;
const MAX_MULTIPART_ETAG_LENGTH = 1024;
const MULTIPART_PART_DOMAIN = 'r2-vault/multipart-part/v1';
const OBJECT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}(?:\.enc)?$/;
const MANIFEST_STAGING_KEY_PATTERN = /^manifest-[A-Za-z0-9_-]{16,64}\.enc$/;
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
  deletion_started_at: string | null;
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
  single_put_bytes: number;
}

interface UploadReservationRow {
  object_key: string;
  reserved_size: number;
}

interface ObjectSizeRow {
  object_key: string;
  size: number;
}

interface ManifestStateRow {
  version: number;
  object_key: string | null;
  object_size: number | null;
}

interface LifecycleSweepStateRow {
  user_cursor: string | null;
  active_user_id: string | null;
  active_user_object_cursor: string | null;
  deleted_prefix_cursor: string | null;
  active_deleted_prefix: string | null;
  active_deleted_object_cursor: string | null;
}

interface ExpiredUploadReservationRow extends UploadReservationRow {
  user_id: string;
  created_at: string;
  expires_at: string;
}

interface CurrentUploadReservationRow {
  reserved_size: number;
  created_at: string;
  expires_at: string;
}

interface ExpiredMultipartUploadRow {
  upload_id: string;
  user_id: string;
  object_key: string;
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

async function getStorageUser(env: Env, userId: string): Promise<UserStorageRow | null> {
  return env.DB.prepare(
    'SELECT id, plan, subscription_status, bytes_used, deletion_started_at FROM users WHERE id = ?',
  ).bind(userId).first<UserStorageRow>();
}

function requireStorageAccount(user: UserStorageRow | null): asserts user is UserStorageRow {
  if (!user || user.deletion_started_at !== null) {
    throw new StorageError(410, 'not_found', 'account is unavailable');
  }
}

function hasValidPlan(plan: PlanId | null): plan is PlanId {
  return plan !== null && Object.prototype.hasOwnProperty.call(PLAN_QUOTA_BYTES, plan);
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
  ttlSeconds = URL_TTL_SECONDS,
): Promise<string> {
  const url = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/u/${userId}/${objectKey}?X-Amz-Expires=${ttlSeconds}`;
  const signed = await client.sign(url, { method, aws: { signQuery: true } });
  return signed.url;
}

async function deleteExpiredOversizedObjects(env: Env, reservations: ExpiredUploadReservationRow[]): Promise<void> {
  for (let offset = 0; offset < reservations.length; offset += 20) {
    const chunk = reservations.slice(offset, offset + 20);
    const objects = await Promise.all(chunk.map(async (reservation) => ({
      reservation,
      object: await env.BUCKET.head(`u/${reservation.user_id}/${reservation.object_key}`),
    })));
    for (const { reservation, object } of objects) {
      if (!object || (Number.isSafeInteger(object.size) && object.size >= 0 && object.size <= reservation.reserved_size)) continue;

      const current = await env.DB.prepare(
        `SELECT reserved_size, created_at, expires_at FROM upload_reservations
         WHERE user_id = ? AND object_key = ?`,
      ).bind(reservation.user_id, reservation.object_key).first<CurrentUploadReservationRow>();
      if (
        !current || current.reserved_size !== reservation.reserved_size ||
        current.created_at !== reservation.created_at || current.expires_at !== reservation.expires_at
      ) continue;

      // R2 deletion cannot be transactional with D1, so this generation check is best-effort.
      await env.BUCKET.delete(`u/${reservation.user_id}/${reservation.object_key}`);
    }
  }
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
      item.size < 1 ||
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
  const [activeManifest, user] = await Promise.all([
    getManifestState(env, userId),
    getStorageUser(env, userId),
  ]);
  requireStorageAccount(user);
  const request = parseUploadRequest(await readJson(req));
  if (request.objects.some(({ objectKey }) => objectKey === MANIFEST_OBJECT_KEY)) {
    throw new StorageError(400, 'invalid_request', 'manifest must be uploaded with a staging key');
  }
  if (activeManifest?.object_key && request.objects.some(({ objectKey }) => objectKey === activeManifest.object_key)) {
    throw new StorageError(400, 'invalid_request', 'active manifest cannot be reused as a staging key');
  }
  if (!isSubscriptionUsable(user.subscription_status)) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }

  const quotaBytes = quotaFor(user.plan);
  const now = new Date();
  const nowIso = now.toISOString();
  const reservationExpiresAt = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  const multipartCutoff = new Date(now.getTime() - MULTIPART_PENDING_WINDOW_MS).toISOString();
  const canonicalObjectKeys = [...new Set(request.objects.map((object) => object.objectKey))];
  const expiredReservations = await env.DB.prepare(
    `SELECT user_id, object_key, reserved_size, created_at, expires_at
     FROM upload_reservations
     WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?)) AND expires_at <= ?`,
  ).bind(userId, JSON.stringify(canonicalObjectKeys), nowIso).all<ExpiredUploadReservationRow>();
  // D1 and R2 cannot be updated transactionally; inspect only rows this request may replace.
  await deleteExpiredOversizedObjects(env, expiredReservations.results);

  const reservation = await env.DB.prepare(
    `WITH input AS (
       SELECT json_extract(value, '$.objectKey') AS object_key,
              CAST(json_extract(value, '$.size') AS INTEGER) AS reserved_size,
              CAST(key AS INTEGER) AS position
       FROM json_each(?)
     ), canonical AS (
       SELECT current.object_key, current.reserved_size
       FROM input AS current
       WHERE NOT EXISTS (
         SELECT 1 FROM input AS later
         WHERE later.object_key = current.object_key AND later.position > current.position
       )
     )
     INSERT INTO upload_reservations (user_id, object_key, reserved_size, created_at, expires_at)
     SELECT ?, canonical.object_key, canonical.reserved_size, ?, ?
     FROM canonical
     WHERE EXISTS (
       SELECT 1 FROM users
       WHERE id = ?
         AND deletion_started_at IS NULL
         AND bytes_used
           + COALESCE((
             SELECT SUM(active.reserved_size)
             FROM upload_reservations AS active
             WHERE active.user_id = ? AND active.expires_at > ?
               AND NOT EXISTS (
                 SELECT 1 FROM canonical
                 WHERE canonical.object_key = active.object_key
               )
           ), 0)
           + COALESCE((
             SELECT SUM(pending.size) FROM multipart_uploads AS pending
             WHERE pending.user_id = ? AND pending.status = 'pending' AND pending.created_at >= ?
           ), 0)
           + COALESCE((SELECT SUM(reserved_size) FROM canonical), 0)
           <= ?
     )
     ON CONFLICT(user_id, object_key) DO UPDATE SET
       reserved_size = excluded.reserved_size,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`,
  ).bind(
    JSON.stringify(request.objects),
    userId,
    nowIso,
    reservationExpiresAt,
    userId,
    userId,
    nowIso,
    userId,
    multipartCutoff,
    quotaBytes,
  ).run();
  const uniqueObjectCount = new Set(request.objects.map((object) => object.objectKey)).size;
  if (reservation.meta.changes !== uniqueObjectCount) {
    throw new StorageError(413, 'quota_exceeded', 'storage quota exceeded');
  }

  const client = awsClient(env);
  const urls = await Promise.all(request.objects.map(async ({ objectKey }) => {
    const ttl = MANIFEST_STAGING_KEY_PATTERN.test(objectKey) ? MANIFEST_URL_TTL_SECONDS : URL_TTL_SECONDS;
    // An owner can still re-PUT a newly adopted manifest name until this staging URL expires (5 minutes);
    // only the owner receives it, and manifest AEAD validation detects any resulting corruption.
    return {
      objectKey,
      url: await presign(client, env, userId, objectKey, 'PUT', ttl),
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };
  }));
  return Response.json({ urls });
}

async function handleDownloadUrls(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  requireStorageAccount(await getStorageUser(env, userId));
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKeys = requireObjectKeys(value.objectKeys, 'object keys');
  const manifestState = await getManifestState(env, userId);
  const client = awsClient(env);
  const expiresAt = new Date(Date.now() + URL_TTL_SECONDS * 1000).toISOString();
  const resolved = await Promise.all(objectKeys.map(async (objectKey) => {
    if (objectKey === MANIFEST_OBJECT_KEY) {
      const actualKey = manifestState?.object_key;
      if (!actualKey || !OBJECT_KEY_PATTERN.test(actualKey)) return null;
      const object = await env.BUCKET.head(`u/${userId}/${actualKey}`);
      if (!object) return null;
      return {
        objectKey: MANIFEST_OBJECT_KEY,
        url: await presign(client, env, userId, actualKey, 'GET'),
        expiresAt,
      };
    }
    return {
      objectKey,
      url: await presign(client, env, userId, objectKey, 'GET'),
      expiresAt,
    };
  }));
  return Response.json({
    urls: resolved.filter((item): item is NonNullable<typeof item> => item !== null),
    manifestVersion: manifestState?.version ?? 0,
  });
}

interface CommitRequest {
  uploaded: string[];
  deleted: string[];
  manifest?: { stagingKey: string; baseVersion: number };
}

function parseCommitRequest(value: unknown): CommitRequest {
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const uploaded = Array.from(new Set(requireObjectKeys(value.uploaded, 'uploaded keys')));
  const deleted = Array.from(new Set(requireObjectKeys(value.deleted, 'deleted keys')));
  if (uploaded.some((key) => key === MANIFEST_OBJECT_KEY || MANIFEST_STAGING_KEY_PATTERN.test(key))) {
    throw new StorageError(400, 'invalid_request', 'manifest keys must use the manifest field');
  }
  const deletedSet = new Set(deleted);
  if (uploaded.some((key) => deletedSet.has(key))) {
    throw new StorageError(400, 'invalid_request', 'uploaded and deleted keys must not overlap');
  }
  if (value.manifest === undefined) return { uploaded, deleted };
  if (
    !isRecord(value.manifest) ||
    typeof value.manifest.stagingKey !== 'string' ||
    !MANIFEST_STAGING_KEY_PATTERN.test(value.manifest.stagingKey) ||
    typeof value.manifest.baseVersion !== 'number' ||
    !Number.isSafeInteger(value.manifest.baseVersion) ||
    value.manifest.baseVersion < 0
  ) {
    throw new StorageError(400, 'invalid_request', 'invalid manifest update');
  }
  return {
    uploaded,
    deleted,
    manifest: { stagingKey: value.manifest.stagingKey, baseVersion: value.manifest.baseVersion },
  };
}

async function getManifestState(env: Env, userId: string): Promise<ManifestStateRow | null> {
  return env.DB.prepare(
    'SELECT version, object_key, object_size FROM manifest_state WHERE user_id = ?',
  ).bind(userId).first<ManifestStateRow>();
}

async function processManifestCommit(
  env: Env,
  userId: string,
  manifest: NonNullable<CommitRequest['manifest']>,
  actualSize: number,
  state: ManifestStateRow | null,
  priorSize: number,
): Promise<{ status: 'applied' | 'conflict'; version: number }> {
  const targetVersion = manifest.baseVersion + 1;
  const delta = actualSize - priorSize;
  const reservationKeys = JSON.stringify([manifest.stagingKey]);

  // D1 batches run in one SQLite transaction. The usage write is guarded by the
  // same preconditions as the compare-and-set statements below it, so either the
  // whole winner transaction commits or the loser leaves usage unchanged.
  const usageUpdate = env.DB.prepare(
    `UPDATE users
     SET bytes_used = MAX(0, bytes_used + ?)
     WHERE id = ? AND deletion_started_at IS NULL
       AND subscription_status IN ('active', 'trialing')
       AND (
         (? = 0 AND NOT EXISTS (
           SELECT 1 FROM manifest_state WHERE user_id = ?
         ))
         OR EXISTS (
           SELECT 1 FROM manifest_state WHERE user_id = ? AND version = ?
         )
       )`,
  ).bind(
    delta,
    userId,
    manifest.baseVersion,
    userId,
    userId,
    manifest.baseVersion,
  );
  const updateExisting = env.DB.prepare(
    `UPDATE manifest_state SET version = version + 1, object_key = ?, object_size = ?
     WHERE user_id = ? AND version = ?
       AND EXISTS (
         SELECT 1 FROM users
         WHERE id = ? AND deletion_started_at IS NULL
           AND subscription_status IN ('active', 'trialing')
       )`,
  ).bind(manifest.stagingKey, actualSize, userId, manifest.baseVersion, userId);
  const insertInitial = env.DB.prepare(
    `INSERT OR IGNORE INTO manifest_state (user_id, version, object_key, object_size)
     SELECT ?, 1, ?, ?
     WHERE ? = 0 AND EXISTS (
       SELECT 1 FROM users
       WHERE id = ? AND deletion_started_at IS NULL
         AND subscription_status IN ('active', 'trialing')
     )`,
  ).bind(userId, manifest.stagingKey, actualSize, manifest.baseVersion, userId);
  const removeReservation = env.DB.prepare(
    'DELETE FROM upload_reservations WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))',
  ).bind(userId, reservationKeys);

  const results = await env.DB.batch([usageUpdate, updateExisting, insertInitial, removeReservation]);
  const applied = results[1]?.meta.changes === 1 || results[2]?.meta.changes === 1;

  if (applied) {
    if (state?.object_key) {
      try {
        await env.BUCKET.delete(`u/${userId}/${state.object_key}`);
      } catch {
        // The orphan sweep recovers old manifest objects if R2 cleanup fails.
      }
    }
    return { status: 'applied', version: targetVersion };
  }

  const current = await getManifestState(env, userId);
  const version = current?.version ?? 0;
  // An identical concurrent retry may have won with this exact object. Keep the
  // now-active object and remove only a losing, unreferenced staging object.
  if (current?.object_key !== manifest.stagingKey) {
    try {
      await env.BUCKET.delete(`u/${userId}/${manifest.stagingKey}`);
    } catch {
      // The orphan sweep recovers unreferenced staging objects if R2 cleanup fails.
    }
  }
  return { status: 'conflict', version };
}

async function handleCommit(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const user = await getStorageUser(env, userId);
  requireStorageAccount(user);
  const { uploaded, deleted, manifest } = parseCommitRequest(await readJson(req));

  // Signed PUT URLs cannot enforce a size limit, so commit checks every R2 HEAD against its reservation.
  const nowIso = new Date().toISOString();
  let manifestActualSize: number | undefined;
  let manifestState: ManifestStateRow | null = null;
  let priorManifestSize = 0;
  if (manifest) {
    const [stagedObject, reservation, state] = await Promise.all([
      env.BUCKET.head(`u/${userId}/${manifest.stagingKey}`),
      env.DB.prepare(
        `SELECT reserved_size FROM upload_reservations
         WHERE user_id = ? AND object_key = ? AND expires_at > ?`,
      ).bind(userId, manifest.stagingKey, nowIso).first<{ reserved_size: number }>(),
      getManifestState(env, userId),
    ]);
    if (
      !stagedObject ||
      !Number.isSafeInteger(stagedObject.size) ||
      stagedObject.size < 0 ||
      !reservation ||
      !Number.isSafeInteger(reservation.reserved_size) ||
      reservation.reserved_size < 0 ||
      stagedObject.size > reservation.reserved_size
    ) {
      throw new StorageError(400, 'invalid_request', 'manifest staging object is invalid');
    }
    if (state?.object_key === manifest.stagingKey) {
      throw new StorageError(400, 'invalid_request', 'manifest staging key is already active');
    }
    if (state?.object_key) {
      if (!OBJECT_KEY_PATTERN.test(state.object_key)) throw new Error('invalid manifest object key');
      const prior = await env.BUCKET.head(`u/${userId}/${state.object_key}`);
      if (prior) {
        if (!Number.isSafeInteger(prior.size) || prior.size < 0) throw new Error('invalid R2 object size');
        priorManifestSize = prior.size;
      } else if (state.object_size !== null && Number.isSafeInteger(state.object_size) && state.object_size >= 0) {
        priorManifestSize = state.object_size;
      }
    }
    manifestState = state;
    manifestActualSize = stagedObject.size;
  }

  const deletedKeySet = new Set(deleted);
  if (manifest && deletedKeySet.has(manifest.stagingKey)) {
    throw new StorageError(400, 'invalid_request', 'manifest staging key cannot be deleted in the same commit');
  }
  if (deleted.some((key) => MANIFEST_STAGING_KEY_PATTERN.test(key))) {
    const stateForDeletion = manifest ? manifestState : await getManifestState(env, userId);
    if (stateForDeletion?.object_key && deletedKeySet.has(stateForDeletion.object_key)) {
      throw new StorageError(400, 'invalid_request', 'active manifest object cannot be deleted as a data object');
    }
  }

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

  const uploadedJson = JSON.stringify(uploaded);
  const [singleReservations, priorObjects] = await Promise.all([
    env.DB.prepare(
      `SELECT object_key, reserved_size FROM upload_reservations
       WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?)) AND expires_at > ?`,
    ).bind(userId, uploadedJson, nowIso).all<UploadReservationRow>(),
    env.DB.prepare(
      `SELECT object_key, size FROM object_usage
       WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))`,
    ).bind(userId, JSON.stringify([...new Set([...uploaded, ...deleted])])).all<ObjectSizeRow>(),
  ]);

  const reservationSizes = new Map<string, number>();
  for (const row of singleReservations.results) reservationSizes.set(row.object_key, row.reserved_size);
  const priorSizes = new Map(priorObjects.results.map((row) => [row.object_key, row.size]));
  const allowInactiveRecommits = !manifest && uploaded.every((objectKey) => priorSizes.has(objectKey));
  if (!isSubscriptionUsable(user.subscription_status) && !allowInactiveRecommits) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }
  const rejected = new Set<string>();
  for (const object of actualSizes) {
    const reservedSize = reservationSizes.get(object.objectKey);
    const isFinalizedRecommit = priorSizes.has(object.objectKey);
    if ((!isFinalizedRecommit && reservedSize === undefined) || (reservedSize !== undefined && object.size > reservedSize)) {
      rejected.add(object.objectKey);
    }
  }

  const accepted = actualSizes.filter((object) => !rejected.has(object.objectKey));
  const removedKeys = new Set([...deleted, ...rejected]);
  const quotaBytes = quotaFor(user.plan);
  const projectedUsage = (): number => Math.max(0,
    user.bytes_used
      + accepted.reduce((sum, object) => sum + object.size - (priorSizes.get(object.objectKey) ?? 0), 0)
      - [...removedKeys].reduce((sum, objectKey) => sum + (priorSizes.get(objectKey) ?? 0), 0),
  );
  const overflowCandidates = accepted.slice().sort((a, b) => b.size - a.size);
  while (projectedUsage() > quotaBytes && overflowCandidates.length > 0) {
    const overflow = overflowCandidates.shift()!;
    rejected.add(overflow.objectKey);
    removedKeys.add(overflow.objectKey);
    accepted.splice(accepted.findIndex((object) => object.objectKey === overflow.objectKey), 1);
  }

  const deleteKeys = [...removedKeys].map((objectKey) => `u/${userId}/${objectKey}`);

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
     WHERE id = ? AND deletion_started_at IS NULL
       AND (subscription_status IN ('active', 'trialing') OR ? = 1)
     RETURNING bytes_used, plan`,
  ).bind(JSON.stringify(accepted), JSON.stringify([...removedKeys]), userId, Number(allowInactiveRecommits));
  const upsertObjects = env.DB.prepare(
    `INSERT INTO object_usage (user_id, object_key, size, updated_at)
     SELECT ?, json_extract(items.value, '$.objectKey'), CAST(json_extract(items.value, '$.size') AS INTEGER), ?
     FROM json_each(?) AS items
     WHERE EXISTS (
       SELECT 1 FROM users
       WHERE id = ? AND deletion_started_at IS NULL
         AND (subscription_status IN ('active', 'trialing') OR ? = 1)
     )
     ON CONFLICT(user_id, object_key) DO UPDATE SET
       size = excluded.size,
       updated_at = excluded.updated_at`,
  ).bind(userId, now, JSON.stringify(accepted), userId, Number(allowInactiveRecommits));
  const removeObjects = env.DB.prepare(
    `DELETE FROM object_usage
     WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))
       AND EXISTS (
         SELECT 1 FROM users
         WHERE id = ? AND deletion_started_at IS NULL
           AND (subscription_status IN ('active', 'trialing') OR ? = 1)
       )`,
  ).bind(userId, JSON.stringify([...removedKeys]), userId, Number(allowInactiveRecommits));
  const removeReservations = env.DB.prepare(
    `DELETE FROM upload_reservations
     WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))
       AND EXISTS (
         SELECT 1 FROM users
         WHERE id = ? AND deletion_started_at IS NULL
           AND (subscription_status IN ('active', 'trialing') OR ? = 1)
       )`,
  ).bind(userId, uploadedJson, userId, Number(allowInactiveRecommits));

  const results = await env.DB.batch([usageUpdate, upsertObjects, removeObjects, removeReservations]);
  const postCommit = results[0]?.results?.[0] as { bytes_used: number; plan: PlanId | null } | undefined;
  if (!postCommit) {
    const currentUser = await getStorageUser(env, userId);
    requireStorageAccount(currentUser);
    if (!isSubscriptionUsable(currentUser.subscription_status) && !allowInactiveRecommits) {
      throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
    }
    throw new StorageError(404, 'not_found', 'account not found');
  }

  // D1 is the source of finalized state. A failed R2 delete is safe because the
  // orphan sweep removes objects after the D1 record is gone.
  for (let offset = 0; offset < deleteKeys.length; offset += 1_000) {
    const batch = deleteKeys.slice(offset, offset + 1_000);
    if (batch.length) {
      try {
        await env.BUCKET.delete(batch);
      } catch {
        // Keep the successful D1 result; orphan collection will retry cleanup.
      }
    }
  }

  let manifestResult: { status: 'applied' | 'conflict'; version: number } | undefined;
  if (manifest && manifestActualSize !== undefined) {
    manifestResult = await processManifestCommit(
      env,
      userId,
      manifest,
      manifestActualSize,
      manifestState,
      priorManifestSize,
    );
  }

  const finalUser = manifestResult?.status === 'applied'
    ? await env.DB.prepare(
      'SELECT id, plan, subscription_status, bytes_used FROM users WHERE id = ?',
    ).bind(userId).first<UserStorageRow>()
    : postCommit;
  if (!finalUser) throw new StorageError(404, 'not_found', 'account not found');
  const manifestResponse = manifestResult ? { manifest: manifestResult } : {};
  const rejectedObjectKeys = uploaded.filter((objectKey) => rejected.has(objectKey));
  if (rejectedObjectKeys.length > 0) {
    return Response.json({
      error: { code: 'quota_exceeded', message: 'storage quota exceeded' },
      rejectedObjectKeys,
      usage: { bytesUsed: finalUser.bytes_used, quotaBytes: quotaFor(finalUser.plan) },
      ...manifestResponse,
    }, { status: 413 });
  }
  return Response.json({
    usage: { bytesUsed: finalUser.bytes_used, quotaBytes: quotaFor(finalUser.plan) },
    ...manifestResponse,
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

async function getMultipartReservation(env: Env, userId: string, cutoff: string, now: string): Promise<MultipartReservationRow> {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM multipart_uploads WHERE user_id = ? AND status = 'pending' AND created_at >= ?) AS pending_count,
       (SELECT COALESCE(SUM(size), 0) FROM multipart_uploads WHERE user_id = ? AND status = 'pending' AND created_at >= ?) AS pending_bytes,
       COALESCE((SELECT SUM(reserved_size) FROM upload_reservations WHERE user_id = ? AND expires_at > ?), 0) AS single_put_bytes`,
  )
    .bind(userId, cutoff, userId, cutoff, userId, now)
    .first<MultipartReservationRow>();
  return row ?? { pending_count: 0, pending_bytes: 0, single_put_bytes: 0 };
}

function checkMultipartCapacity(user: UserStorageRow, reservation: MultipartReservationRow, size: number): void {
  if (reservation.pending_count >= MAX_PENDING_MULTIPARTS) {
    throw new StorageError(429, 'rate_limited', 'too many pending multipart uploads');
  }
  if (user.bytes_used + reservation.single_put_bytes + reservation.pending_bytes + size > quotaFor(user.plan)) {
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
  const user = await getStorageUser(env, userId);
  requireStorageAccount(user);
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKey = requireObjectKey(value.objectKey);
  const size = requireMultipartSize(value.size);
  if (objectKey === MANIFEST_OBJECT_KEY) {
    throw new StorageError(400, 'invalid_request', 'manifest must be uploaded with a staging key');
  }
  const manifestState = await getManifestState(env, userId);
  if (manifestState?.object_key === objectKey) {
    throw new StorageError(400, 'invalid_request', 'active manifest cannot be reused as an upload key');
  }
  const partSize = multipartPartSize(size);
  const partCount = multipartPartCount(size);
  if (!isSubscriptionUsable(user.subscription_status)) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }
  if (!hasValidPlan(user.plan)) throw new StorageError(402, 'subscription_inactive', 'storage plan is unavailable');

  const cutoff = pendingCutoff();
  const reservationNow = new Date().toISOString();
  const reservation = await getMultipartReservation(env, userId, cutoff, reservationNow);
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
         AND deletion_started_at IS NULL
           AND bytes_used + ? + COALESCE((
             SELECT SUM(size) FROM multipart_uploads
             WHERE user_id = ? AND status = 'pending' AND created_at >= ?
            ), 0) + COALESCE((
              SELECT SUM(reserved_size) FROM upload_reservations
              WHERE user_id = ? AND expires_at > ?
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
        userId,
        reservationNow,
        quotaFor(user.plan),
        userId,
        cutoff,
        MAX_PENDING_MULTIPARTS,
      )
      .run();
    if (inserted.meta.changes === 0) {
      const latestUser = await env.DB.prepare(
        'SELECT id, plan, subscription_status, bytes_used, deletion_started_at FROM users WHERE id = ?',
      ).bind(userId).first<UserStorageRow>();
      requireStorageAccount(latestUser);
      if (!isSubscriptionUsable(latestUser.subscription_status)) {
        throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
      }
      if (!hasValidPlan(latestUser.plan)) throw new StorageError(402, 'subscription_inactive', 'storage plan is unavailable');
      const latest = await getMultipartReservation(env, userId, cutoff, new Date().toISOString());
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

async function findOwnedMultipartUpload(
  env: Env,
  userId: string,
  objectKey: string,
  uploadId: string,
): Promise<MultipartUploadRow | null> {
  return env.DB.prepare(
    `SELECT upload_id, user_id, object_key, size, part_size, part_count, status, created_at
     FROM multipart_uploads
     WHERE upload_id = ? AND user_id = ? AND object_key = ?`,
  )
    .bind(uploadId, userId, objectKey)
    .first<MultipartUploadRow>();
}

async function requireOwnedPendingUpload(
  env: Env,
  userId: string,
  objectKey: string,
  uploadId: string,
): Promise<MultipartUploadRow> {
  const upload = await findOwnedMultipartUpload(env, userId, objectKey, uploadId);
  if (!upload || upload.status !== 'pending') throw new StorageError(404, 'not_found', 'upload not found');
  return upload;
}

async function requireMultipartAccess(env: Env, userId: string, upload: MultipartUploadRow): Promise<void> {
  const user = await getStorageUser(env, userId);
  requireStorageAccount(user);
  if (!isSubscriptionUsable(user.subscription_status)) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }
  if (!hasValidPlan(user.plan)) throw new StorageError(402, 'subscription_inactive', 'storage plan is unavailable');
  const createdAt = Date.parse(upload.created_at);
  if (!Number.isFinite(createdAt) || Date.now() - createdAt > MULTIPART_PENDING_WINDOW_MS) {
    throw new StorageError(400, 'invalid_request', 'multipart upload has expired');
  }
}

async function handleMultipartPartUrls(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  requireStorageAccount(await getStorageUser(env, userId));
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKey = requireObjectKey(value.objectKey);
  const uploadId = requireUploadId(value.uploadId);
  const upload = await requireOwnedPendingUpload(env, userId, objectKey, uploadId);
  await requireMultipartAccess(env, userId, upload);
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

  await requireMultipartAccess(env, userId, upload);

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
  const user = await getStorageUser(env, userId);
  requireStorageAccount(user);
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKey = requireObjectKey(value.objectKey);
  const uploadId = requireUploadId(value.uploadId);
  const upload = await findOwnedMultipartUpload(env, userId, objectKey, uploadId);
  if (!upload || upload.status === 'aborted') throw new StorageError(404, 'not_found', 'upload not found');
  const r2Key = `u/${userId}/${objectKey}`;
  if (upload.status === 'completed') {
    const completedObject = await env.BUCKET.head(r2Key);
    if (!completedObject) throw new StorageError(404, 'not_found', 'completed object not found');
    if (!Number.isSafeInteger(completedObject.size) || completedObject.size < 0) throw new Error('invalid R2 object size');
    return Response.json({ size: completedObject.size });
  }

  await requireMultipartAccess(env, userId, upload);
  const currentManifest = await getManifestState(env, userId);
  if (objectKey === MANIFEST_OBJECT_KEY || currentManifest?.object_key === objectKey) {
    throw new StorageError(400, 'invalid_request', 'active manifest cannot be completed as a data object');
  }

  const parts = parseMultipartCompleteParts(value.parts, upload.part_count);

  let object: { size: number } | null | undefined;
  try {
    await env.BUCKET.resumeMultipartUpload(r2Key, uploadId).complete(parts);
  } catch (error) {
    if (!isMissingR2MultipartUpload(error)) {
      throw new StorageError(400, 'invalid_request', 'multipart upload could not be completed');
    }
    object = await env.BUCKET.head(r2Key);
    if (!object) throw new StorageError(400, 'invalid_request', 'multipart upload could not be completed');
  }

  object ??= await env.BUCKET.head(r2Key);
  const actualSize = object?.size ?? -1;
  if (!Number.isSafeInteger(actualSize) || actualSize !== upload.size) {
    let cleanupFailed = false;
    try {
      await env.BUCKET.delete(r2Key);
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
  const completedAt = new Date().toISOString();
  const reservationExpiresAt = new Date(Date.parse(completedAt) + 60 * 60 * 1000).toISOString();
  const finalized = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO upload_reservations (user_id, object_key, reserved_size, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM multipart_uploads
         WHERE upload_id = ? AND user_id = ? AND status = 'pending'
       )
       ON CONFLICT(user_id, object_key) DO UPDATE SET
         reserved_size = excluded.reserved_size,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`,
    ).bind(userId, objectKey, actualSize, completedAt, reservationExpiresAt, uploadId, userId),
    env.DB.prepare(
      "UPDATE multipart_uploads SET status = 'completed' WHERE upload_id = ? AND user_id = ? AND status = 'pending'",
    ).bind(uploadId, userId),
  ]);
  if (finalized[1]?.meta.changes !== 1) {
    const current = await findOwnedMultipartUpload(env, userId, objectKey, uploadId);
    if (current?.status === 'completed') {
      const completedObject = await env.BUCKET.head(r2Key);
      if (!completedObject) throw new StorageError(404, 'not_found', 'completed object not found');
      if (!Number.isSafeInteger(completedObject.size) || completedObject.size < 0) throw new Error('invalid R2 object size');
      return Response.json({ size: completedObject.size });
    }
    throw new StorageError(404, 'not_found', 'upload not found');
  }
  return Response.json({ size: actualSize });
}

async function handleMultipartAbort(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  requireStorageAccount(await getStorageUser(env, userId));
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

async function loadSweepState(env: Env): Promise<LifecycleSweepStateRow> {
  const state = await env.DB.prepare(
    `SELECT user_cursor, active_user_id, active_user_object_cursor,
            deleted_prefix_cursor, active_deleted_prefix, active_deleted_object_cursor
     FROM lifecycle_sweep_state WHERE singleton = 1`,
  ).first<LifecycleSweepStateRow>();
  return state ?? {
    user_cursor: null,
    active_user_id: null,
    active_user_object_cursor: null,
    deleted_prefix_cursor: null,
    active_deleted_prefix: null,
    active_deleted_object_cursor: null,
  };
}

async function saveSweepState(env: Env, state: LifecycleSweepStateRow): Promise<void> {
  await env.DB.prepare(
    `UPDATE lifecycle_sweep_state
     SET user_cursor = ?, active_user_id = ?, active_user_object_cursor = ?,
         deleted_prefix_cursor = ?, active_deleted_prefix = ?, active_deleted_object_cursor = ?
     WHERE singleton = 1`,
  ).bind(
    state.user_cursor,
    state.active_user_id,
    state.active_user_object_cursor,
    state.deleted_prefix_cursor,
    state.active_deleted_prefix,
    state.active_deleted_object_cursor,
  ).run();
}

async function abortExpiredMultipartUploads(env: Env, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - MULTIPART_PENDING_WINDOW_MS).toISOString();
  const expired = await env.DB.prepare(
    `SELECT upload_id, user_id, object_key FROM multipart_uploads
     WHERE status = 'pending' AND created_at <= ? ORDER BY created_at LIMIT ?`,
  ).bind(cutoff, MAX_SWEEP_MULTIPARTS_PER_RUN).all<ExpiredMultipartUploadRow>();
  for (const upload of expired.results) {
    try {
      await abortR2Multipart(env, `u/${upload.user_id}/${upload.object_key}`, upload.upload_id);
    } catch (error) {
      if (!isMissingR2MultipartUpload(error)) continue;
    }
    await env.DB.prepare(
      `DELETE FROM multipart_uploads WHERE upload_id = ? AND status = 'pending' AND created_at <= ?`,
    ).bind(upload.upload_id, cutoff).run();
  }
}

async function objectProtectionSets(
  env: Env,
  userId: string,
  objectKeys: string[],
  nowIso: string,
): Promise<{ finalized: Set<string>; reserved: Set<string>; multipart: Set<string>; manifestKey: string | null }> {
  if (objectKeys.length === 0) return { finalized: new Set(), reserved: new Set(), multipart: new Set(), manifestKey: null };
  const keysJson = JSON.stringify(objectKeys);
  const [finalized, reserved, multipart, manifest] = await Promise.all([
    env.DB.prepare(
      `SELECT object_key FROM object_usage
       WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))`,
    ).bind(userId, keysJson).all<{ object_key: string }>(),
    env.DB.prepare(
      `SELECT object_key FROM upload_reservations
       WHERE user_id = ? AND expires_at > ? AND object_key IN (SELECT value FROM json_each(?))`,
    ).bind(userId, nowIso, keysJson).all<{ object_key: string }>(),
    env.DB.prepare(
      `SELECT object_key FROM multipart_uploads
       WHERE user_id = ? AND status = 'pending' AND object_key IN (SELECT value FROM json_each(?))`,
    ).bind(userId, keysJson).all<{ object_key: string }>(),
    env.DB.prepare('SELECT object_key FROM manifest_state WHERE user_id = ?').bind(userId).first<{ object_key: string | null }>(),
  ]);
  return {
    finalized: new Set(finalized.results.map(({ object_key }) => object_key)),
    reserved: new Set(reserved.results.map(({ object_key }) => object_key)),
    multipart: new Set(multipart.results.map(({ object_key }) => object_key)),
    manifestKey: manifest?.object_key ?? null,
  };
}

function isOlderThanGrace(uploaded: Date, cutoffMs: number): boolean {
  const uploadedMs = uploaded instanceof Date ? uploaded.getTime() : Number.NaN;
  return Number.isFinite(uploadedMs) && uploadedMs < cutoffMs;
}

async function sweepExistingUserPage(
  env: Env,
  userId: string,
  cursor: string | null,
  now: Date,
  objectBudget: number,
): Promise<{ nextCursor: string | null; complete: boolean; scanned: number }> {
  if (objectBudget <= 0) return { nextCursor: cursor, complete: false, scanned: 0 };
  const prefix = `u/${userId}/`;
  const page = await env.BUCKET.list({
    prefix,
    limit: Math.min(SWEEP_PAGE_SIZE, objectBudget),
    ...(cursor ? { cursor } : {}),
  });
  const scanned = page.objects.length;
  const objectKeys = page.objects
    .filter((object) => object.key.startsWith(prefix))
    .map((object) => object.key.slice(prefix.length));
  const protectedKeys = await objectProtectionSets(env, userId, objectKeys, now.toISOString());
  const deleteKeys = page.objects.flatMap((object) => {
    if (!object.key.startsWith(prefix) || !isOlderThanGrace(object.uploaded, now.getTime() - ORPHAN_GRACE_MS)) return [];
    const objectKey = object.key.slice(prefix.length);
    if (
      protectedKeys.finalized.has(objectKey) || protectedKeys.reserved.has(objectKey) ||
      protectedKeys.multipart.has(objectKey) || protectedKeys.manifestKey === objectKey
    ) return [];
    return [object.key];
  });
  if (deleteKeys.length > 0) await env.BUCKET.delete(deleteKeys);
  return {
    nextCursor: page.truncated ? page.cursor : null,
    complete: !page.truncated,
    scanned,
  };
}

async function sweepNonexistentUserPage(
  env: Env,
  prefix: string,
  cursor: string | null,
  now: Date,
  objectBudget: number,
): Promise<{ nextCursor: string | null; complete: boolean; scanned: number }> {
  if (objectBudget <= 0) return { nextCursor: cursor, complete: false, scanned: 0 };
  const page = await env.BUCKET.list({
    prefix,
    limit: Math.min(SWEEP_PAGE_SIZE, objectBudget),
    ...(cursor ? { cursor } : {}),
  });
  const cutoff = now.getTime() - ORPHAN_GRACE_MS;
  const deleteKeys = page.objects
    .filter((object) => object.key.startsWith(prefix) && isOlderThanGrace(object.uploaded, cutoff))
    .map(({ key }) => key);
  if (deleteKeys.length > 0) await env.BUCKET.delete(deleteKeys);
  return {
    nextCursor: page.truncated ? page.cursor : null,
    complete: !page.truncated,
    scanned: page.objects.length,
  };
}

async function findNextUserId(env: Env, cursor: string | null): Promise<string | null> {
  const result = await env.DB.prepare(
    `SELECT id FROM users
     WHERE (? IS NULL OR id > ?) ORDER BY id LIMIT 1`,
  ).bind(cursor, cursor).first<{ id: string }>();
  return result?.id ?? null;
}

async function userExists(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first<{ id: string }>();
  return row !== null;
}

/** Collects stale objects that have no finalized, reserved, pending, or manifest reference. */
export async function sweepOrphans(env: Env, now: Date): Promise<void> {
  await env.DB.prepare('DELETE FROM upload_reservations WHERE expires_at <= ?').bind(now.toISOString()).run();
  await abortExpiredMultipartUploads(env, now);

  const state = await loadSweepState(env);
  let objectBudget = MAX_SWEEP_OBJECTS_PER_RUN;
  let usersVisited = 0;
  while (usersVisited < MAX_SWEEP_USERS_PER_RUN && objectBudget > 0) {
    if (!state.active_user_id) {
      const nextUserId = await findNextUserId(env, state.user_cursor);
      if (!nextUserId) {
        state.user_cursor = null;
        break;
      }
      state.active_user_id = nextUserId;
      state.active_user_object_cursor = null;
    }

    const userId = state.active_user_id;
    usersVisited += 1;
    if (!await userExists(env, userId)) {
      state.user_cursor = userId;
      state.active_user_id = null;
      state.active_user_object_cursor = null;
      continue;
    }
    const page = await sweepExistingUserPage(
      env,
      userId,
      state.active_user_object_cursor,
      now,
      objectBudget,
    );
    objectBudget -= page.scanned;
    if (page.complete) {
      state.user_cursor = userId;
      state.active_user_id = null;
      state.active_user_object_cursor = null;
    } else {
      state.active_user_object_cursor = page.nextCursor;
      break;
    }
  }

  const prefixBudget = Math.max(0, MAX_SWEEP_USERS_PER_RUN - usersVisited);
  let prefixesVisited = 0;
  while (prefixesVisited < prefixBudget && objectBudget > 0) {
    if (!state.active_deleted_prefix) {
      const prefixPage = await env.BUCKET.list({
        prefix: 'u/',
        delimiter: '/',
        limit: 1,
        ...(state.deleted_prefix_cursor ? { cursor: state.deleted_prefix_cursor } : {}),
      });
      const prefix = prefixPage.delimitedPrefixes[0];
      if (!prefix) {
        state.deleted_prefix_cursor = null;
        break;
      }
      state.deleted_prefix_cursor = prefixPage.truncated ? prefixPage.cursor : null;
      state.active_deleted_prefix = prefix;
      state.active_deleted_object_cursor = null;
    }

    const prefix = state.active_deleted_prefix;
    const userId = prefix.startsWith('u/') && prefix.endsWith('/')
      ? prefix.slice(2, -1)
      : '';
    prefixesVisited += 1;
    if (userId && await userExists(env, userId)) {
      state.active_deleted_prefix = null;
      state.active_deleted_object_cursor = null;
      if (state.deleted_prefix_cursor === null) break;
      continue;
    }
    const page = await sweepNonexistentUserPage(
      env,
      prefix,
      state.active_deleted_object_cursor,
      now,
      objectBudget,
    );
    objectBudget -= page.scanned;
    if (page.complete) {
      state.active_deleted_prefix = null;
      state.active_deleted_object_cursor = null;
      if (state.deleted_prefix_cursor === null) break;
    } else {
      state.active_deleted_object_cursor = page.nextCursor;
      break;
    }
  }

  await saveSweepState(env, state);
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
