import { MANIFEST_QUOTA_ALLOWANCE_BYTES, PLAN_MONTHLY_SYNC_LIMIT } from 'r2-vault-contracts';
import {
  bearer,
  executionContext,
  makeEnv as makeAuthEnv,
  TEST_PLAN_QUOTA_BYTES,
} from '../auth/helpers.js';

export { bearer, executionContext, TEST_PLAN_QUOTA_BYTES };

export interface FakeUploadReservation {
  user_id: string;
  object_key: string;
  reserved_size: number;
  created_at: string;
  expires_at: string;
  id?: string | null;
  put_started_at?: string | null;
  put_at?: string | null;
}

export interface FakeManifestState {
  user_id: string;
  version: number;
  object_key: string | null;
  object_size?: number | null;
}

export async function readPutBytes(body: ReadableStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function protectsUpload(row: FakeUploadReservation, now: unknown): boolean {
  return row.expires_at > String(now) || row.put_started_at != null || row.put_at != null;
}

function reservationRow(row: FakeUploadReservation) {
  return { id: null, put_started_at: null, put_at: null, ...row };
}

export function makeStorageEnv() {
  const setup = makeAuthEnv();
  const originalHead = setup.bucket.head.bind(setup.bucket);
  const storageMethods = {
    async head(key: string) {
      const object = await originalHead(key);
      return object && {
        ...object,
        httpEtag: '"fake-single-put-etag"',
      };
    },
    async put(key: string, body: ReadableStream) {
      const bytes = await readPutBytes(body);
      setup.bucket.objects.set(key, { size: bytes.byteLength, uploaded: new Date() });
      return { httpEtag: '"fake-single-put-etag"' };
    },
  };
  const bucket: typeof storageMethods & typeof setup.bucket = Object.assign(setup.bucket, storageMethods);
  const reservations = new Map<string, FakeUploadReservation>();
  const manifestStates = new Map<string, FakeManifestState>();
  const manifestAdoptions = new Map<string, { version: number; object_key: string }>();
  const deletionEpochs = new Map<string, number>();
  const depletion = (userId: string) => setup.db.users.get(userId)?.plan === 'free'
    && setup.db.syncsUsed(userId) >= PLAN_MONTHLY_SYNC_LIMIT.free!;
  const isManifestStagingKey = (key: string) => /^manifest-[A-Za-z0-9_-]{16,64}\.enc$/.test(key);
  const usesManifestAllowance = (key: string, size: number) =>
    size <= MANIFEST_QUOTA_ALLOWANCE_BYTES && isManifestStagingKey(key);
  const isFinalized = (userId: unknown, key: unknown) => setup.db.objectUsage.has(`${userId}\0${key}`);
  const pendingUploads = (userId: unknown) => [...setup.db.multipartUploads.values()]
    .filter((row) => row.user_id === userId && row.status === 'pending');
  const outstandingCapacity = (userId: unknown, now: unknown, cutoff: unknown, excluded: Set<unknown>) => {
    const uploads = [
      ...[...reservations.values()]
        .filter((row) => row.user_id === userId && !excluded.has(row.object_key) && protectsUpload(row, now))
        .map((row) => ({ object_key: row.object_key, size: row.reserved_size })),
      ...pendingUploads(userId).filter((row) => row.created_at >= String(cutoff)
        || isManifestStagingKey(row.object_key)),
    ].filter((row) => !isFinalized(userId, row.object_key));
    const staging = uploads.filter((row) => usesManifestAllowance(row.object_key, row.size));
    const stagingBytes = staging.reduce((sum, row) => sum + row.size, 0);
    return { stagingBytes, dataBytes: uploads.reduce((sum, row) => sum + row.size, 0) - stagingBytes };
  };
  const canDelete = (userId: string, key: string, now: unknown) => {
    const reservation = reservations.get(`${userId}\0${key}`);
    return !(reservation && (reservation.expires_at > String(now)
      || (reservation.put_started_at != null && reservation.put_at == null)))
      && manifestStates.get(userId)?.object_key !== key
      && ![...setup.db.multipartUploads.values()].some((upload) =>
        upload.user_id === userId && upload.object_key === key && upload.status === 'pending');
  };
  const originalExecute = setup.db.execute.bind(setup.db);
  setup.db.execute = ((sql: string, values: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const result = (rows: Record<string, unknown>[] = [], changes = 0): ReturnType<typeof setup.db.execute> => ({
      success: true,
      results: rows,
      meta: { changes },
    });

    if (normalized.includes("json_extract(generation.value, '$.put_at')")) {
      const generationIndex = normalized.startsWith('update users set bytes_used = max(0, bytes_used + ?),') ? 10
        : normalized.startsWith('delete from upload_reservations') ? 2
        : normalized.includes('manifest_deletion_epoch') ? 13 : values.length - 2;
      const [generationsJson, userId] = values.slice(generationIndex, generationIndex + 2);
      const generations = JSON.parse(String(generationsJson)) as FakeUploadReservation[];
      if (!generations.every((generation) => {
        const row = reservations.get(`${userId}\0${generation.object_key}`);
        return row && (row.id ?? null) === generation.id && row.created_at === generation.created_at
          && (row.put_at ?? null) === generation.put_at
          && !pendingUploads(userId).some((upload) => upload.object_key === generation.object_key);
      })) return result();
    }

    if (normalized.startsWith('select user_id, object_key, id, created_at, put_at, expires_at from upload_reservations')) {
      const [cutoff, limit] = values;
      return result([...reservations.values()]
        .filter((row) => row.expires_at <= String(cutoff) && row.put_at != null
          && !isFinalized(row.user_id, row.object_key)
          && manifestStates.get(row.user_id)?.object_key !== row.object_key)
        .sort((left, right) => left.expires_at.localeCompare(right.expires_at)
          || left.user_id.localeCompare(right.user_id) || left.object_key.localeCompare(right.object_key))
        .slice(0, Number(limit)).map(reservationRow));
    }

    if (normalized.includes('id is ?3 and created_at = ?4 and put_at = ?5 and expires_at = ?6')) {
      const [userId, objectKey, id, createdAt, putAt, expiresAt] = values;
      const key = `${userId}\0${objectKey}`;
      const row = reservations.get(key);
      if (!row || (row.id ?? null) !== id || row.created_at !== createdAt || row.put_at !== putAt
        || row.expires_at !== expiresAt) return result();
      if (isFinalized(userId, objectKey) || manifestStates.get(String(userId))?.object_key === objectKey) return result();
      return result([], Number(reservations.delete(key)));
    }

    if (normalized.startsWith('delete from upload_reservations where (user_id, object_key) in')) {
      const cutoff = String(values[0]);
      let changes = 0;
      const sorted = [...reservations].sort((a, b) =>
        a[1].expires_at.localeCompare(b[1].expires_at) || a[0].localeCompare(b[0]));
      for (const [key, reservation] of sorted) {
        if (changes >= Number(values[2])) break;
        if (reservation.expires_at <= cutoff && reservation.put_at == null && !isFinalized(reservation.user_id, reservation.object_key)
          && (reservation.put_started_at == null || reservation.put_started_at <= String(values[1]))) {
          reservations.delete(key);
          changes += 1;
        }
      }
      return result([], changes);
    }

    if (normalized.startsWith('with input as (') || normalized.startsWith('select 1 as conflict from json_each')) {
      const [input, userId, now, expiresAt, cutoff, plan, quota] = values;
      const objects = JSON.parse(String(input)) as Array<{ objectKey: string; size: number; id: string }>;
      const isConflictQuery = normalized.startsWith('select 1');
      const pending = pendingUploads(userId);
      const existing = new Map([...reservations.values()].filter((row) =>
        row.user_id === userId && protectsUpload(row, now),
      ).map((row) => [row.object_key, row]));
      const conflict = objects.some(({ objectKey, size }) => {
        const prior = existing.get(objectKey);
        return (prior && (prior.reserved_size !== size || prior.expires_at <= String(now)))
          || pending.some((row) => row.object_key === objectKey);
      });
      if (isConflictQuery) return result(conflict ? [{ conflict: 1 }] : []);
      const user = setup.db.users.get(String(userId));
      if (conflict || !user || user.deletion_started_at !== null || user.plan !== plan
        || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing')
        || objects.some(({ objectKey }) => objectKey === manifestStates.get(String(userId))?.object_key
          || isFinalized(userId, objectKey))) return result();

      const capacity = outstandingCapacity(userId, now, cutoff, new Set(objects.map((object) => object.objectKey)));
      const staging = objects.filter(({ objectKey, size }) => usesManifestAllowance(objectKey, size));
      const data = objects.filter(({ objectKey, size }) => !usesManifestAllowance(objectKey, size));
      if (data.some(({ objectKey }) => !existing.has(objectKey))
        && user.bytes_used + capacity.dataBytes + data.reduce((sum, { size }) => sum + size, 0) > Number(quota)) return result();
      if (staging.some(({ objectKey }) => !existing.has(objectKey))
        && capacity.stagingBytes + staging.reduce((sum, { size }) => sum + size, 0) > MANIFEST_QUOTA_ALLOWANCE_BYTES) return result();

      const rows = objects.map(({ objectKey, size, id }) => {
        const prior = existing.get(objectKey);
        const row = {
          user_id: String(userId), object_key: objectKey, reserved_size: size, id: prior?.id ?? id,
          created_at: prior?.created_at ?? String(now), expires_at: prior?.expires_at ?? String(expiresAt),
          put_started_at: prior?.put_started_at ?? null, put_at: prior?.put_at ?? null,
        };
        reservations.set(`${userId}\0${objectKey}`, row);
        return row;
      });
      return result(rows, rows.length);
    }

    if (normalized.startsWith('insert into upload_reservations (user_id, object_key, reserved_size, created_at, expires_at, id')) {
      const [userId, objectKey, size, createdAt, expiresAt, id, startedAt, putAt, uploadId, pendingUserId] = values.map(String);
      const upload = setup.db.multipartUploads.get(uploadId);
      if (!upload || upload.user_id !== pendingUserId || upload.status !== 'pending'
        || setup.db.users.get(userId)?.deletion_started_at !== null || isFinalized(userId, objectKey)) return result();
      reservations.set(`${userId}\0${objectKey}`, {
        user_id: userId, object_key: objectKey, reserved_size: Number(size), created_at: createdAt,
        expires_at: expiresAt, id, put_started_at: startedAt, put_at: putAt,
      });
      return result([], 1);
    }

    if (normalized.startsWith("update multipart_uploads set status = 'completed'")) {
      const [uploadId, userId] = values.map(String);
      const upload = setup.db.multipartUploads.get(uploadId);
      if (!upload || setup.db.users.get(userId)?.deletion_started_at !== null
        || isFinalized(userId, upload.object_key)) return result();
      return originalExecute(sql, values);
    }

    if (normalized.startsWith('select object_key, reserved_size, id, created_at, expires_at')) {
      const [userId, objectKey, id, size] = values;
      const row = reservations.get(`${userId}\0${objectKey}`);
      return result(row && row.id === id && row.reserved_size === size ? [reservationRow(row)] : []);
    }

    if (normalized.startsWith('update upload_reservations set put_started_at = ?1')) {
      const [now, userId, objectKey, id, size] = values;
      const row = reservations.get(`${userId}\0${objectKey}`);
      const user = setup.db.users.get(String(userId));
      if (!row || row.id !== id || row.reserved_size !== size || row.put_started_at != null || row.put_at != null
        || row.expires_at <= String(now) || !user || user.deletion_started_at !== null || !user.plan
        || !Object.hasOwn(TEST_PLAN_QUOTA_BYTES, user.plan)
        || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing')
        || manifestStates.get(String(userId))?.object_key === objectKey || isFinalized(userId, objectKey)
        || pendingUploads(userId).some((upload) => upload.object_key === objectKey)) return result();
      row.put_started_at = String(now);
      return result([], 1);
    }

    if (normalized.startsWith('update upload_reservations set put_at = ?')
      || normalized.startsWith('update upload_reservations set put_started_at = null')) {
      const isComplete = normalized.startsWith('update upload_reservations set put_at');
      const [id, startedAt] = isComplete ? values.slice(2) : values;
      const row = [...reservations.values()].find((item) => item.id === id);
      if (!row || row.put_started_at !== startedAt || row.put_at != null) return result();
      if (isComplete) {
        if (normalized.includes('deletion_started_at is null')
          && setup.db.users.get(row.user_id)?.deletion_started_at !== null) return result();
        row.put_at = String(values[0]);
        row.expires_at = String(values[1]);
      } else {
        row.put_started_at = null;
      }
      return result([], 1);
    }

    if (normalized.startsWith('select 1 as protected from upload_reservations')) {
      const [id, userId, objectKey, manifestUserId, manifestKey] = values;
      const usage = setup.db.objectUsage.get(`${userId}\0${objectKey}`);
      const protectedKey = [...reservations.values()].some((row) => row.id === id && row.put_at != null)
        || usage
        || manifestStates.get(String(manifestUserId))?.object_key === manifestKey;
      return result(protectedKey ? [{ protected: 1 }] : []);
    }

    if (normalized.startsWith('select object_key, reserved_size, id, created_at, put_started_at, put_at, expires_at from upload_reservations')) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...reservations.values()]
        .filter((row) => row.user_id === userId && keys.has(row.object_key) && row.put_at != null
          && manifestStates.get(userId)?.object_key !== row.object_key
          && ![...manifestAdoptions.entries()].some(([compound, adoption]) =>
            compound.startsWith(`${userId}\0`) && adoption.object_key === row.object_key))
        .map(reservationRow));
    }

    if (normalized.startsWith('select object_key, reserved_size, id, created_at, put_at')) {
      const [userId, keysJson, activeAt] = values;
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...reservations.values()]
        .filter((row) => row.user_id === userId && keys.has(row.object_key)
          && (row.id != null || row.put_at != null || row.expires_at > String(activeAt)))
        .map(reservationRow));
    }

    if (normalized.startsWith('select object_key, size, updated_at from object_usage where user_id = ? and object_key in')) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...setup.db.objectUsage.values()]
        .filter((usage) => usage.user_id === userId && keys.has(usage.object_key))
        .map(({ object_key, size, updated_at }) => ({ object_key, size, updated_at })));
    }

    if (normalized.startsWith('select object_key from object_usage where user_id = ? and object_key in')) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...setup.db.objectUsage.values()]
        .filter((usage) => usage.user_id === userId && keys.has(usage.object_key))
        .map(({ object_key }) => ({ object_key })));
    }

    if (normalized.startsWith('select object_key from upload_reservations where user_id = ? and (expires_at > ?')) {
      const [userIdValue, activeAtValue, keysJson] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...reservations.values()]
        .filter((reservation) => reservation.user_id === userId && keys.has(reservation.object_key)
          && (normalized.includes('(put_started_at is not null and put_at is null)')
            ? reservation.expires_at > String(activeAtValue) || (reservation.put_started_at != null && reservation.put_at == null)
            : protectsUpload(reservation, activeAtValue)))
        .map(({ object_key }) => ({ object_key })));
    }

    if (normalized.startsWith("select object_key from multipart_uploads where user_id = ? and status = 'pending' and object_key in")) {
      const [userIdValue, keysJson, ignoredUploadId] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...setup.db.multipartUploads.values()]
        .filter((upload) => upload.user_id === userId && upload.status === 'pending'
          && keys.has(upload.object_key) && upload.upload_id !== ignoredUploadId)
        .map(({ object_key }) => ({ object_key })));
    }

    if (normalized.startsWith('select version, object_key, object_size from manifest_state where user_id = ?')) {
      const state = manifestStates.get(String(values[0]));
      return result(state ? [{ version: state.version, object_key: state.object_key, object_size: state.object_size ?? null }] : []);
    }

    if (normalized.startsWith('select coalesce(manifest.version, 0)')) {
      const userId = String(values[0]);
      const state = manifestStates.get(userId);
      return result(setup.db.users.has(userId) ? [{ version: state?.version ?? 0, object_key: state?.object_key ?? null,
        manifest_deletion_epoch: deletionEpochs.get(userId) ?? 0 }] : []);
    }

    if (normalized.startsWith('select version, object_key from manifest_adoptions')) {
      const adoption = manifestAdoptions.get(`${values[0]}\0${values[1]}`);
      return result(adoption?.object_key === values[2] && adoption ? [adoption] : []);
    }

    if (normalized.startsWith('select id, plan, subscription_status, bytes_used, deletion_started_at, manifest_deletion_epoch')) {
      const userId = String(values[0]);
      const user = setup.db.users.get(userId);
      return result(user ? [{ ...user, manifest_deletion_epoch: deletionEpochs.get(userId) ?? 0,
        sync_count: setup.db.syncsUsed(userId) }] : []);
    }

    if (normalized.startsWith('select object_key from manifest_state where user_id = ?')) {
      const state = manifestStates.get(String(values[0]));
      return result(state ? [{ object_key: state.object_key }] : []);
    }

    if (normalized.startsWith('insert into manifest_state (user_id, version, object_key, object_size)')) {
      const [userIdValue, versionValue, objectKeyValue, objectSizeValue, guardUserId, commitId] = values;
      const userId = String(userIdValue);
      if (setup.db.users.get(String(guardUserId))?.storage_commit_id !== commitId) return result();
      const version = Number(versionValue);
      const object_key = String(objectKeyValue);
      const prior = manifestStates.get(userId);
      manifestStates.set(userId, {
        user_id: userId,
        version,
        object_key,
        object_size: Number(objectSizeValue),
      });
      const recordsSync = prior?.version !== version;
      if (recordsSync) {
        setup.db.recordSync(userId);
        manifestAdoptions.set(`${userId}\0${version}`, { version, object_key });
      }
      // D1 reports total_changes(), which includes both trigger writes.
      const rows = normalized.endsWith('returning version, object_key') ? [{ version, object_key }] : [];
      return result(rows, recordsSync ? 3 : 1);
    }

    if (normalized.startsWith('update users set bytes_used = max(0, bytes_used + ?), storage_commit_id = ?')) {
      const [delta, commitId, userIdValue, matchesSnapshot, actualSize, quotaDelta, baseVersion,
        noRowUserId, versionUserId, expectedVersion, , , deletionEpoch] = values;
      const userId = String(userIdValue);
      const user = setup.db.users.get(userId);
      if (!user || user.deletion_started_at !== null || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing')) return result();
      const state = manifestStates.get(userId);
      const matchesBase = (Number(baseVersion) === 0 && !state && noRowUserId === userId)
        || (state?.version === Number(expectedVersion) && versionUserId === userId);
      const quota = user.plan ? TEST_PLAN_QUOTA_BYTES[user.plan] : 0;
      const withinQuota = Number(actualSize) <= MANIFEST_QUOTA_ALLOWANCE_BYTES
        || Math.max(0, user.bytes_used + Number(quotaDelta)) <= quota;
      if (matchesSnapshot !== 1 || !matchesBase || !withinQuota || depletion(userId)
        || deletionEpoch !== (deletionEpochs.get(userId) ?? 0)) return result();
      user.bytes_used = Math.max(0, user.bytes_used + Number(delta));
      user.storage_commit_id = String(commitId);
      return result([], 1);
    }

    if (normalized.startsWith('select reserved_size, object_key, id, created_at, put_at from upload_reservations')) {
      const [userIdValue, objectKeyValue, expiresAtValue] = values;
      const reservation = reservations.get(`${String(userIdValue)}\0${String(objectKeyValue)}`);
      return result(reservation && (reservation.put_at != null || (reservation.id == null && reservation.expires_at > String(expiresAtValue)))
        ? [reservationRow(reservation)]
        : []);
    }

    if (normalized.startsWith('update users set bytes_used = max(0, bytes_used + ?)')) {
      const [deltaValue, userIdValue] = values;
      const user = setup.db.users.get(String(userIdValue));
      if (!user || user.deletion_started_at !== null) return result();
      user.bytes_used = Math.max(0, user.bytes_used + Number(deltaValue));
      return result([], 1);
    }

    if (normalized.startsWith('select user_id, object_key, reserved_size, created_at, expires_at from upload_reservations where expires_at <=')) {
      const cutoff = String(values[0]);
      return result([...reservations.values()]
        .filter((reservation) => reservation.expires_at <= cutoff)
        .map(({ user_id, object_key, reserved_size, created_at, expires_at }) => ({
          user_id, object_key, reserved_size, created_at, expires_at,
        })));
    }

    if (normalized.startsWith('select user_id, object_key, reserved_size, created_at, expires_at from upload_reservations where user_id = ? and object_key in')) {
      const [userIdValue, keysJson, cutoffValue] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      const cutoff = String(cutoffValue);
      return result([...reservations.values()]
        .filter((reservation) => reservation.user_id === userId && keys.has(reservation.object_key)
          && reservation.expires_at <= cutoff && reservation.id == null
          && !setup.db.objectUsage.has(`${userId}\0${reservation.object_key}`))
        .map(({ user_id, object_key, reserved_size, created_at, expires_at }) => ({
          user_id, object_key, reserved_size, created_at, expires_at,
        })));
    }

    if (normalized.startsWith('select reserved_size, created_at, expires_at from upload_reservations where user_id = ? and object_key = ?')) {
      const [userIdValue, objectKeyValue] = values;
      const reservation = reservations.get(`${String(userIdValue)}\0${String(objectKeyValue)}`);
      return result(reservation && reservation.id == null && !isFinalized(userIdValue, objectKeyValue) ? [{
        reserved_size: reservation.reserved_size,
        created_at: reservation.created_at,
        expires_at: reservation.expires_at,
      }] : []);
    }

    if (normalized.startsWith('delete from upload_reservations') && (normalized.includes('object_key in') || normalized.includes('json_extract(item.value'))) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      if (normalized.includes('select sync_count from sync_usage') && depletion(userId)
        && (manifestStates.get(userId)?.version ?? 0) === values[5]) return result();
      const guardUser = setup.db.users.get(String(values[2]));
      if (normalized.includes('storage_commit_id = ?') && (!guardUser || guardUser.storage_commit_id !== values[3])) {
        return result();
      }
      const generations = normalized.includes('json_extract(item.value');
      const entries = JSON.parse(String(keysJson)) as Array<string | {
        object_key: string;
        reserved_size?: number;
        id: string | null;
        created_at: string;
        put_started_at?: string | null;
        put_at?: string | null;
        expires_at?: string;
      }>;
      const removed: Array<{ object_key: string }> = [];
      const completionRequired = normalized.includes('and upload_reservations.put_at is not null');
      for (const [key, reservation] of reservations) {
        const matches = entries.some((entry) => typeof entry === 'string'
          ? !generations && entry === reservation.object_key
          : generations && entry.object_key === reservation.object_key
            && (entry.reserved_size === undefined || entry.reserved_size === reservation.reserved_size)
            && entry.id === (reservation.id ?? null) && entry.created_at === reservation.created_at
            && (entry.put_started_at === undefined || entry.put_started_at === (reservation.put_started_at ?? null))
            && (entry.put_at === undefined || entry.put_at === (reservation.put_at ?? null))
            && (entry.expires_at === undefined || entry.expires_at === reservation.expires_at));
        const adoptionProtected = normalized.includes('manifest_adoptions')
          && (manifestStates.get(userId)?.object_key === reservation.object_key
            || [...manifestAdoptions.entries()].some(([adoptionKey, adoption]) =>
              adoptionKey.startsWith(`${userId}\0`) && adoption.object_key === reservation.object_key));
        if (reservation.user_id === userId && matches && (!completionRequired || reservation.put_at != null) && !adoptionProtected) {
          reservations.delete(key);
          removed.push({ object_key: reservation.object_key });
        }
      }
      return result(normalized.endsWith('returning object_key') ? removed : [], removed.length);
    }

    if (normalized.startsWith('with outstanding as (')) {
      const isInsert = normalized.includes('insert into multipart_uploads');
      const [uploadId, userId, objectKey, size, partSize, partCount, now, cutoff, quota, maxPending, plan] = isInsert
        ? values
        : [null, values[0], values[1], 0, 0, 0, values[3], values[2]];
      const pending = pendingUploads(userId);
      const pendingCount = pending.filter((upload) => upload.created_at >= String(cutoff)).length;
      const { dataBytes, stagingBytes } = outstandingCapacity(userId, now, cutoff, new Set([objectKey]));
      const finalized = isFinalized(userId, objectKey);
      const row = reservations.get(`${userId}\0${objectKey}`);
      const busy = pending.some((upload) => upload.object_key === objectKey)
        || (row !== undefined && protectsUpload(row, now));
      if (!isInsert) return result([{
        pending_count: pendingCount, data_bytes: dataBytes, staging_bytes: stagingBytes,
        finalized: Number(finalized), key_busy: Number(busy),
      }]);

      const user = setup.db.users.get(String(userId));
      if (!user || user.deletion_started_at !== null || user.plan !== plan || busy || finalized
        || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing')
        || manifestStates.get(String(userId))?.object_key === objectKey
        || pendingCount >= Number(maxPending)) return result();
      const withinCapacity = usesManifestAllowance(String(objectKey), Number(size))
        ? stagingBytes + Number(size) <= MANIFEST_QUOTA_ALLOWANCE_BYTES
        : user.bytes_used + dataBytes + Number(size) <= Number(quota);
      if (!withinCapacity) return result();
      const id = String(uploadId);
      if (setup.db.multipartUploads.has(id)) throw new Error('UNIQUE constraint failed: multipart_uploads.upload_id');
      setup.db.multipartUploads.set(id, {
        upload_id: id, user_id: String(userId), object_key: String(objectKey), size: Number(size),
        part_size: Number(partSize), part_count: Number(partCount), status: 'pending', created_at: String(now),
        upload_ops_reserved: 1,
      });
      return result([], 1);
    }

    if (normalized.startsWith('delete from users where id')) {
      const userId = String(values[0]);
      const deleted = originalExecute(sql, values);
      if (deleted.meta.changes > 0) {
        manifestStates.delete(userId);
        for (const [key, reservation] of reservations) {
          if (reservation.user_id === userId) reservations.delete(key);
        }
      }
      return deleted;
    }

    if (normalized.startsWith('select upload_id, user_id, object_key, size, part_size, part_count, status, created_at from multipart_uploads where upload_id = ? and user_id = ? and object_key = ?')) {
      const [uploadId, userId, objectKey] = values;
      const upload = setup.db.multipartUploads.get(String(uploadId));
      return result(upload && upload.user_id === userId && upload.object_key === objectKey
        ? [structuredClone(upload) as unknown as Record<string, unknown>]
        : []);
    }

    if (normalized.startsWith('update users set bytes_used') && normalized.includes('join object_usage as prior')) {
      const bindings = [...values];
      const conditional = normalized.includes('manifest_deletion_epoch');
      const bump = conditional ? Number(bindings.splice(4, 1)[0]) : 0;
      const [, deleted, now, , userId, , , , , dependsOnDeletions, requiredDeletions, guardTime, , ,
        deleteBaseVersion, keys, deleteTime, expected] = bindings;
      type DeletionGeneration = { object_key: string; size: number; updated_at: string };
      const parseGenerations = (json: unknown) => JSON.parse(String(json)) as DeletionGeneration[];
      const eligible = (generations: DeletionGeneration[], at: unknown) => generations.filter((generation) => {
        const row = setup.db.objectUsage.get(`${userId}\0${generation.object_key}`);
        return row?.size === generation.size && row.updated_at === generation.updated_at
          && canDelete(String(userId), generation.object_key, at);
      });
      const required = parseGenerations(requiredDeletions);
      if (Number(dependsOnDeletions) === 1 && eligible(required, guardTime).length !== required.length) return result();
      if (conditional) {
        const id = String(userId);
        if ((manifestStates.get(id)?.version ?? 0) !== deleteBaseVersion) return result();
        const expectedRows = new Set(eligible(parseGenerations(expected), deleteTime).map(({ object_key }) => object_key));
        if ((JSON.parse(String(keys)) as string[]).some((key) => !canDelete(id, key, deleteTime)
          || (isFinalized(id, key) && !expectedRows.has(key)))) return result();
      }
      bindings[1] = JSON.stringify(eligible(parseGenerations(deleted), now));
      const updated = originalExecute(sql, bindings);
      if (bump && updated.results?.length) deletionEpochs.set(String(userId), (deletionEpochs.get(String(userId)) ?? 0) + bump);
      return updated;
    }
    if (normalized.startsWith('delete from object_usage') && normalized.includes('returning object_key')) {
      const [userId, deleted, guardUser, commitId, now] = values;
      const generations = JSON.parse(String(deleted)) as Array<{ object_key: string }>;
      return originalExecute(sql, [userId,
        JSON.stringify(generations.filter(({ object_key }) => canDelete(String(userId), object_key, now))),
        guardUser, commitId, now]);
    }

    return originalExecute(sql, values);
  }) as typeof setup.db.execute;

  return { ...setup, bucket, reservations, manifestStates };
}
