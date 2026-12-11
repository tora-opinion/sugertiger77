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
        uploaded: setup.bucket.objects.get(key)?.uploaded ?? new Date(Number.NaN),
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
  const committedSize = (userId: string, objectKey: string) =>
    setup.db.objectUsage.get(`${userId}\0${objectKey}`)?.size ?? 0;
  const reservationGrowth = (userId: string, objectKey: string, size: number) =>
    Math.max(0, size - committedSize(userId, objectKey));
  const originalExecute = setup.db.execute.bind(setup.db);
  setup.db.execute = ((sql: string, values: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const result = (rows: Record<string, unknown>[] = [], changes = 0): ReturnType<typeof setup.db.execute> => ({
      success: true,
      results: rows,
      meta: { changes },
    });

    if (normalized.includes("json_extract(generation.value, '$.put_at')")) {
      const [generationsJson, userId] = values.slice(-2);
      const generations = JSON.parse(String(generationsJson)) as FakeUploadReservation[];
      if (!generations.every((generation) => {
        const row = reservations.get(`${userId}\0${generation.object_key}`);
        return row && (row.id ?? null) === generation.id && row.created_at === generation.created_at
          && row.put_at === generation.put_at;
      })) return result();
    }

    if (normalized.startsWith('select user_id, object_key, id, created_at, put_at, expires_at from upload_reservations')) {
      const [cutoff, limit] = values;
      return result([...reservations.values()]
        .filter((row) => row.expires_at <= String(cutoff) && row.put_at != null)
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
      if (normalized.startsWith('update users')) {
        const user = setup.db.users.get(String(userId));
        if (!user) return result();
        user.bytes_used = Math.max(0, user.bytes_used - committedSize(String(userId), String(objectKey)));
        return result([], 1);
      }
      const table = normalized.startsWith('delete from object_usage') ? setup.db.objectUsage : reservations;
      return result([], Number(table.delete(key)));
    }

    if (normalized.startsWith('delete from upload_reservations where expires_at <=')) {
      const cutoff = String(values[0]);
      let changes = 0;
      for (const [key, reservation] of reservations) {
        if (reservation.expires_at <= cutoff && reservation.put_at == null
          && (reservation.put_started_at == null || reservation.put_started_at <= String(values[1]))) {
          reservations.delete(key);
          changes += 1;
        }
      }
      return result([], changes);
    }

    if (normalized.startsWith('with input as (') || normalized.startsWith('select 1 as conflict from json_each')) {
      const [input, userId, now, fourth, fifth, plan, quota] = values;
      const objects = JSON.parse(String(input)) as Array<{ objectKey: string; size: number; id: string }>;
      const isConflictQuery = normalized.startsWith('select 1');
      const cutoff = String(isConflictQuery ? fourth : fifth);
      const pending = [...setup.db.multipartUploads.values()].filter((row) =>
        row.user_id === userId && row.status === 'pending' && row.created_at >= cutoff,
      );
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
        || objects.some(({ objectKey }) => objectKey === manifestStates.get(String(userId))?.object_key)) return result();

      const requestedKeys = new Set(objects.map((object) => object.objectKey));
      const otherBytes = [...reservations.values()].filter((row) =>
        row.user_id === userId && !requestedKeys.has(row.object_key)
        && (row.expires_at > String(now) || row.put_started_at != null || row.put_at != null),
      ).reduce((sum, row) => sum + reservationGrowth(row.user_id, row.object_key, row.reserved_size), 0);
      const pendingBytes = pending.reduce((sum, row) => sum + reservationGrowth(row.user_id, row.object_key, row.size), 0);
      const delta = objects.reduce((sum, { objectKey, size }) =>
        sum + reservationGrowth(user.id, objectKey, size), 0);
      if (objects.some(({ objectKey }) => !existing.has(objectKey))
        && user.bytes_used + delta + otherBytes + pendingBytes > Number(quota)) return result();

      const rows = objects.map(({ objectKey, size, id }) => {
        const prior = existing.get(objectKey);
        const row = {
          user_id: String(userId), object_key: objectKey, reserved_size: size, id: prior?.id ?? id,
          created_at: prior?.created_at ?? String(now), expires_at: prior?.expires_at ?? String(fourth),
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
      if (!upload || upload.user_id !== pendingUserId || upload.status !== 'pending') return result();
      reservations.set(`${userId}\0${objectKey}`, {
        user_id: userId, object_key: objectKey, reserved_size: Number(size), created_at: createdAt,
        expires_at: expiresAt, id, put_started_at: startedAt, put_at: putAt,
      });
      return result([], 1);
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
        || manifestStates.get(String(userId))?.object_key === objectKey) return result();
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
        row.put_at = String(values[0]);
        row.expires_at = String(values[1]);
      } else {
        row.put_started_at = null;
      }
      return result([], 1);
    }

    if (normalized.startsWith('select 1 as protected from upload_reservations')) {
      const [id, userId, objectKey, startedAt, manifestUserId, manifestKey] = values;
      const usage = setup.db.objectUsage.get(`${userId}\0${objectKey}`);
      const protectedKey = [...reservations.values()].some((row) => row.id === id && row.put_at != null)
        || (usage && usage.updated_at >= String(startedAt))
        || manifestStates.get(String(manifestUserId))?.object_key === manifestKey;
      return result(protectedKey ? [{ protected: 1 }] : []);
    }

    if (normalized.startsWith('select object_key, reserved_size, id, created_at, put_at')) {
      const [userId, keysJson, activeAt] = values;
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...reservations.values()]
        .filter((row) => row.user_id === userId && keys.has(row.object_key)
          && (row.id != null || row.put_at != null || row.expires_at > String(activeAt)))
        .map(reservationRow));
    }

    if (normalized.startsWith('select object_key, size from object_usage where user_id = ? and object_key in')) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...setup.db.objectUsage.values()]
        .filter((usage) => usage.user_id === userId && keys.has(usage.object_key))
        .map(({ object_key, size }) => ({ object_key, size })));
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
        .filter((reservation) => reservation.user_id === userId && protectsUpload(reservation, activeAtValue)
          && keys.has(reservation.object_key))
        .map(({ object_key }) => ({ object_key })));
    }

    if (normalized.startsWith("select object_key from multipart_uploads where user_id = ? and status = 'pending' and object_key in")) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...setup.db.multipartUploads.values()]
        .filter((upload) => upload.user_id === userId && upload.status === 'pending' && keys.has(upload.object_key))
        .map(({ object_key }) => ({ object_key })));
    }

    if (normalized.startsWith('select version, object_key, object_size from manifest_state where user_id = ?')) {
      const state = manifestStates.get(String(values[0]));
      return result(state ? [{ version: state.version, object_key: state.object_key, object_size: state.object_size ?? null }] : []);
    }

    if (normalized.startsWith('select object_key from manifest_state where user_id = ?')) {
      const state = manifestStates.get(String(values[0]));
      return result(state ? [{ object_key: state.object_key }] : []);
    }

    if (normalized.startsWith('update manifest_state set version = version + 1, object_key = ?, object_size = ?')) {
      const [objectKey, objectSize, userIdValue, versionValue, activeUserId] = values;
      const userId = String(userIdValue);
      const state = manifestStates.get(userId);
      const user = setup.db.users.get(userId);
      if (!state || state.version !== Number(versionValue) || !user || userId !== activeUserId
        || user.deletion_started_at !== null || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing')) return result();
      state.version += 1;
      state.object_key = String(objectKey);
      state.object_size = Number(objectSize);
      return result([], 1);
    }

    if (normalized.startsWith('insert or ignore into manifest_state (user_id, version, object_key, object_size) select ?, 1, ?, ? where ? = 0')) {
      const [userIdValue, objectKeyValue, objectSizeValue, baseVersionValue, activeUserId] = values;
      const userId = String(userIdValue);
      const user = setup.db.users.get(userId);
      if (Number(baseVersionValue) !== 0 || !user || userId !== activeUserId || user.deletion_started_at !== null
        || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing') || manifestStates.has(userId)) return result();
      manifestStates.set(userId, {
        user_id: userId,
        version: 1,
        object_key: String(objectKeyValue),
        object_size: Number(objectSizeValue),
      });
      return result([], 1);
    }

    if (normalized.startsWith("update users set bytes_used = max(0, bytes_used + ?) where id = ? and deletion_started_at is null and subscription_status in ('active', 'trialing') and (")) {
      const [deltaValue, userIdValue, baseVersionValue, noRowUserIdValue, versionUserIdValue, versionValue] = values;
      const userId = String(userIdValue);
      const user = setup.db.users.get(userId);
      if (!user || user.deletion_started_at !== null || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing')) return result();
      const state = manifestStates.get(userId);
      const canApply = (Number(baseVersionValue) === 0 && !state && String(noRowUserIdValue) === userId)
        || (state?.version === Number(versionValue) && String(versionUserIdValue) === userId);
      if (!canApply) return result();
      user.bytes_used = Math.max(0, user.bytes_used + Number(deltaValue));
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
      return result(reservation && reservation.id == null ? [{
        reserved_size: reservation.reserved_size,
        created_at: reservation.created_at,
        expires_at: reservation.expires_at,
      }] : []);
    }

    if (normalized.startsWith('delete from upload_reservations') && (normalized.includes('object_key in') || normalized.includes('json_extract(item.value'))) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      const guardUser = setup.db.users.get(String(values[2]));
      const allowInactive = Number(values[3]) === 1;
      if (normalized.includes('deletion_started_at is null') && (!guardUser || guardUser.deletion_started_at !== null
        || (guardUser.subscription_status !== 'active' && guardUser.subscription_status !== 'trialing' && !allowInactive))) {
        return result();
      }
      const generations = normalized.includes('json_extract(item.value');
      const entries = JSON.parse(String(keysJson)) as Array<string | { object_key: string; id: string | null; created_at: string }>;
      let changes = 0;
      for (const [key, reservation] of reservations) {
        const matches = entries.some((entry) => typeof entry === 'string'
          ? !generations && entry === reservation.object_key
          : generations && entry.object_key === reservation.object_key
            && entry.id === (reservation.id ?? null) && entry.created_at === reservation.created_at);
        if (reservation.user_id === userId && matches) {
          reservations.delete(key);
          changes += 1;
        }
      }
      return result([], changes);
    }

    if (normalized.startsWith('select (select count(*) from multipart_uploads') || normalized.startsWith('insert into multipart_uploads')) {
      const isInsert = normalized.startsWith('insert');
      const [uploadId, userId, objectKey, size, partSize, partCount, now, cutoff, quota, maxPending, plan] = isInsert
        ? values
        : [null, values[0], values[1], 0, 0, 0, values[3], values[2]];
      const pending = [...setup.db.multipartUploads.values()].filter((upload) =>
        upload.user_id === userId && upload.status === 'pending' && upload.created_at >= String(cutoff),
      );
      const pendingBytes = pending.reduce((sum, upload) => sum + reservationGrowth(upload.user_id, upload.object_key, upload.size), 0);
      const singlePutBytes = [...reservations.values()].filter((row) =>
        row.user_id === userId && row.object_key !== objectKey
        && (row.expires_at > String(now) || row.put_started_at != null || row.put_at != null),
      ).reduce((sum, row) => sum + reservationGrowth(row.user_id, row.object_key, row.reserved_size), 0);
      const priorSize = committedSize(String(userId), String(objectKey));
      const row = reservations.get(`${userId}\0${objectKey}`);
      const busy = pending.some((upload) => upload.object_key === objectKey)
        || (row !== undefined && protectsUpload(row, now));
      if (!isInsert) return result([{
        pending_count: pending.length, pending_bytes: pendingBytes, single_put_bytes: singlePutBytes,
        prior_size: priorSize, key_busy: Number(busy),
      }]);

      const user = setup.db.users.get(String(userId));
      if (!user || user.deletion_started_at !== null || user.plan !== plan || busy
        || (user.subscription_status !== 'active' && user.subscription_status !== 'trialing')
        || manifestStates.get(String(userId))?.object_key === objectKey
        || user.bytes_used + Math.max(0, Number(size) - priorSize) + pendingBytes + singlePutBytes > Number(quota)
        || pending.length >= Number(maxPending)) return result();
      const id = String(uploadId);
      if (setup.db.multipartUploads.has(id)) throw new Error('UNIQUE constraint failed: multipart_uploads.upload_id');
      setup.db.multipartUploads.set(id, {
        upload_id: id, user_id: String(userId), object_key: String(objectKey), size: Number(size),
        part_size: Number(partSize), part_count: Number(partCount), status: 'pending', created_at: String(now),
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

    return originalExecute(sql, values);
  }) as typeof setup.db.execute;

  return { ...setup, bucket, reservations, manifestStates };
}
