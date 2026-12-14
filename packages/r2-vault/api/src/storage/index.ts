import { AwsClient } from 'aws4fetch';
import {
  MULTIPART_MAX_OBJECT_BYTES,
  MANIFEST_OBJECT_KEY,
  MANIFEST_QUOTA_ALLOWANCE_BYTES,
  PLAN_MONTHLY_SYNC_LIMIT,
  PLAN_QUOTA_BYTES,
  MULTIPART_THRESHOLD_BYTES,
  isSubscriptionUsable,
  multipartPartCount,
  multipartPartSize,
} from 'r2-vault-contracts';
import type { ApiError, CommitResponse, DownloadUrlsResponse, PlanId, UploadUrlsRequest } from 'r2-vault-contracts';
import { authenticate } from '../auth/index.js';
import type { Env } from '../env.js';
import { reserveUploadOps, UploadLimitError } from './upload-ops.js';

const MAX_BATCH_SIZE = 500;
const URL_TTL_SECONDS = 900;
const UPLOAD_RESERVATION_TTL_MS = 60 * 60 * 1000;
const COMMIT_GRACE_MS = 60 * 60 * 1000;
const PUT_CLAIM_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MULTIPART_URL_TTL_SECONDS = 60 * 60;
const MULTIPART_PENDING_WINDOW_MS = 24 * 60 * 60 * 1000;
const ORPHAN_GRACE_MS = 2 * 60 * 60 * 1000;
export const MAX_SWEEP_USERS_PER_RUN = 200;
export const MAX_SWEEP_OBJECTS_PER_RUN = 1_000;
const MAX_SWEEP_MULTIPARTS_PER_RUN = 100;
const MAX_SWEEP_COMPLETED_UPLOADS_PER_RUN = 100;
const MAX_SWEEP_STALE_RESERVATIONS_PER_RUN = 1_000;
// Paid Workers: D1 1,000 calls (one per batch), 10,000 total subrequests;
// Free: D1 50, 50 external / 1,000 internal. This hourly cron uses the Paid budget.
// https://developers.cloudflare.com/d1/platform/limits/
// https://developers.cloudflare.com/workers/platform/limits/
// The three phases plus acquire/load/release use at most 771 D1 calls and
// 3,006 subrequests. Stop issuing work after 9 of the 10 leased minutes
// to leave room for an in-flight request and stay below the 15-minute cron limit.
const SWEEP_LEASE_MS = 10 * 60 * 1000;
const SWEEP_DEADLINE_MS = 9 * 60 * 1000;
const SWEEP_PAGE_SIZE = 100;
const SWEEP_NAME = 'storage-orphans';
const MAX_PENDING_MULTIPARTS = 10;
const MAX_MULTIPART_ETAG_LENGTH = 1024;
const MULTIPART_PART_DOMAIN = 'r2-vault/multipart-part/v1';
const OBJECT_PUT_DOMAIN = 'r2-vault/object-put/v1';
const OBJECT_GET_DOMAIN = 'r2-vault/object-get/v1';
const OBJECT_PATH = '/v1/storage/object';
const OBJECT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}(?:\.enc)?$/;
const VERSION_OBJECT_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MANIFEST_STAGING_KEY_PATTERN = /^manifest-[A-Za-z0-9_-]{16,64}\.enc$/;
function uploadOpsKind(objectKey: string): 'data' | 'manifest' {
  return MANIFEST_STAGING_KEY_PATTERN.test(objectKey) ? 'manifest' : 'data';
}

function manifestStagingKeySql(key: string): string {
  return `(${key} GLOB 'manifest-*.enc' AND LENGTH(${key}) BETWEEN 29 AND 77
    AND SUBSTR(${key}, 10, LENGTH(${key}) - 13) NOT GLOB '*[^A-Za-z0-9_-]*')`;
}

function usesManifestAllowanceSql(key: string, size: string): string {
  return `(${manifestStagingKeySql(key)} AND ${size} <= ${MANIFEST_QUOTA_ALLOWANCE_BYTES})`;
}

// Expired multipart rows still own their key. Count their manifest bytes until
// abort because a completion that started before expiry may still publish them.
function outstandingUploads(user: string, now: string, cutoff: string, exclude: string): string {
  return `SELECT reservation.object_key, reservation.reserved_size AS size
    FROM upload_reservations AS reservation
    WHERE reservation.user_id = ${user} AND ${exclude}
      AND (reservation.expires_at > ${now} OR reservation.put_started_at IS NOT NULL OR reservation.put_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = ${user} AND object_key = reservation.object_key)
    UNION ALL
    SELECT pending.object_key, pending.size FROM multipart_uploads AS pending
    WHERE pending.user_id = ${user} AND pending.status = 'pending'
      AND (pending.created_at >= ${cutoff} OR ${manifestStagingKeySql('pending.object_key')})
      AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = ${user} AND object_key = pending.object_key)`;
}

const usesManifestAllowance = usesManifestAllowanceSql('object_key', 'size');
const stagingBytes = `COALESCE(SUM(size) FILTER (WHERE ${usesManifestAllowance}), 0)`;
const dataBytes = `COALESCE(SUM(size) FILTER (WHERE NOT ${usesManifestAllowance}), 0)`;

async function requireUnfinalizedKeys(env: Env, userId: string, keysJson: string): Promise<void> {
  const finalized = await env.DB.prepare(
    'SELECT object_key FROM object_usage WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?)) LIMIT 1',
  ).bind(userId, keysJson).first<{ object_key: string }>();
  if (finalized) throw new StorageError(400, 'invalid_request', 'finalized object key cannot be reused');
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMPLETED_GENERATIONS_EXIST = `NOT EXISTS (
  SELECT 1 FROM json_each(?) AS generation WHERE NOT EXISTS (
    SELECT 1 FROM upload_reservations WHERE user_id = ?
      AND object_key = json_extract(generation.value, '$.object_key')
      AND id IS json_extract(generation.value, '$.id')
      AND created_at = json_extract(generation.value, '$.created_at')
      AND put_at IS json_extract(generation.value, '$.put_at')
      AND NOT EXISTS (
        SELECT 1 FROM multipart_uploads AS pending
        WHERE pending.user_id = upload_reservations.user_id
          AND pending.object_key = upload_reservations.object_key AND pending.status = 'pending'
      )
  )
)`;
const encoder = new TextEncoder();

type StorageErrorCode = 'invalid_request' | 'unauthorized' | 'subscription_inactive' | 'quota_exceeded' | 'sync_limit_exceeded' | 'rate_limited' | 'not_found' | 'internal';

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
  data_bytes: number;
  staging_bytes: number;
  finalized: number;
  key_busy: number;
}

interface UploadReservationRow {
  object_key: string;
  reserved_size: number;
  id: string | null;
  created_at: string;
  put_at: string | null;
  put_started_at: string | null;
}

interface ObjectPutReservationRow extends UploadReservationRow {
  expires_at: string;
}

interface ObjectSizeRow {
  object_key: string;
  size: number;
  updated_at: string;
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

interface ExpiredUploadReservationRow {
  user_id: string;
  object_key: string;
  reserved_size: number;
  created_at: string;
  expires_at: string;
}

interface CurrentUploadReservationRow {
  reserved_size: number;
  created_at: string;
  expires_at: string;
}

interface AbandonedUploadRow {
  user_id: string;
  object_key: string;
  id: string | null;
  created_at: string;
  put_at: string;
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
  if (error instanceof UploadLimitError) {
    return Response.json({
      error: { code: 'upload_limit_exceeded', message: error.message },
      limitScope: error.limitScope,
      uploadOps: error.uploadOps,
      manifestUploadOps: error.manifestUploadOps,
    } satisfies ApiError, { status: 403 });
  }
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

async function syncsUsedThisMonth(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT sync_count FROM sync_usage
     WHERE user_id = ? AND month_key = strftime('%Y-%m', 'now')`,
  ).bind(userId).first<{ sync_count: number }>();
  return row?.sync_count ?? 0;
}

async function assertSyncLimitAvailable(env: Env, userId: string, plan: PlanId | null): Promise<void> {
  if (plan === null) return;
  const limit = PLAN_MONTHLY_SYNC_LIMIT[plan];
  if (limit === null) return;
  if (await syncsUsedThisMonth(env, userId) >= limit) {
    throw new StorageError(403, 'sync_limit_exceeded', 'monthly sync limit exceeded');
  }
}

async function requireUser(req: Request, env: Env): Promise<{ userId: string }> {
  const user = await authenticate(req, env);
  if (!user) throw new StorageError(401, 'unauthorized', 'unauthorized');
  return user;
}

async function getStorageUser(env: Env, userId: string): Promise<UserStorageRow | null> {
  return env.DB.prepare(STORAGE_USER_SELECT).bind(userId).first<UserStorageRow>();
}

const STORAGE_USER_SELECT = 'SELECT id, plan, subscription_status, bytes_used, deletion_started_at FROM users WHERE id = ?';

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
): Promise<string> {
  const url = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/u/${userId}/${objectKey}?X-Amz-Expires=${URL_TTL_SECONDS}`;
  const signed = await client.sign(url, { method: 'GET', aws: { signQuery: true } });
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
         WHERE user_id = ? AND object_key = ? AND id IS NULL
           AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = upload_reservations.user_id
             AND object_key = upload_reservations.object_key)`,
      ).bind(reservation.user_id, reservation.object_key).first<CurrentUploadReservationRow>();
      if (
        !current || current.reserved_size !== reservation.reserved_size ||
        current.created_at !== reservation.created_at || current.expires_at !== reservation.expires_at
      ) continue;

      await deleteUnprotectedGeneration(env, reservation.user_id, object, new Date().toISOString(), Infinity);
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
      item.size > MULTIPART_THRESHOLD_BYTES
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

  const now = new Date();
  const nowIso = now.toISOString();
  const reservationExpiresAt = new Date(now.getTime() + UPLOAD_RESERVATION_TTL_MS).toISOString();
  const multipartCutoff = new Date(now.getTime() - MULTIPART_PENDING_WINDOW_MS).toISOString();
  const byObjectKey = new Map<string, UploadUrlsRequest['objects'][number]>();
  for (const object of request.objects) {
    const previous = byObjectKey.get(object.objectKey);
    if (previous && previous.size !== object.size) {
      throw new StorageError(409, 'invalid_request', 'object has conflicting sizes in the upload batch');
    }
    byObjectKey.set(object.objectKey, object);
  }
  const canonical = [...byObjectKey.values()];
  const keysJson = JSON.stringify(canonical.map(({ objectKey }) => objectKey));
  if (canonical.length) await requireUnfinalizedKeys(env, userId, keysJson);
  if (!isSubscriptionUsable(user.subscription_status)) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }
  if (canonical.length === 0) return Response.json({ urls: [] });
  await assertSyncLimitAvailable(env, userId, user.plan);
  const expiredReservations = await env.DB.prepare(
    `SELECT user_id, object_key, reserved_size, created_at, expires_at
     FROM upload_reservations
     WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?)) AND expires_at <= ? AND id IS NULL
       AND NOT EXISTS (SELECT 1 FROM object_usage AS finalized
         WHERE finalized.user_id = upload_reservations.user_id AND finalized.object_key = upload_reservations.object_key)`,
  ).bind(userId, keysJson, nowIso).all<ExpiredUploadReservationRow>();
  // Old direct-to-R2 URLs could leave oversized objects behind.
  await deleteExpiredOversizedObjects(env, expiredReservations.results);

  const inputs = JSON.stringify(canonical.map((object) => ({ ...object, id: crypto.randomUUID() })));
  // Staging has its own bounded allowance. A winning CAS accounts for the manifest delta.
  const reservations = await env.DB.prepare(
    `WITH input AS (
       SELECT json_extract(value, '$.objectKey') AS object_key,
              CAST(json_extract(value, '$.size') AS INTEGER) AS reserved_size,
              json_extract(value, '$.id') AS id
       FROM json_each(?1)
     ), existing AS MATERIALIZED (
       SELECT object_key, reserved_size, created_at, expires_at, id, put_started_at, put_at
       FROM upload_reservations
       WHERE user_id = ?2 AND (expires_at > ?3 OR put_started_at IS NOT NULL OR put_at IS NOT NULL)
         AND object_key IN (SELECT object_key FROM input)
     ), outstanding AS (
       SELECT object_key, reserved_size AS size FROM input
       UNION ALL
       ${outstandingUploads('?2', '?3', '?5', 'reservation.object_key NOT IN (SELECT object_key FROM input)')}
     ), capacity AS MATERIALIZED (
       SELECT ${dataBytes} AS data_bytes, ${stagingBytes} AS staging_bytes FROM outstanding
     ), growth AS (
       SELECT ${dataBytes} AS data_bytes, ${stagingBytes} AS staging_bytes FROM (
         SELECT input.object_key, input.reserved_size AS size FROM input LEFT JOIN existing USING (object_key)
         WHERE existing.object_key IS NULL
       )
     )
     INSERT INTO upload_reservations (user_id, object_key, reserved_size, created_at, expires_at, id, put_started_at, put_at)
     SELECT ?2, input.object_key, input.reserved_size, COALESCE(existing.created_at, ?3),
            COALESCE(existing.expires_at, ?4), COALESCE(existing.id, input.id),
            existing.put_started_at, existing.put_at
     FROM input LEFT JOIN existing USING (object_key)
     WHERE EXISTS (
       SELECT 1 FROM users WHERE id = ?2 AND deletion_started_at IS NULL AND plan IS ?6
         AND subscription_status IN ('active', 'trialing')
         AND NOT EXISTS (
           SELECT 1 FROM manifest_state WHERE user_id = ?2 AND object_key IN (SELECT object_key FROM input)
         )
         AND NOT EXISTS (
           SELECT 1 FROM object_usage WHERE user_id = ?2 AND object_key IN (SELECT object_key FROM input)
         )
         AND NOT EXISTS (
           SELECT 1 FROM existing JOIN input USING (object_key)
           WHERE existing.reserved_size <> input.reserved_size OR existing.expires_at <= ?3
         )
         AND NOT EXISTS (
           SELECT 1 FROM multipart_uploads WHERE user_id = ?2 AND status = 'pending'
             AND object_key IN (SELECT object_key FROM input)
         )
         AND EXISTS (
           SELECT 1 FROM growth CROSS JOIN capacity
           WHERE (growth.data_bytes = 0 OR users.bytes_used + capacity.data_bytes <= ?7)
             AND (growth.staging_bytes = 0 OR capacity.staging_bytes <= ${MANIFEST_QUOTA_ALLOWANCE_BYTES})
         )
     )
     ON CONFLICT(user_id, object_key) DO UPDATE SET
       reserved_size = excluded.reserved_size,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at,
       id = excluded.id,
       put_started_at = excluded.put_started_at,
       put_at = excluded.put_at
     RETURNING object_key, reserved_size, id, expires_at`,
  ).bind(inputs, userId, nowIso, reservationExpiresAt, multipartCutoff, user.plan, quotaFor(user.plan))
    .all<{ object_key: string; reserved_size: number; id: string; expires_at: string }>();
  if (reservations.results.length !== canonical.length) {
    await requireUnfinalizedKeys(env, userId, keysJson);
    const conflict = await env.DB.prepare(
      `SELECT 1 AS conflict FROM json_each(?1) AS item
       WHERE EXISTS (
         SELECT 1 FROM upload_reservations
         WHERE user_id = ?2 AND object_key = json_extract(item.value, '$.objectKey')
           AND ((expires_at > ?3 AND reserved_size <> json_extract(item.value, '$.size'))
                OR (expires_at <= ?3 AND (put_started_at IS NOT NULL OR put_at IS NOT NULL)))
       ) OR EXISTS (
         SELECT 1 FROM multipart_uploads
         WHERE user_id = ?2 AND object_key = json_extract(item.value, '$.objectKey')
           AND status = 'pending'
       ) LIMIT 1`,
    ).bind(inputs, userId, nowIso).first<{ conflict: number }>();
    if (conflict) throw new StorageError(409, 'invalid_request', 'object has a conflicting upload reservation');
    const latestUser = await getStorageUser(env, userId);
    requireStorageAccount(latestUser);
    if (!isSubscriptionUsable(latestUser.subscription_status)) {
      throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
    }
    throw new StorageError(413, 'quota_exceeded', 'storage quota exceeded');
  }

  const byKey = new Map(reservations.results.map((row) => [row.object_key, row]));
  const signingKey = await storageSigningKey(env.JWT_SECRET, OBJECT_PUT_DOMAIN, ['sign']);
  const urls = await Promise.all(request.objects.map(async ({ objectKey }) => {
    const reservation = byKey.get(objectKey)!;
    const claims = {
      userId, objectKey, reservationId: reservation.id, size: reservation.reserved_size,
      expiresAt: Date.parse(reservation.expires_at),
    };
    const url = await signObjectUrl(req.url, signingKey, claims);
    return { objectKey, url, expiresAt: reservation.expires_at };
  }));
  return Response.json({ urls });
}

async function handleDownloadUrls(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  requireStorageAccount(await getStorageUser(env, userId));
  const value = await readJson(req);
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const objectKeys = requireObjectKeys(value.objectKeys, 'object keys');
  const manifestState = await env.DB.prepare(
    `SELECT COALESCE(manifest.version, 0) AS version, manifest.object_key, users.manifest_deletion_epoch
     FROM users LEFT JOIN manifest_state AS manifest ON manifest.user_id = users.id WHERE users.id = ?`,
  ).bind(userId).first<Pick<ManifestStateRow, 'version' | 'object_key'> & { manifest_deletion_epoch: number }>();
  if (!manifestState) throw new StorageError(404, 'not_found', 'account not found');
  const expiration = Date.now() + URL_TTL_SECONDS * 1000;
  const expiresAt = new Date(expiration).toISOString();
  let signUrl: (objectKey: string) => Promise<string>;
  if (env.DOWNLOAD_MODE === 'worker') {
    const signingKey = await storageSigningKey(env.JWT_SECRET, OBJECT_GET_DOMAIN, ['sign']);
    signUrl = (objectKey) => signObjectUrl(req.url, signingKey, { userId, objectKey, expiresAt: expiration });
  } else {
    const client = awsClient(env);
    signUrl = (objectKey) => presign(client, env, userId, objectKey);
  }
  const resolved = await Promise.all(objectKeys.map(async (objectKey) => {
    let actualKey = objectKey;
    if (objectKey === MANIFEST_OBJECT_KEY) {
      const manifestKey = manifestState.object_key;
      if (!manifestKey || !OBJECT_KEY_PATTERN.test(manifestKey)) return null;
      actualKey = manifestKey;
      const object = await env.BUCKET.head(`u/${userId}/${actualKey}`);
      if (!object) return null;
    }
    return { objectKey, url: await signUrl(actualKey), expiresAt };
  }));
  return Response.json({
    urls: resolved.filter((item): item is NonNullable<typeof item> => item !== null),
    manifestVersion: manifestState.version,
    manifestDeletionEpoch: manifestState.manifest_deletion_epoch,
    serverTime: new Date().toISOString(),
  } satisfies DownloadUrlsResponse);
}

interface CommitRequest {
  uploaded: string[];
  deleted: string[];
  deleteBaseVersion?: number;
  manifest?: { stagingKey: string; baseVersion: number; deletionEpoch?: number };
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseCommitRequest(value: unknown): CommitRequest {
  if (!isRecord(value)) throw new StorageError(400, 'invalid_request', 'invalid request');
  const uploaded = Array.from(new Set(requireObjectKeys(value.uploaded, 'uploaded keys')));
  if (!Array.isArray(value.deleted) || value.deleted.length > MAX_BATCH_SIZE) {
    throw new StorageError(400, 'invalid_request', 'invalid deleted keys');
  }
  const uploadedSet = new Set(uploaded);
  const deleted = [...new Set(value.deleted.flatMap((key: unknown) =>
    typeof key === 'string' && key.startsWith('u/') ? [] : [requireObjectKey(key)],
  ))].filter((key) => !uploadedSet.has(key));
  if (uploaded.some((key) => key === MANIFEST_OBJECT_KEY || MANIFEST_STAGING_KEY_PATTERN.test(key))) {
    throw new StorageError(400, 'invalid_request', 'manifest keys must use the manifest field');
  }
  if (value.deleteBaseVersion !== undefined) {
    if (!isVersion(value.deleteBaseVersion) || uploaded.length || value.manifest !== undefined
      || deleted.some((key) => key === MANIFEST_OBJECT_KEY)) {
      throw new StorageError(400, 'invalid_request', 'invalid conditional delete');
    }
    return { uploaded, deleted, deleteBaseVersion: value.deleteBaseVersion };
  }
  // Older clients can resume after a local lock takeover too. Never let their
  // unguarded recovery remove a version object that was published in the meantime.
  if (deleted.some((key) => VERSION_OBJECT_KEY_PATTERN.test(key))) {
    throw new StorageError(409, 'invalid_request', 'version object deletion requires a manifest version');
  }
  if (value.manifest === undefined) return { uploaded, deleted };
  if (
    !isRecord(value.manifest) ||
    typeof value.manifest.stagingKey !== 'string' ||
    !MANIFEST_STAGING_KEY_PATTERN.test(value.manifest.stagingKey) ||
    !isVersion(value.manifest.baseVersion) ||
    (value.manifest.deletionEpoch !== undefined && !isVersion(value.manifest.deletionEpoch))
  ) {
    throw new StorageError(400, 'invalid_request', 'invalid manifest update');
  }
  return {
    uploaded,
    deleted,
    manifest: { stagingKey: value.manifest.stagingKey, baseVersion: value.manifest.baseVersion,
      deletionEpoch: value.manifest.deletionEpoch },
  };
}

async function getManifestState(env: Env, userId: string): Promise<ManifestStateRow | null> {
  return env.DB.prepare(MANIFEST_STATE_SELECT).bind(userId).first<ManifestStateRow>();
}

const MANIFEST_STATE_SELECT = 'SELECT version, object_key, object_size FROM manifest_state WHERE user_id = ?';
const PLAN_QUOTA_SQL = `CASE plan ${Object.entries(PLAN_QUOTA_BYTES)
  .map(([plan, bytes]) => `WHEN '${plan}' THEN ${bytes}`).join(' ')} ELSE 0 END`;

type ManifestCommit = NonNullable<CommitRequest['manifest']>;
type ManifestResult = NonNullable<CommitResponse['manifest']>;
type ManifestAdoption = Pick<ManifestStateRow, 'version' | 'object_key'>;

const syncCountSql = `COALESCE((SELECT sync_count FROM sync_usage
  WHERE user_id = users.id AND month_key = strftime('%Y-%m', 'now')), 0)`;
const freeSyncLimit = PLAN_MONTHLY_SYNC_LIMIT.free;
const monthlyLimitReachedSql = `plan IS 'free' AND ${syncCountSql} >= ${freeSyncLimit ?? 'NULL'}`;

function manifestReceipt(env: Env, userId: string, manifest: ManifestCommit): D1PreparedStatement {
  return env.DB.prepare(
    'SELECT version, object_key FROM manifest_adoptions WHERE user_id = ? AND version = ? AND object_key = ?',
  ).bind(userId, manifest.baseVersion + 1, manifest.stagingKey);
}

function appliedManifest(
  state: ManifestAdoption | null | undefined,
  manifest: ManifestCommit,
): ManifestResult | undefined {
  if (state?.object_key === manifest.stagingKey && state.version === manifest.baseVersion + 1) {
    return { status: 'applied', version: state.version };
  }
  return undefined;
}

async function processManifestCommit(
  env: Env,
  userId: string,
  manifest: ManifestCommit,
  actualSize: number,
  state: ManifestStateRow | null,
  completedGenerations: string,
): Promise<ManifestResult> {
  const targetVersion = manifest.baseVersion + 1;
  const delta = actualSize - (state?.object_key ? (state.object_size ?? 0) : 0);
  // A future base can become current after the read that supplied the old size.
  const matchesBase = (state?.version ?? 0) === manifest.baseVersion;
  const commitId = crypto.randomUUID();
  const reservationKeys = JSON.stringify([manifest.stagingKey]);

  // The epoch covers data deletions since the publisher took its snapshot.
  // Unfenced writers can only publish before the first data deletion.
  const usageUpdate = env.DB.prepare(
    `UPDATE users
     SET bytes_used = MAX(0, bytes_used + ?), storage_commit_id = ?
     WHERE id = ? AND deletion_started_at IS NULL
       AND subscription_status IN ('active', 'trialing')
       AND ? = 1
       AND (? <= ${MANIFEST_QUOTA_ALLOWANCE_BYTES} OR MAX(0, bytes_used + ?) <= ${PLAN_QUOTA_SQL})
       AND (
         (? = 0 AND NOT EXISTS (
           SELECT 1 FROM manifest_state WHERE user_id = ?
         ))
         OR EXISTS (
           SELECT 1 FROM manifest_state WHERE user_id = ? AND version = ?
         )
       ) AND ${COMPLETED_GENERATIONS_EXIST}
       AND manifest_deletion_epoch = ?
       AND NOT COALESCE((${monthlyLimitReachedSql}), 0)`,
  ).bind(
    delta,
    commitId,
    userId,
    Number(matchesBase),
    actualSize,
    delta,
    manifest.baseVersion,
    userId,
    userId,
    manifest.baseVersion,
    completedGenerations,
    userId,
    manifest.deletionEpoch ?? 0,
  );
  const adopt = env.DB.prepare(
    `INSERT INTO manifest_state (user_id, version, object_key, object_size)
     SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND storage_commit_id = ?)
     ON CONFLICT(user_id) DO UPDATE SET
       version = excluded.version, object_key = excluded.object_key, object_size = excluded.object_size
     RETURNING version, object_key`,
  ).bind(userId, targetVersion, manifest.stagingKey, actualSize, userId, commitId);
  const removeReservation = env.DB.prepare(
    `DELETE FROM upload_reservations WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))
     AND ${COMPLETED_GENERATIONS_EXIST}
     AND NOT EXISTS (
       SELECT 1 FROM users WHERE id = ? AND ${monthlyLimitReachedSql}
       AND COALESCE((SELECT version FROM manifest_state WHERE user_id = users.id), 0) = ?
     )
     RETURNING object_key`,
  ).bind(userId, reservationKeys, completedGenerations, userId, userId, manifest.baseVersion);

  const [, adoption, removed, manifestAfter, userAfter, receipt] = await env.DB.batch([
    usageUpdate,
    adopt,
    removeReservation,
    env.DB.prepare(MANIFEST_STATE_SELECT).bind(userId),
    env.DB.prepare(`SELECT id, plan, subscription_status, bytes_used, deletion_started_at,
      manifest_deletion_epoch, ${syncCountSql} AS sync_count FROM users WHERE id = ?`).bind(userId),
    manifestReceipt(env, userId, manifest),
  ]);
  const adopted = adoption?.results[0] as ManifestAdoption | undefined;
  const applied = appliedManifest(adopted, manifest);
  if (applied) {
    if (state?.object_key) await deleteUnprotectedObjects(env, userId, [state.object_key]);
    return applied;
  }

  const current = manifestAfter?.results[0] as ManifestStateRow | undefined;
  const replay = appliedManifest(receipt?.results[0] as ManifestAdoption | undefined, manifest);
  if (replay) return replay;
  const removedStaging = removed?.results.length === 1;
  if (current?.object_key !== manifest.stagingKey && removedStaging) {
    await deleteUnprotectedObjects(env, userId, [manifest.stagingKey]);
  }
  const version = current?.version ?? 0;
  const currentUser = userAfter?.results[0] as (UserStorageRow & { manifest_deletion_epoch: number; sync_count: number }) | undefined;
  if (currentUser && currentUser.manifest_deletion_epoch !== (manifest.deletionEpoch ?? 0)) {
    throw new StorageError(409, 'invalid_request', 'objects were deleted since publication began');
  }
  if (matchesBase && version === manifest.baseVersion && currentUser?.plan === 'free' && freeSyncLimit !== null
    && currentUser.sync_count >= freeSyncLimit) {
    throw new StorageError(403, 'sync_limit_exceeded', 'monthly sync limit exceeded');
  }
  if (matchesBase && version === manifest.baseVersion && removedStaging
    && currentUser?.deletion_started_at === null && isSubscriptionUsable(currentUser.subscription_status)
    && actualSize > MANIFEST_QUOTA_ALLOWANCE_BYTES
    && Math.max(0, currentUser.bytes_used + delta) > quotaFor(currentUser.plan)) {
    throw new StorageError(413, 'quota_exceeded', 'storage quota exceeded');
  }
  return { status: 'conflict', version };
}

async function handleCommit(req: Request, env: Env): Promise<Response> {
  const { userId } = await requireUser(req, env);
  const user = await getStorageUser(env, userId);
  requireStorageAccount(user);
  const { uploaded, deleted, deleteBaseVersion, manifest } = parseCommitRequest(await readJson(req));

  const nowIso = new Date().toISOString();
  let manifestResult: ManifestResult | undefined;
  let stagedManifest: { size: number; state: ManifestStateRow | null; generation: string } | undefined;
  if (manifest) {
    const [reservation, state, receipt] = await Promise.all([
      env.DB.prepare(
        `SELECT reserved_size, object_key, id, created_at, put_at FROM upload_reservations
         WHERE user_id = ? AND object_key = ?
           AND (put_at IS NOT NULL OR (id IS NULL AND expires_at > ?))`,
      ).bind(userId, manifest.stagingKey, nowIso).first<Omit<UploadReservationRow, 'put_started_at'>>(),
      getManifestState(env, userId),
      manifestReceipt(env, userId, manifest).first<ManifestAdoption>(),
    ]);
    manifestResult = appliedManifest(receipt ?? state, manifest);
    if (!manifestResult) {
      if (state?.object_key === manifest.stagingKey) {
        throw new StorageError(400, 'invalid_request', 'manifest staging key is already active');
      }
      const stagedObject = await env.BUCKET.head(`u/${userId}/${manifest.stagingKey}`);
      if (
        !stagedObject ||
        !Number.isSafeInteger(stagedObject.size) ||
        stagedObject.size < 0 ||
        !reservation ||
        !Number.isSafeInteger(reservation.reserved_size) ||
        reservation.reserved_size < 0 ||
        stagedObject.size > reservation.reserved_size
      ) {
        manifestResult = appliedManifest(await manifestReceipt(env, userId, manifest).first<ManifestAdoption>(), manifest);
        if (!manifestResult) throw new StorageError(400, 'invalid_request', 'manifest staging object is invalid');
      } else {
        if (state?.object_key && !OBJECT_KEY_PATTERN.test(state.object_key)) throw new Error('invalid manifest object key');
        stagedManifest = { size: stagedObject.size, state, generation: JSON.stringify([reservation]) };
      }
    }
  }

  const deletionCandidates = deleted.filter((key) => key !== MANIFEST_OBJECT_KEY && key !== manifest?.stagingKey);
  const stagingCancellationKeys = deleteBaseVersion === undefined ? []
    : deletionCandidates.filter((key) => MANIFEST_STAGING_KEY_PATTERN.test(key));
  const conditionalDataKeys = deleted.filter((key) => !MANIFEST_STAGING_KEY_PATTERN.test(key));
  const protectedKeys = await objectProtectionSets(env, userId, deletionCandidates, nowIso, false);
  // A manifest staging key can only be released through the fenced conditional
  // delete, which verifies the reservation's generation and that it was never
  // adopted. Before any manifest has ever been published for this account there
  // is nothing else (no active manifest key) protecting such a key from an
  // unguarded, unfenced delete, so that specific case is also rejected here -
  // this is exactly the interrupted-first-backup scenario the fenced path
  // exists for. Once an account has an established manifest, an unfenced
  // delete that merely mentions an untracked staging-shaped key is a harmless
  // no-op (nothing to protect or release), same as before this feature existed.
  if (deleteBaseVersion === undefined && protectedKeys.manifestKey === null
    && deletionCandidates.some((key) => MANIFEST_STAGING_KEY_PATTERN.test(key))) {
    throw new StorageError(409, 'invalid_request', 'version object deletion requires a manifest version');
  }
  const deletable = deletionCandidates.filter((key) =>
    !protectedKeys.reserved.has(key) && !protectedKeys.multipart.has(key) && protectedKeys.manifestKey !== key,
  );

  const uploadedJson = JSON.stringify(uploaded);
  const [singleReservations, priorObjects, stagingReservations] = await Promise.all([
    env.DB.prepare(
      `SELECT object_key, reserved_size, id, created_at, put_at, put_started_at FROM upload_reservations
       WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?)) AND (id IS NOT NULL OR expires_at > ? OR put_at IS NOT NULL)`,
    ).bind(userId, uploadedJson, nowIso).all<UploadReservationRow>(),
    env.DB.prepare(
      `SELECT object_key, size, updated_at FROM object_usage
       WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))`,
    ).bind(userId, JSON.stringify([...new Set([...uploaded, ...deleted])])).all<ObjectSizeRow>(),
    env.DB.prepare(
      `SELECT object_key, reserved_size, id, created_at, put_started_at, put_at, expires_at FROM upload_reservations
       WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?)) AND put_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM manifest_state AS active
           WHERE active.user_id = upload_reservations.user_id AND active.object_key = upload_reservations.object_key
         ) AND NOT EXISTS (
           SELECT 1 FROM manifest_adoptions AS adoption
           WHERE adoption.user_id = upload_reservations.user_id AND adoption.object_key = upload_reservations.object_key
         )`,
    ).bind(userId, JSON.stringify(stagingCancellationKeys)).all<ObjectPutReservationRow>(),
  ]);

  const reservations = new Map(singleReservations.results.map((row) => [row.object_key, row]));
  const priorSizes = new Map(priorObjects.results.map((row) => [row.object_key, row.size]));
  const actualSizes: Array<{ objectKey: string; size: number }> = [];
  const missingObjectKeys: string[] = [];
  for (let offset = 0; offset < uploaded.length; offset += 20) {
    const chunk = uploaded.slice(offset, offset + 20);
    const heads = await Promise.all(chunk.map((objectKey) => env.BUCKET.head(`u/${userId}/${objectKey}`)));
    heads.forEach((object, index) => {
      const objectKey = chunk[index];
      const finalizedSize = priorSizes.get(objectKey);
      if (finalizedSize !== undefined) {
        if (!object) missingObjectKeys.push(objectKey);
        else if (object.size !== finalizedSize) console.warn('finalized_object_size_mismatch');
        return;
      }
      if (!object) {
        missingObjectKeys.push(objectKey);
        return;
      }
      if (!Number.isSafeInteger(object.size) || object.size < 0) throw new Error('invalid R2 object size');
      const reservation = reservations.get(objectKey);
      if (reservation?.id && !reservation.put_at) {
        throw new StorageError(409, 'invalid_request', 'object upload has not completed');
      }
      actualSizes.push({ objectKey, size: object.size });
    });
  }

  const allowInactiveRecommits = (!manifest || manifestResult?.status === 'applied') && actualSizes.length === 0;
  if (!isSubscriptionUsable(user.subscription_status) && !allowInactiveRecommits) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }
  const rejected = new Set<string>();
  for (const object of actualSizes) {
    const reservedSize = reservations.get(object.objectKey)?.reserved_size;
    if (reservedSize === undefined || object.size > reservedSize) {
      rejected.add(object.objectKey);
    }
  }

  const deletableKeys = new Set(deletable);
  const deletions = priorObjects.results.filter(({ object_key }) => deletableKeys.has(object_key));
  const deletionGenerations = JSON.stringify(deletions);
  const stagingCancellationGenerations = JSON.stringify(stagingReservations.results
    .map(({ object_key, reserved_size, id, created_at, put_started_at, put_at, expires_at }) => ({
      object_key, reserved_size, id, created_at, put_started_at, put_at, expires_at,
    })));
  const quotaBytes = quotaFor(user.plan);
  const candidates = actualSizes.filter(({ objectKey }) => !rejected.has(objectKey));
  let projectedUsage = user.bytes_used
    + candidates.reduce((sum, { size }) => sum + size, 0)
    - deletions.reduce((sum, { size }) => sum + size, 0);
  const overflowCandidates = candidates.filter(({ size }) => size > 0).sort((a, b) => b.size - a.size);
  for (const overflow of overflowCandidates) {
    if (projectedUsage <= quotaBytes) break;
    rejected.add(overflow.objectKey);
    projectedUsage -= overflow.size;
  }
  const accepted = candidates.filter(({ objectKey }) => !rejected.has(objectKey));

  const completedGenerations = JSON.stringify(singleReservations.results
    .filter((row) => (row.id === null || row.put_at !== null)
      && !priorSizes.has(row.object_key) && !missingObjectKeys.includes(row.object_key))
    .map(({ object_key, id, created_at, put_at }) => ({ object_key, id, created_at, put_at })));
  // A completed reservation can be swept between HEAD and this batch.
  const now = new Date().toISOString();
  const commitId = crypto.randomUUID();
  const acceptedBytes = accepted.reduce((sum, { size }) => sum + size, 0);
  const dependsOnDeletions = acceptedBytes > 0 && user.bytes_used + acceptedBytes > quotaBytes;
  const hasNewObjects = actualSizes.some(({ size }) => size > 0);
  // Repeat the protection predicate inside the transaction.
  const canDelete = (user: string, key: string) => `NOT EXISTS (
    SELECT 1 FROM upload_reservations AS reservation
    WHERE reservation.user_id = ${user} AND reservation.object_key = ${key}
      AND (reservation.expires_at > ? OR (reservation.put_started_at IS NOT NULL AND reservation.put_at IS NULL))
  ) AND NOT EXISTS (
    SELECT 1 FROM multipart_uploads AS upload
    WHERE upload.user_id = ${user} AND upload.object_key = ${key} AND upload.status = 'pending'
  ) AND NOT EXISTS (
    SELECT 1 FROM manifest_state AS manifest
    WHERE manifest.user_id = ${user} AND manifest.object_key = ${key}
  )`;
  const matchesDeletion = (object: string) => `${object}.object_key = json_extract(deleted.value, '$.object_key')
    AND ${object}.size = json_extract(deleted.value, '$.size')
    AND ${object}.updated_at = json_extract(deleted.value, '$.updated_at')`;
  // The client found these keys unreferenced at this version. If the manifest
  // advanced, or a candidate changed or is still being uploaded, defer deletion.
  const conditionalDelete = deleteBaseVersion === undefined ? '' : `
       AND COALESCE((SELECT version FROM manifest_state WHERE user_id = users.id), 0) = ?
       AND NOT EXISTS (
         SELECT 1 FROM json_each(?) AS candidate
         LEFT JOIN object_usage AS prior ON prior.user_id = users.id AND prior.object_key = candidate.value
         WHERE NOT (${canDelete('users.id', 'candidate.value')})
           OR (prior.object_key IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM json_each(?) AS deleted WHERE ${matchesDeletion('prior')}
           ))
       )`;
  const usageUpdate = env.DB.prepare(
    `UPDATE users
     SET bytes_used = MAX(0, bytes_used
       + COALESCE((
         SELECT SUM(CAST(json_extract(upload.value, '$.size') AS INTEGER))
         FROM json_each(?) AS upload WHERE NOT EXISTS (
           SELECT 1 FROM object_usage AS prior WHERE prior.user_id = users.id
             AND prior.object_key = json_extract(upload.value, '$.objectKey')
         )
       ), 0)
       - COALESCE((
         SELECT SUM(prior.size) FROM json_each(?) AS deleted
         JOIN object_usage AS prior ON prior.user_id = users.id AND ${matchesDeletion('prior')}
         WHERE ${canDelete('users.id', 'prior.object_key')}
       ), 0)), storage_commit_id = ?
       ${deleteBaseVersion === undefined ? '' : ', manifest_deletion_epoch = manifest_deletion_epoch + ?'}
     WHERE id = ? AND deletion_started_at IS NULL
       AND (subscription_status IN ('active', 'trialing') OR ? = 1)
       AND (? = 0 OR (plan IS ? AND bytes_used = ?))
       AND (? = 0 OR NOT EXISTS (
         SELECT 1 FROM json_each(?) AS deleted WHERE NOT EXISTS (
           SELECT 1 FROM object_usage AS prior WHERE prior.user_id = users.id
             AND ${matchesDeletion('prior')} AND ${canDelete('users.id', 'prior.object_key')}
         )
       ))
       AND ${COMPLETED_GENERATIONS_EXIST}${conditionalDelete}
     RETURNING bytes_used, plan`,
  ).bind(JSON.stringify(accepted), deletionGenerations, now, commitId,
    ...(deleteBaseVersion === undefined ? [] : [Number(deletions.length > 0 || stagingReservations.results.length > 0)]), userId, Number(allowInactiveRecommits),
    Number(hasNewObjects), user.plan, user.bytes_used, Number(dependsOnDeletions), deletionGenerations, now,
    completedGenerations, userId,
    ...(deleteBaseVersion === undefined ? [] : [deleteBaseVersion, JSON.stringify(conditionalDataKeys), now, deletionGenerations]));
  // Every mutation shares the first statement's guard within this D1 batch.
  // A concurrent plan/usage change must not turn a stale quota check into a write.
  const commitApplied = 'EXISTS (SELECT 1 FROM users WHERE id = ? AND storage_commit_id = ?)';
  // A delete and recreate can happen in the same millisecond. Store a unique
  // generation in updated_at so equal-sized replacements remain distinguishable.
  const upsertObjects = env.DB.prepare(
    `INSERT INTO object_usage (user_id, object_key, size, updated_at)
     SELECT ?, json_extract(items.value, '$.objectKey'), CAST(json_extract(items.value, '$.size') AS INTEGER), ?
     FROM json_each(?) AS items
     WHERE ${commitApplied}
     ON CONFLICT(user_id, object_key) DO NOTHING`,
  ).bind(userId, `${now}/${commitId}`, JSON.stringify(accepted), userId, commitId);
  const removeObjects = env.DB.prepare(
    `DELETE FROM object_usage
     WHERE user_id = ? AND EXISTS (SELECT 1 FROM json_each(?) AS deleted WHERE ${matchesDeletion('object_usage')})
       AND ${commitApplied} AND ${canDelete('object_usage.user_id', 'object_usage.object_key')}
     RETURNING object_key`,
  ).bind(userId, deletionGenerations, userId, commitId, now);
  // Only consume the reservation generation observed before HEAD. A missing
  // object can still be uploaded under an outstanding URL, so keep its unspent reservation.
  const consumedReservations = singleReservations.results
    .filter((row) => !priorSizes.has(row.object_key) && (row.id === null || row.put_at !== null)
      && !missingObjectKeys.includes(row.object_key))
    .map(({ object_key, id, created_at }) => ({ object_key, id, created_at }));
  const removeReservations = env.DB.prepare(
    `DELETE FROM upload_reservations
     WHERE user_id = ? AND EXISTS (
       SELECT 1 FROM json_each(?) AS item
       WHERE upload_reservations.object_key = json_extract(item.value, '$.object_key')
         AND upload_reservations.id IS json_extract(item.value, '$.id')
         AND upload_reservations.created_at = json_extract(item.value, '$.created_at')
     ) AND ${commitApplied}`,
  ).bind(userId, JSON.stringify(consumedReservations), userId, commitId);
  const removeStagingReservations = env.DB.prepare(
    `DELETE FROM upload_reservations
     WHERE user_id = ? AND EXISTS (
       SELECT 1 FROM json_each(?) AS item
       WHERE upload_reservations.object_key = json_extract(item.value, '$.object_key')
         AND upload_reservations.reserved_size = json_extract(item.value, '$.reserved_size')
         AND upload_reservations.id IS json_extract(item.value, '$.id')
         AND upload_reservations.created_at = json_extract(item.value, '$.created_at')
         AND upload_reservations.put_started_at IS json_extract(item.value, '$.put_started_at')
         AND upload_reservations.put_at IS json_extract(item.value, '$.put_at')
         AND upload_reservations.expires_at = json_extract(item.value, '$.expires_at')
     ) AND upload_reservations.put_at IS NOT NULL AND ${commitApplied}
       AND NOT EXISTS (
         SELECT 1 FROM manifest_state AS active
         WHERE active.user_id = upload_reservations.user_id AND active.object_key = upload_reservations.object_key
       )
       AND NOT EXISTS (
         SELECT 1 FROM manifest_adoptions AS adoption
         WHERE adoption.user_id = upload_reservations.user_id AND adoption.object_key = upload_reservations.object_key
       )
     RETURNING object_key`,
  ).bind(userId, stagingCancellationGenerations, userId, commitId);

  const results = await env.DB.batch([usageUpdate, upsertObjects, removeObjects, removeReservations, removeStagingReservations]);
  const postCommit = results[0]?.results?.[0] as { bytes_used: number; plan: PlanId | null } | undefined;
  if (!postCommit) {
    const currentUser = await getStorageUser(env, userId);
    requireStorageAccount(currentUser);
    if (!isSubscriptionUsable(currentUser.subscription_status) && !allowInactiveRecommits) {
      throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
    }
    throw new StorageError(409, 'invalid_request', 'storage state changed during commit');
  }

  // D1 is the source of finalized state. A failed R2 delete is safe because the
  // orphan sweep removes objects after the D1 record is gone.
  const removed = (results[2]?.results ?? []) as Array<{ object_key: string }>;
  const cancelledStaging = (results[4]?.results ?? []) as Array<{ object_key: string }>;
  const cleanupKeys = [...removed.map(({ object_key }) => object_key), ...cancelledStaging.map(({ object_key }) => object_key), ...rejected];
  if (cleanupKeys.length) await deleteUnprotectedObjects(env, userId, cleanupKeys);

  if (manifest && stagedManifest) {
    manifestResult = await processManifestCommit(
      env,
      userId,
      manifest,
      stagedManifest.size,
      stagedManifest.state,
      stagedManifest.generation,
    );
  }

  const finalUser = manifestResult?.status === 'applied' ? await getStorageUser(env, userId) : postCommit;
  if (!finalUser) throw new StorageError(404, 'not_found', 'account not found');
  const manifestResponse = manifestResult ? { manifest: manifestResult } : {};
  const missingResponse = missingObjectKeys.length ? { missingObjectKeys } : {};
  const rejectedObjectKeys = uploaded.filter((objectKey) => rejected.has(objectKey));
  if (rejectedObjectKeys.length > 0) {
    return Response.json({
      error: { code: 'quota_exceeded', message: 'storage quota exceeded' },
      rejectedObjectKeys,
      usage: { bytesUsed: finalUser.bytes_used, quotaBytes: quotaFor(finalUser.plan) },
      ...missingResponse,
      ...manifestResponse,
    } satisfies CommitResponse & ApiError, { status: 413 });
  }
  return Response.json({
    usage: { bytesUsed: finalUser.bytes_used, quotaBytes: quotaFor(finalUser.plan) },
    missingObjectKeys,
    ...manifestResponse,
  } satisfies CommitResponse);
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

async function getMultipartReservation(
  env: Env, userId: string, objectKey: string, cutoff: string, now: string,
): Promise<MultipartReservationRow> {
  const row = await env.DB.prepare(
    `WITH outstanding AS (
       ${outstandingUploads('?1', '?4', '?3', 'reservation.object_key <> ?2')}
     )
     SELECT
       (SELECT COUNT(*) FROM multipart_uploads WHERE user_id = ?1 AND status = 'pending' AND created_at >= ?3) AS pending_count,
       (SELECT ${dataBytes} FROM outstanding) AS data_bytes,
       (SELECT ${stagingBytes} FROM outstanding) AS staging_bytes,
       EXISTS (SELECT 1 FROM object_usage WHERE user_id = ?1 AND object_key = ?2) AS finalized,
       (EXISTS (SELECT 1 FROM multipart_uploads
         WHERE user_id = ?1 AND object_key = ?2 AND status = 'pending')
        OR EXISTS (SELECT 1 FROM upload_reservations
         WHERE user_id = ?1 AND object_key = ?2 AND
           (expires_at > ?4 OR put_started_at IS NOT NULL OR put_at IS NOT NULL))) AS key_busy`,
  ).bind(userId, objectKey, cutoff, now).first<MultipartReservationRow>();
  if (!row) throw new Error('multipart reservation query returned no result');
  return row;
}

function checkMultipartCapacity(user: UserStorageRow, reservation: MultipartReservationRow, objectKey: string, size: number): void {
  if (reservation.finalized) throw new StorageError(400, 'invalid_request', 'finalized object key cannot be reused');
  if (reservation.key_busy) throw new StorageError(409, 'invalid_request', 'object has a conflicting upload reservation');
  if (reservation.pending_count >= MAX_PENDING_MULTIPARTS) {
    throw new StorageError(429, 'rate_limited', 'too many pending multipart uploads');
  }
  const withinCapacity = size <= MANIFEST_QUOTA_ALLOWANCE_BYTES && MANIFEST_STAGING_KEY_PATTERN.test(objectKey)
    ? reservation.staging_bytes + size <= MANIFEST_QUOTA_ALLOWANCE_BYTES
    : user.bytes_used + reservation.data_bytes + size <= quotaFor(user.plan);
  if (!withinCapacity) {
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
  await requireUnfinalizedKeys(env, userId, JSON.stringify([objectKey]));
  const partSize = multipartPartSize(size);
  const partCount = multipartPartCount(size);
  if (!isSubscriptionUsable(user.subscription_status)) {
    throw new StorageError(402, 'subscription_inactive', 'subscription is inactive');
  }
  if (!hasValidPlan(user.plan)) throw new StorageError(402, 'subscription_inactive', 'storage plan is unavailable');
  await assertSyncLimitAvailable(env, userId, user.plan);

  const cutoff = pendingCutoff();
  const reservationNow = new Date().toISOString();
  const reservation = await getMultipartReservation(env, userId, objectKey, cutoff, reservationNow);
  checkMultipartCapacity(user, reservation, objectKey, size);

  const r2Key = `u/${userId}/${objectKey}`;
  const created = new Date();
  const createdAt = created.toISOString();
  await reserveUploadOps(env, userId, user.plan, uploadOpsKind(objectKey), partCount + 2, {
    createdAt: created, pendingWindowMs: MULTIPART_PENDING_WINDOW_MS,
  });
  const multipart = await env.BUCKET.createMultipartUpload(r2Key);
  try {
    const inserted = await env.DB.prepare(
      `WITH outstanding AS (
         ${outstandingUploads('?2', '?7', '?8', 'reservation.object_key <> ?3')}
       )
       INSERT INTO multipart_uploads
         (upload_id, user_id, object_key, size, part_size, part_count, status, created_at, upload_ops_reserved)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, 1
       WHERE EXISTS (
         SELECT 1 FROM users
         WHERE id = ?2 AND deletion_started_at IS NULL AND plan = ?11
           AND subscription_status IN ('active', 'trialing')
           AND NOT EXISTS (SELECT 1 FROM manifest_state WHERE user_id = ?2 AND object_key = ?3)
           AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = ?2 AND object_key = ?3)
           AND CASE WHEN ${usesManifestAllowanceSql('?3', '?4')}
             THEN ?4 + (SELECT ${stagingBytes} FROM outstanding) <= ${MANIFEST_QUOTA_ALLOWANCE_BYTES}
             ELSE bytes_used + ?4 + (SELECT ${dataBytes} FROM outstanding) <= ?9
           END
       )
       AND (SELECT COUNT(*) FROM multipart_uploads
            WHERE user_id = ?2 AND status = 'pending' AND created_at >= ?8) < ?10
       AND NOT EXISTS (SELECT 1 FROM multipart_uploads
            WHERE user_id = ?2 AND object_key = ?3 AND status = 'pending')
       AND NOT EXISTS (SELECT 1 FROM upload_reservations
            WHERE user_id = ?2 AND object_key = ?3 AND
              (expires_at > ?7 OR put_started_at IS NOT NULL OR put_at IS NOT NULL))`,
    ).bind(
      multipart.uploadId, userId, objectKey, size, partSize, partCount, createdAt, cutoff,
      quotaFor(user.plan), MAX_PENDING_MULTIPARTS, user.plan,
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
      const latest = await getMultipartReservation(env, userId, objectKey, cutoff, new Date().toISOString());
      checkMultipartCapacity(latestUser, latest, objectKey, size);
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

async function storageSigningKey(secret: string, domain: string, usages: KeyUsage[]): Promise<CryptoKey> {
  if (!secret) throw new Error('JWT secret is not configured');
  const rootKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const derived = await crypto.subtle.sign('HMAC', rootKey, encoder.encode(domain));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

async function signObjectUrl(requestUrl: string, signingKey: CryptoKey, claims: object): Promise<string> {
  const payload = base64UrlEncode(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign('HMAC', signingKey, encoder.encode(payload));
  const url = new URL(OBJECT_PATH, requestUrl);
  url.searchParams.set('token', `${payload}.${base64UrlEncode(new Uint8Array(signature))}`);
  return url.toString();
}

async function verifyObjectToken(req: Request, env: Env, domain: string, invalid: StorageError) {
  const token = singleQueryParam(new URL(req.url), 'token');
  if (!token || token.length > 1024) throw invalid;
  const [payload, encodedSignature, extra] = token.split('.');
  if (!payload || !encodedSignature || extra !== undefined) throw invalid;
  const bytes = base64UrlDecode(payload);
  const signature = base64UrlDecode(encodedSignature);
  if (!bytes || !signature || signature.byteLength !== 32) throw invalid;
  const key = await storageSigningKey(env.JWT_SECRET, domain, ['verify']);
  if (!await crypto.subtle.verify('HMAC', key, new Uint8Array(signature), encoder.encode(payload))) throw invalid;

  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalid;
  }
  if (
    !isRecord(claims) || typeof claims.userId !== 'string' || !UUID_PATTERN.test(claims.userId) ||
    typeof claims.objectKey !== 'string' || !OBJECT_KEY_PATTERN.test(claims.objectKey) ||
    typeof claims.expiresAt !== 'number' || !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= Date.now()
  ) throw invalid;
  if (req.headers.has('Authorization') && (await authenticate(req, env))?.userId !== claims.userId) throw invalid;
  return { claims, userId: claims.userId, objectKey: claims.objectKey, expiresAt: claims.expiresAt };
}

async function verifyObjectPutToken(req: Request, env: Env) {
  const invalid = new StorageError(403, 'unauthorized', 'invalid upload token');
  const { claims, userId, objectKey, expiresAt } = await verifyObjectToken(req, env, OBJECT_PUT_DOMAIN, invalid);
  if (
    typeof claims.reservationId !== 'string' || !UUID_PATTERN.test(claims.reservationId) ||
    typeof claims.size !== 'number' || !Number.isSafeInteger(claims.size) ||
    claims.size < 1 || claims.size > MULTIPART_THRESHOLD_BYTES
  ) throw invalid;
  return { userId, objectKey, reservationId: claims.reservationId, size: claims.size, expiresAt };
}

async function handleObjectGet(req: Request, env: Env): Promise<Response> {
  const invalid = new StorageError(403, 'unauthorized', 'invalid download token');
  const { userId, objectKey } = await verifyObjectToken(req, env, OBJECT_GET_DOMAIN, invalid);
  const object = await env.BUCKET.get(`u/${userId}/${objectKey}`);
  if (!object) throw new StorageError(404, 'not_found', 'object not found');
  return new Response(object.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(object.size),
      'Cache-Control': 'no-store',
    },
  });
}

function exactLengthBody(body: ReadableStream<Uint8Array>, size: number): ReadableStream<Uint8Array> {
  if (typeof FixedLengthStream !== 'undefined') return body.pipeThrough(new FixedLengthStream(size));

  // Tests and other runtimes without Workers streams still enforce the byte count.
  let remaining = size;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      remaining -= chunk.byteLength;
      if (remaining < 0) throw new StorageError(413, 'invalid_request', 'body exceeds reservation');
      controller.enqueue(chunk);
    },
    flush() {
      if (remaining !== 0) throw new StorageError(400, 'invalid_request', 'body length does not match reservation');
    },
  }));
}

async function handleObjectPut(req: Request, env: Env): Promise<Response> {
  const { userId, objectKey, reservationId, size, expiresAt } = await verifyObjectPutToken(req, env);
  const reservation = await env.DB.prepare(
    `SELECT object_key, reserved_size, id, created_at, expires_at, put_started_at, put_at
     FROM upload_reservations WHERE user_id = ? AND object_key = ? AND id = ? AND reserved_size = ?`,
  ).bind(userId, objectKey, reservationId, size).first<ObjectPutReservationRow>();
  if (!reservation) throw new StorageError(403, 'unauthorized', 'invalid upload token');
  requireStorageAccount(await getStorageUser(env, userId));
  await requireUnfinalizedKeys(env, userId, JSON.stringify([objectKey]));
  const conflict = new StorageError(409, 'invalid_request', 'object upload already started or completed');
  if (reservation.put_at !== null) throw conflict;
  const r2Key = `u/${userId}/${objectKey}`;
  if (reservation.put_started_at !== null) {
    const object = await env.BUCKET.head(r2Key);
    if (!object || object.size !== size || !(object.uploaded.getTime() >= Date.parse(reservation.put_started_at))) {
      throw conflict;
    }
    if (!await completeObjectPut(env, reservationId, reservation.put_started_at)) throw conflict;
    return new Response(null, { status: 200, headers: { ETag: object.httpEtag } });
  }

  const contentLength = req.headers.get('Content-Length');
  if (req.headers.has('Transfer-Encoding') || (contentLength !== null && !/^\d+$/.test(contentLength))) {
    throw new StorageError(400, 'invalid_request', 'invalid content length');
  }
  if (contentLength === null) throw new StorageError(411, 'invalid_request', 'content length is required');
  if (Number(contentLength) > size) throw new StorageError(413, 'invalid_request', 'content length exceeds reservation');
  if (Number(contentLength) !== size || !req.body) {
    throw new StorageError(400, 'invalid_request', 'content length does not match reservation');
  }

  const [user, manifest] = await Promise.all([getStorageUser(env, userId), getManifestState(env, userId)]);
  requireStorageAccount(user);
  if (!isSubscriptionUsable(user.subscription_status) || !hasValidPlan(user.plan)) {
    throw new StorageError(402, 'subscription_inactive', 'storage subscription is unavailable');
  }
  if (objectKey === MANIFEST_OBJECT_KEY || manifest?.object_key === objectKey) {
    throw new StorageError(400, 'invalid_request', 'active manifest cannot be uploaded');
  }

  const startedAt = new Date().toISOString();
  if (expiresAt <= Date.parse(startedAt) || reservation.expires_at <= startedAt) {
    throw new StorageError(403, 'unauthorized', 'invalid upload token');
  }
  const claimed = await env.DB.prepare(
    `UPDATE upload_reservations SET put_started_at = ?1
     WHERE user_id = ?2 AND object_key = ?3 AND id = ?4 AND reserved_size = ?5
       AND expires_at > ?1 AND put_started_at IS NULL AND put_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = ?2 AND object_key = ?3)
       AND NOT EXISTS (SELECT 1 FROM manifest_state WHERE user_id = ?2 AND object_key = ?3)
       AND NOT EXISTS (SELECT 1 FROM multipart_uploads WHERE user_id = ?2 AND object_key = ?3 AND status = 'pending')
       AND EXISTS (
         SELECT 1 FROM users WHERE id = ?2 AND deletion_started_at IS NULL
           AND subscription_status IN ('active', 'trialing') AND plan IN ('free', 'plus', 'pro', 'ultra')
       )`,
  ).bind(startedAt, userId, objectKey, reservationId, size).run();
  if (claimed.meta.changes !== 1) throw conflict;

  let stored: R2Object | null;
  try {
    await reserveUploadOps(env, userId, user.plan, uploadOpsKind(objectKey), 1);
    stored = await env.BUCKET.put(r2Key, exactLengthBody(req.body, size));
    if (!stored) throw new Error('object write failed');
  } catch (error) {
    await env.DB.prepare(
      `UPDATE upload_reservations SET put_started_at = NULL
       WHERE id = ? AND put_started_at = ? AND put_at IS NULL
       AND EXISTS (SELECT 1 FROM users WHERE id = upload_reservations.user_id AND deletion_started_at IS NULL)`,
    ).bind(reservationId, startedAt).run();
    throw error;
  }

  if (!await completeObjectPut(env, reservationId, startedAt)) {
    try {
      // A retry may have recorded completion while the original PUT was returning.
      const completed = await env.DB.prepare(
        `SELECT 1 AS protected FROM upload_reservations WHERE id = ? AND put_at IS NOT NULL
         UNION ALL SELECT 1 FROM object_usage WHERE user_id = ? AND object_key = ?
         UNION ALL SELECT 1 FROM manifest_state WHERE user_id = ? AND object_key = ? LIMIT 1`,
      ).bind(reservationId, userId, objectKey, userId, objectKey).first<{ protected: number }>();
      if (!completed) await env.BUCKET.delete(r2Key);
    } catch {
      // The orphan sweep can retry cleanup of unreferenced objects.
    }
    throw conflict;
  }
  return new Response(null, { status: 200, headers: { ETag: stored.httpEtag } });
}

async function completeObjectPut(env: Env, reservationId: string, startedAt: string): Promise<boolean> {
  const completedAt = new Date();
  const completed = await env.DB.prepare(
    `UPDATE upload_reservations SET put_at = ?, expires_at = ?
     WHERE id = ? AND put_started_at = ? AND put_at IS NULL
       AND EXISTS (SELECT 1 FROM users WHERE id = upload_reservations.user_id AND deletion_started_at IS NULL)`,
  ).bind(
    completedAt.toISOString(), new Date(completedAt.getTime() + COMMIT_GRACE_MS).toISOString(),
    reservationId, startedAt,
  ).run();
  return completed.meta.changes === 1;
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
  const signature = await crypto.subtle.sign('HMAC', await storageSigningKey(env.JWT_SECRET, MULTIPART_PART_DOMAIN, ['sign']), encoder.encode(message));
  return base64UrlEncode(new Uint8Array(signature));
}

async function verifyMultipartPart(env: Env, message: string, signature: string): Promise<boolean> {
  const signatureBytes = base64UrlDecode(signature);
  if (!signatureBytes || signatureBytes.length !== 32) return false;
  try {
    return await crypto.subtle.verify(
      'HMAC',
      await storageSigningKey(env.JWT_SECRET, MULTIPART_PART_DOMAIN, ['verify']),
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

async function requireMultipartAccess(env: Env, userId: string, upload: MultipartUploadRow): Promise<PlanId> {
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
  return user.plan;
}

async function claimReservedMultipartOp(env: Env, upload: MultipartUploadRow, operation: number): Promise<boolean> {
  // A unique slot pays for the first attempt at each part and for completion (slot 0).
  // Replays and uploads created before the migration need their own reservation.
  const result = await env.DB.prepare(
    `INSERT INTO multipart_upload_ops (upload_id, operation, attempted_at)
     SELECT upload_id, ?, ? FROM multipart_uploads
     WHERE upload_id = ? AND status = 'pending' AND upload_ops_reserved = 1
     ON CONFLICT(upload_id, operation) DO NOTHING`,
  ).bind(operation, new Date().toISOString(), upload.upload_id).run();
  return result.meta.changes === 1;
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
  // http はローカル実験（DOWNLOAD_MODE=worker）かつループバック宛てのときだけ許す。
  // 本番（presigned）では Host ヘッダーに関係なく常に https。
  const loopback = env.DOWNLOAD_MODE === 'worker' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(requestUrl.hostname);
  const protocol = loopback ? requestUrl.protocol : 'https:';
  const urls = await Promise.all(partNumbers.map(async (partNumber) => {
    const length = expectedPartLength(upload, partNumber);
    const sig = await signMultipartPart(env, multipartMessage(userId, objectKey, uploadId, partNumber, exp, length));
    const url = new URL('/v1/storage/multipart/part', `${protocol}//${requestUrl.host}`);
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

  const plan = await requireMultipartAccess(env, userId, upload);

  const contentLength = req.headers.get('Content-Length');
  if (
    !contentLength || !/^\d+$/.test(contentLength) ||
    Number(contentLength) !== length || req.headers.has('Transfer-Encoding') || !req.body
  ) {
    throw new StorageError(400, 'invalid_request', 'invalid content length');
  }
  if (!await claimReservedMultipartOp(env, upload, partNumber)) {
    await reserveUploadOps(env, userId, plan, uploadOpsKind(objectKey), 1);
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
  await requireUnfinalizedKeys(env, userId, JSON.stringify([objectKey]));
  if (upload.status === 'completed') {
    const completedObject = await env.BUCKET.head(r2Key);
    if (!completedObject) throw new StorageError(404, 'not_found', 'completed object not found');
    if (!Number.isSafeInteger(completedObject.size) || completedObject.size < 0) throw new Error('invalid R2 object size');
    return Response.json({ size: completedObject.size });
  }

  const plan = await requireMultipartAccess(env, userId, upload);
  const currentManifest = await getManifestState(env, userId);
  if (objectKey === MANIFEST_OBJECT_KEY || currentManifest?.object_key === objectKey) {
    throw new StorageError(400, 'invalid_request', 'active manifest cannot be completed as a data object');
  }

  const parts = parseMultipartCompleteParts(value.parts, upload.part_count);

  let object: { size: number } | null | undefined;
  if (!await claimReservedMultipartOp(env, upload, 0)) {
    // Recover a completion whose R2 write succeeded before D1 recorded it.
    const attempt = await env.DB.prepare(
      'SELECT attempted_at FROM multipart_upload_ops WHERE upload_id = ? AND operation = 0',
    ).bind(uploadId).first<{ attempted_at: string }>();
    if (attempt) {
      const existing = await env.BUCKET.head(r2Key);
      if (existing?.size === upload.size && existing.uploaded.getTime() >= Date.parse(attempt.attempted_at)) {
        object = existing;
      }
    }
    if (!object) await reserveUploadOps(env, userId, plan, uploadOpsKind(objectKey), 1);
  }
  if (!object) {
    try {
      await env.BUCKET.resumeMultipartUpload(r2Key, uploadId).complete(parts);
    } catch (error) {
      if (!isMissingR2MultipartUpload(error)) {
        throw new StorageError(400, 'invalid_request', 'multipart upload could not be completed');
      }
      object = await env.BUCKET.head(r2Key);
      if (!object) throw new StorageError(400, 'invalid_request', 'multipart upload could not be completed');
    }
  }

  object ??= await env.BUCKET.head(r2Key);
  const actualSize = object?.size ?? -1;
  if (!Number.isSafeInteger(actualSize) || actualSize !== upload.size) {
    // Keep our pending row through the delete. A concurrent abort can still
    // release it, so recheck every other protection before deleting.
    await requireOwnedPendingUpload(env, userId, objectKey, uploadId);
    let cleanupFailed = false;
    try {
      if (object) {
        const protection = await objectProtectionSets(env, userId, [objectKey], new Date().toISOString(), true, uploadId);
        if (!isProtected(protection, objectKey)) await env.BUCKET.delete(r2Key);
      }
    } catch {
      cleanupFailed = true;
    }
    const marked = await env.DB.prepare(
      "UPDATE multipart_uploads SET status = 'aborted' WHERE upload_id = ? AND user_id = ? AND status = 'pending'",
    ).bind(uploadId, userId).run();
    if (cleanupFailed) throw new Error('multipart cleanup failed');
    if (marked.meta.changes === 0) throw new StorageError(404, 'not_found', 'upload not found');
    throw new StorageError(400, 'invalid_request', 'completed object size did not match');
  }
  const completedAt = new Date().toISOString();
  const reservationExpiresAt = new Date(Date.parse(completedAt) + COMMIT_GRACE_MS).toISOString();
  const finalized = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO upload_reservations (user_id, object_key, reserved_size, created_at, expires_at, id, put_started_at, put_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM multipart_uploads AS upload JOIN users ON users.id = upload.user_id
         WHERE upload.upload_id = ? AND upload.user_id = ? AND upload.status = 'pending'
           AND users.deletion_started_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = upload.user_id AND object_key = upload.object_key)
       )
       ON CONFLICT(user_id, object_key) DO UPDATE SET
         reserved_size = excluded.reserved_size,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         id = excluded.id,
         put_started_at = excluded.put_started_at,
         put_at = excluded.put_at`,
    ).bind(userId, objectKey, actualSize, completedAt, reservationExpiresAt, crypto.randomUUID(), completedAt, completedAt, uploadId, userId),
    env.DB.prepare(
      `UPDATE multipart_uploads SET status = 'completed'
       WHERE upload_id = ? AND user_id = ? AND status = 'pending'
         AND EXISTS (SELECT 1 FROM users WHERE id = multipart_uploads.user_id AND deletion_started_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = multipart_uploads.user_id
           AND object_key = multipart_uploads.object_key)`,
    ).bind(uploadId, userId),
  ]);
  // D1 includes the terminal-state trigger's deletion of multipart operation claims.
  if (!finalized[1]?.meta.changes) {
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

async function saveSweepState(env: Env, state: LifecycleSweepStateRow, holder: string): Promise<boolean> {
  const saved = await env.DB.prepare(
    `UPDATE lifecycle_sweep_state
     SET user_cursor = ?, active_user_id = ?, active_user_object_cursor = ?,
         deleted_prefix_cursor = ?, active_deleted_prefix = ?, active_deleted_object_cursor = ?
     WHERE singleton = 1 AND EXISTS (
       SELECT 1 FROM cron_lease WHERE name = ? AND holder = ? AND expires_at > ?
     )`,
  ).bind(
    state.user_cursor,
    state.active_user_id,
    state.active_user_object_cursor,
    state.deleted_prefix_cursor,
    state.active_deleted_prefix,
    state.active_deleted_object_cursor,
    SWEEP_NAME, holder, Date.now(),
  ).run();
  return saved.meta.changes === 1;
}

async function abortExpiredMultipartUploads(env: Env, now: Date, deadline: number): Promise<void> {
  const cutoff = new Date(now.getTime() - MULTIPART_PENDING_WINDOW_MS).toISOString();
  const expired = await env.DB.prepare(
    `SELECT upload_id, user_id, object_key FROM multipart_uploads
     WHERE status = 'pending' AND created_at <= ? ORDER BY created_at LIMIT ?`,
  ).bind(cutoff, MAX_SWEEP_MULTIPARTS_PER_RUN).all<ExpiredMultipartUploadRow>();
  for (const upload of expired.results) {
    if (Date.now() >= deadline) return;
    try {
      await abortR2Multipart(env, `u/${upload.user_id}/${upload.object_key}`, upload.upload_id);
    } catch (error) {
      if (!isMissingR2MultipartUpload(error)) continue;
    }
    if (Date.now() >= deadline) return;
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
  protectExpiredCompletions = true,
  ignoredPendingUploadId: string | null = null,
): Promise<{ finalized: Set<string>; reserved: Set<string>; multipart: Set<string>; manifestKey: string | null }> {
  if (objectKeys.length === 0) return { finalized: new Set(), reserved: new Set(), multipart: new Set(), manifestKey: null };
  const keysJson = JSON.stringify(objectKeys);
  const [finalized, reserved, multipart, manifest] = await env.DB.batch<{ object_key: string | null }>([
    env.DB.prepare(
      `SELECT object_key FROM object_usage
       WHERE user_id = ? AND object_key IN (SELECT value FROM json_each(?))`,
    ).bind(userId, keysJson),
    env.DB.prepare(
      `SELECT object_key FROM upload_reservations
       WHERE user_id = ? AND (expires_at > ? OR ${protectExpiredCompletions
        ? 'put_started_at IS NOT NULL OR put_at IS NOT NULL'
        : '(put_started_at IS NOT NULL AND put_at IS NULL)'})
         AND object_key IN (SELECT value FROM json_each(?))`,
    ).bind(userId, nowIso, keysJson),
    env.DB.prepare(
      `SELECT object_key FROM multipart_uploads
       WHERE user_id = ? AND status = 'pending' AND object_key IN (SELECT value FROM json_each(?))
         AND upload_id IS NOT ?`,
    ).bind(userId, keysJson, ignoredPendingUploadId),
    env.DB.prepare('SELECT object_key FROM manifest_state WHERE user_id = ?').bind(userId),
  ]);
  const toSet = (result: D1Result<{ object_key: string | null }>) =>
    new Set(result.results.flatMap(({ object_key }) => object_key === null ? [] : [object_key]));
  return {
    finalized: toSet(finalized),
    reserved: toSet(reserved),
    multipart: toSet(multipart),
    manifestKey: manifest.results[0]?.object_key ?? null,
  };
}

function isProtected(protection: Awaited<ReturnType<typeof objectProtectionSets>>, key: string): boolean {
  return protection.finalized.has(key) || protection.reserved.has(key)
    || protection.multipart.has(key) || protection.manifestKey === key;
}

async function deleteUnprotectedObjects(env: Env, userId: string, keys: string[]): Promise<void> {
  try {
    const protection = await objectProtectionSets(env, userId, keys, new Date().toISOString());
    const safeKeys = keys.filter((key) => !isProtected(protection, key));
    if (safeKeys.length) await env.BUCKET.delete(safeKeys.map((key) => `u/${userId}/${key}`));
  } catch {
    // The orphan sweep retries cleanup after the successful D1 transaction.
  }
}

function isOlderThanGrace(uploaded: Date, cutoffMs: number): boolean {
  const uploadedMs = uploaded instanceof Date ? uploaded.getTime() : Number.NaN;
  return Number.isFinite(uploadedMs) && uploadedMs < cutoffMs;
}

class SweepBudget {
  constructor(public d1: number, public requests: number, readonly deadline: number) {}

  get running(): boolean {
    return Date.now() < this.deadline;
  }

  // Reserve space for the page list, D1 prefilter, checkpoint, and every
  // possible candidate's HEAD, D1 recheck and delete before listing the page.
  pageLimit(objectBudget: number): number {
    return Math.max(0, Math.min(SWEEP_PAGE_SIZE, objectBudget, this.d1 - 2, Math.floor((this.requests - 3) / 3)));
  }

  spend(d1: number, r2 = 0): void {
    this.d1 -= d1;
    this.requests -= d1 + r2;
  }
}

async function deleteUnprotectedGeneration(
  env: Env, userId: string, listed: R2Object, nowIso: string, deadline: number, nonexistentUser = false,
): Promise<void> {
  const head = await env.BUCKET.head(listed.key);
  if (!head || head.version !== listed.version || head.etag !== listed.etag
    || head.uploaded.getTime() !== listed.uploaded.getTime() || Date.now() >= deadline) return;
  const key = listed.key.slice(`u/${userId}/`.length);
  const protection = await objectProtectionSets(env, userId, [key], nowIso);
  if (isProtected(protection, key) || (nonexistentUser && await userExists(env, userId))) return;
  if (Date.now() < deadline) await env.BUCKET.delete(listed.key);
}

async function sweepObjectPage(
  env: Env, userId: string, cursor: string | null, now: Date, limit: number, budget: SweepBudget,
  nonexistentUser = false,
): Promise<{ cursor: string | null; scanned: number } | null> {
  const prefix = `u/${userId}/`;
  budget.spend(0, 1);
  const page = await env.BUCKET.list({ prefix, limit, ...(cursor ? { cursor } : {}) });
  const cutoff = now.getTime() - ORPHAN_GRACE_MS;
  const candidates = page.objects.filter((object) =>
    object.key.startsWith(prefix) && isOlderThanGrace(object.uploaded, cutoff),
  );
  if (candidates.length) {
    if (!budget.running) return null;
    budget.spend(1);
    const protection = await objectProtectionSets(env, userId,
      candidates.map(({ key }) => key.slice(prefix.length)), now.toISOString());
    for (const candidate of candidates) {
      if (!budget.running) return null;
      if (isProtected(protection, candidate.key.slice(prefix.length))) continue;
      budget.spend(nonexistentUser ? 2 : 1, 2);
      await deleteUnprotectedGeneration(env, userId, candidate, now.toISOString(), budget.deadline, nonexistentUser);
    }
  }
  return budget.running ? { cursor: page.truncated ? page.cursor : null, scanned: page.objects.length } : null;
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

async function sweepAbandonedUploads(env: Env, nowIso: string, deadline: number): Promise<void> {
  const expired = await env.DB.prepare(
    `SELECT user_id, object_key, id, created_at, put_at, expires_at FROM upload_reservations
     WHERE expires_at <= ? AND put_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = upload_reservations.user_id
         AND object_key = upload_reservations.object_key)
       AND NOT EXISTS (SELECT 1 FROM manifest_state WHERE user_id = upload_reservations.user_id
         AND object_key = upload_reservations.object_key)
     ORDER BY expires_at, user_id, object_key LIMIT ?`,
  ).bind(nowIso, MAX_SWEEP_COMPLETED_UPLOADS_PER_RUN).all<AbandonedUploadRow>();

  for (const { user_id, object_key, id, created_at, put_at, expires_at } of expired.results) {
    if (Date.now() >= deadline) return;
    const object = await env.BUCKET.head(`u/${user_id}/${object_key}`);
    if (Date.now() >= deadline) return;
    const removed = await env.DB.prepare(
      `DELETE FROM upload_reservations
       WHERE user_id = ?1 AND object_key = ?2 AND id IS ?3 AND created_at = ?4 AND put_at = ?5 AND expires_at = ?6
         AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = ?1 AND object_key = ?2)
         AND NOT EXISTS (SELECT 1 FROM manifest_state WHERE user_id = ?1 AND object_key = ?2)`,
    ).bind(user_id, object_key, id, created_at, put_at, expires_at).run();
    if (removed.meta.changes !== 1 || !object || Date.now() >= deadline) continue;
    try {
      await deleteUnprotectedGeneration(env, user_id, object, nowIso, deadline);
    } catch {
      // Unreferenced objects remain eligible for the normal orphan sweep.
    }
  }
}

async function sweepExistingUsers(
  env: Env, state: LifecycleSweepStateRow, holder: string, now: Date, budget: SweepBudget,
): Promise<void> {
  let objectsRemaining = MAX_SWEEP_OBJECTS_PER_RUN;
  for (let users = 0; users < MAX_SWEEP_USERS_PER_RUN && budget.running;) {
    // Allow for selecting the next user as well as processing the page.
    if (objectsRemaining < 1 || budget.d1 < 4 || budget.requests < 7) return;
    if (!state.active_user_id) {
      budget.spend(1);
      state.active_user_id = await findNextUserId(env, state.user_cursor);
      if (!state.active_user_id) {
        state.user_cursor = null;
        await saveSweepState(env, state, holder);
        return;
      }
    }
    if (!budget.running) return;
    const userId = state.active_user_id;
    const page = await sweepObjectPage(env, userId, state.active_user_object_cursor, now,
      budget.pageLimit(objectsRemaining), budget);
    if (!page) return;
    objectsRemaining -= page.scanned;
    state.active_user_object_cursor = page.cursor;
    if (!page.cursor) {
      state.user_cursor = userId;
      state.active_user_id = null;
      users += 1;
    }
    budget.spend(1);
    if (!await saveSweepState(env, state, holder)) return;
  }
}

async function sweepNonexistentUsers(
  env: Env, state: LifecycleSweepStateRow, holder: string, now: Date, budget: SweepBudget,
): Promise<void> {
  while (budget.running && budget.d1 > 5 && budget.requests > 10) {
    if (!state.active_deleted_prefix) {
      budget.spend(0, 1);
      const page = await env.BUCKET.list({
        prefix: 'u/', delimiter: '/', limit: 1,
        ...(state.deleted_prefix_cursor ? { cursor: state.deleted_prefix_cursor } : {}),
      });
      state.active_deleted_prefix = page.delimitedPrefixes[0] ?? null;
      state.deleted_prefix_cursor = page.truncated ? page.cursor : null;
      if (!state.active_deleted_prefix && !page.truncated) {
        await saveSweepState(env, state, holder);
        return;
      }
    }

    const match = /^u\/([^/]+)\/$/.exec(state.active_deleted_prefix ?? '');
    if (!budget.running) return;
    if (match) {
      const userId = match[1];
      budget.spend(1);
      if (await userExists(env, userId)) {
        state.active_deleted_object_cursor = null;
      } else {
        if (!budget.running) return;
        // Reserve one extra D1 call per candidate to recheck user existence.
        const limit = Math.min(budget.pageLimit(MAX_SWEEP_OBJECTS_PER_RUN), Math.floor((budget.d1 - 2) / 2),
          Math.floor((budget.requests - 3) / 4));
        const page = await sweepObjectPage(env, userId, state.active_deleted_object_cursor, now, limit, budget, true);
        if (!page) return;
        state.active_deleted_object_cursor = page.cursor;
      }
    }
    if (!state.active_deleted_object_cursor) state.active_deleted_prefix = null;
    budget.spend(1);
    if (!await saveSweepState(env, state, holder)) return;
    if (!state.active_deleted_prefix && !state.deleted_prefix_cursor) return;
  }
}

/** Collects stale objects that have no finalized, reserved, pending, or manifest reference. */
export async function sweepOrphans(env: Env, now: Date): Promise<void> {
  const started = Date.now();
  const deadline = started + SWEEP_DEADLINE_MS;
  const holder = crypto.randomUUID();
  const acquired = await env.DB.prepare(
    `INSERT INTO cron_lease (name, holder, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
     WHERE cron_lease.expires_at <= ?`,
  ).bind(SWEEP_NAME, holder, started + SWEEP_LEASE_MS, started).run();
  if (acquired.meta.changes !== 1) return;

  try {
    const state = await loadSweepState(env);
    // Give deleted prefixes their own budget and start them before live-user scans.
    await sweepNonexistentUsers(env, state, holder, now, new SweepBudget(60, 300, deadline));
    if (Date.now() >= deadline) return;

    // At most 303 D1 calls and 703 subrequests at the configured row limits.
    const nowIso = now.toISOString();
    await sweepAbandonedUploads(env, nowIso, deadline);
    if (Date.now() >= deadline) return;
    const staleClaimCutoff = new Date(now.getTime() - PUT_CLAIM_TIMEOUT_MS).toISOString();
    await env.DB.prepare(
      `DELETE FROM upload_reservations WHERE (user_id, object_key) IN (
         SELECT user_id, object_key FROM upload_reservations
         WHERE expires_at <= ? AND put_at IS NULL
           AND (put_started_at IS NULL OR put_started_at <= ?)
           AND NOT EXISTS (SELECT 1 FROM object_usage WHERE user_id = upload_reservations.user_id
             AND object_key = upload_reservations.object_key)
         ORDER BY expires_at, user_id, object_key LIMIT ?
       )`,
    ).bind(nowIso, staleClaimCutoff, MAX_SWEEP_STALE_RESERVATIONS_PER_RUN).run();
    await abortExpiredMultipartUploads(env, now, deadline);

    await sweepExistingUsers(env, state, holder, now, new SweepBudget(405, 2000, deadline));
  } finally {
    await env.DB.prepare('DELETE FROM cron_lease WHERE name = ? AND holder = ?').bind(SWEEP_NAME, holder).run();
  }
}

export async function handleStorage(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  const { pathname } = new URL(req.url);
  const { method } = req;
  try {
    if (pathname === OBJECT_PATH && method === 'PUT') return await handleObjectPut(req, env);
    if (pathname === OBJECT_PATH && method === 'GET' && env.DOWNLOAD_MODE === 'worker') return await handleObjectGet(req, env);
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
