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
}

export interface FakeManifestState {
  user_id: string;
  version: number;
  object_key: string | null;
  object_size?: number | null;
}

export function makeStorageEnv() {
  const setup = makeAuthEnv();
  const reservations = new Map<string, FakeUploadReservation>();
  const manifestStates = new Map<string, FakeManifestState>();
  const originalExecute = setup.db.execute.bind(setup.db);
  setup.db.execute = ((sql: string, values: unknown[]) => {
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const result = (rows: Record<string, unknown>[] = [], changes = 0): ReturnType<typeof setup.db.execute> => ({
      success: true,
      results: rows,
      meta: { changes },
    });

    if (normalized.startsWith('delete from upload_reservations where expires_at <=')) {
      const cutoff = String(values[0]);
      let changes = 0;
      for (const [key, reservation] of reservations) {
        if (reservation.expires_at <= cutoff) {
          reservations.delete(key);
          changes += 1;
        }
      }
      return result([], changes);
    }

    if (normalized.startsWith('with input as (') && normalized.includes('insert into upload_reservations')) {
      const objects = JSON.parse(String(values[0])) as Array<{ objectKey: string; size: number }>;
      const [userIdValue, createdAtValue, expiresAtValue, guardUserIdValue, reservationsUserIdValue,
        activeAtValue, multipartUserIdValue, multipartCutoffValue, quotaValue] = values.slice(1);
      const userId = String(userIdValue);
      const guardUserId = String(guardUserIdValue);
      const reservationsUserId = String(reservationsUserIdValue);
      const multipartUserId = String(multipartUserIdValue);
      const user = setup.db.users.get(guardUserId);
      const canonical = new Map<string, { objectKey: string; size: number }>();
      for (const object of objects) canonical.set(object.objectKey, object);
      const replacing = new Set(canonical.keys());
      const activeSingleBytes = [...reservations.values()]
        .filter((reservation) => reservation.user_id === reservationsUserId
          && reservation.expires_at > String(activeAtValue)
          && !replacing.has(reservation.object_key))
        .reduce((sum, reservation) => sum + reservation.reserved_size, 0);
      const activeMultipart = [...setup.db.multipartUploads.values()].filter((upload) =>
        upload.user_id === multipartUserId && upload.status === 'pending' && upload.created_at >= String(multipartCutoffValue),
      );
      const requestedBytes = [...canonical.values()].reduce((sum, object) => sum + object.size, 0);
      if (!user || user.bytes_used + activeSingleBytes + activeMultipart.reduce((sum, upload) => sum + upload.size, 0)
        + requestedBytes > Number(quotaValue)) return result();

      for (const object of canonical.values()) {
        reservations.set(`${userId}\0${object.objectKey}`, {
          user_id: userId,
          object_key: object.objectKey,
          reserved_size: object.size,
          created_at: String(createdAtValue),
          expires_at: String(expiresAtValue),
        });
      }
      return result([], canonical.size);
    }

    if (normalized.startsWith('insert into upload_reservations (user_id, object_key, reserved_size, created_at, expires_at) select ?, ?, ?, ?, ?')) {
      const [userIdValue, objectKeyValue, reservedSizeValue, createdAtValue, expiresAtValue, uploadIdValue, pendingUserIdValue] = values;
      const userId = String(userIdValue);
      const objectKey = String(objectKeyValue);
      const upload = setup.db.multipartUploads.get(String(uploadIdValue));
      if (!upload || upload.user_id !== String(pendingUserIdValue) || upload.status !== 'pending') return result();
      reservations.set(`${userId}\0${objectKey}`, {
        user_id: userId,
        object_key: objectKey,
        reserved_size: Number(reservedSizeValue),
        created_at: String(createdAtValue),
        expires_at: String(expiresAtValue),
      });
      return result([], 1);
    }

    if (normalized.startsWith('select object_key, reserved_size from upload_reservations')) {
      const [userIdValue, keysJson, activeAtValue] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...reservations.values()]
        .filter((reservation) => reservation.user_id === userId && keys.has(reservation.object_key)
          && reservation.expires_at > String(activeAtValue))
        .map(({ object_key, reserved_size }) => ({ object_key, reserved_size })));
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

    if (normalized.startsWith('select object_key from upload_reservations where user_id = ? and expires_at > ?')) {
      const [userIdValue, activeAtValue, keysJson] = values;
      const userId = String(userIdValue);
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      return result([...reservations.values()]
        .filter((reservation) => reservation.user_id === userId && reservation.expires_at > String(activeAtValue)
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

    if (normalized.startsWith('select reserved_size from upload_reservations where user_id = ? and object_key = ? and expires_at > ?')) {
      const [userIdValue, objectKeyValue, expiresAtValue] = values;
      const reservation = reservations.get(`${String(userIdValue)}\0${String(objectKeyValue)}`);
      return result(reservation && reservation.expires_at > String(expiresAtValue)
        ? [{ reserved_size: reservation.reserved_size }]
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
          && reservation.expires_at <= cutoff)
        .map(({ user_id, object_key, reserved_size, created_at, expires_at }) => ({
          user_id, object_key, reserved_size, created_at, expires_at,
        })));
    }

    if (normalized.startsWith('select reserved_size, created_at, expires_at from upload_reservations where user_id = ? and object_key = ?')) {
      const [userIdValue, objectKeyValue] = values;
      const reservation = reservations.get(`${String(userIdValue)}\0${String(objectKeyValue)}`);
      return result(reservation ? [{
        reserved_size: reservation.reserved_size,
        created_at: reservation.created_at,
        expires_at: reservation.expires_at,
      }] : []);
    }

    if (normalized.startsWith('delete from upload_reservations') && normalized.includes('object_key in')) {
      const [userIdValue, keysJson] = values;
      const userId = String(userIdValue);
      const guardUser = setup.db.users.get(String(values[2]));
      const allowInactive = Number(values[3]) === 1;
      if (normalized.includes('deletion_started_at is null') && (!guardUser || guardUser.deletion_started_at !== null
        || (guardUser.subscription_status !== 'active' && guardUser.subscription_status !== 'trialing' && !allowInactive))) {
        return result();
      }
      const keys = new Set(JSON.parse(String(keysJson)) as string[]);
      let changes = 0;
      for (const [key, reservation] of reservations) {
        if (reservation.user_id === userId && keys.has(reservation.object_key)) {
          reservations.delete(key);
          changes += 1;
        }
      }
      return result([], changes);
    }

    if (normalized.startsWith('select (select count(*) from multipart_uploads where user_id = ? and status =')) {
      const [countUserId, countCutoff, bytesUserId, bytesCutoff, reservationUserId, reservationNow] = values.map(String);
      const pending = [...setup.db.multipartUploads.values()].filter((upload) =>
        upload.user_id === countUserId && upload.status === 'pending' && upload.created_at >= countCutoff,
      );
      const pendingBytes = [...setup.db.multipartUploads.values()]
        .filter((upload) => upload.user_id === bytesUserId && upload.status === 'pending' && upload.created_at >= bytesCutoff)
        .reduce((sum, upload) => sum + upload.size, 0);
      const singlePutBytes = [...reservations.values()]
        .filter((reservation) => reservation.user_id === reservationUserId && reservation.expires_at > reservationNow)
        .reduce((sum, reservation) => sum + reservation.reserved_size, 0);
      return result([{ pending_count: pending.length, pending_bytes: pendingBytes, single_put_bytes: singlePutBytes }]);
    }

    if (normalized.startsWith('insert into multipart_uploads')) {
      const [uploadIdValue, userIdValue, objectKeyValue, sizeValue, partSizeValue, partCountValue, createdAtValue,
        guardUserIdValue, addedSizeValue, multipartUserIdValue, cutoffValue, reservationUserIdValue,
        reservationNowValue, quotaValue, countUserIdValue, countCutoffValue, maxPendingValue] = values;
      const user = setup.db.users.get(String(guardUserIdValue));
      const pending = [...setup.db.multipartUploads.values()].filter((upload) =>
        upload.user_id === String(multipartUserIdValue) && upload.status === 'pending' && upload.created_at >= String(cutoffValue),
      );
      const singlePutBytes = [...reservations.values()]
        .filter((reservation) => reservation.user_id === String(reservationUserIdValue)
          && reservation.expires_at > String(reservationNowValue))
        .reduce((sum, reservation) => sum + reservation.reserved_size, 0);
      const activeCount = [...setup.db.multipartUploads.values()].filter((upload) =>
        upload.user_id === String(countUserIdValue) && upload.status === 'pending' && upload.created_at >= String(countCutoffValue),
      ).length;
      if (!user || user.deletion_started_at !== null || user.bytes_used + Number(addedSizeValue) + pending.reduce((sum, upload) => sum + upload.size, 0)
        + singlePutBytes > Number(quotaValue) || activeCount >= Number(maxPendingValue)) return result();
      const id = String(uploadIdValue);
      if (setup.db.multipartUploads.has(id)) throw new Error('UNIQUE constraint failed: multipart_uploads.upload_id');
      setup.db.multipartUploads.set(id, {
        upload_id: id,
        user_id: String(userIdValue),
        object_key: String(objectKeyValue),
        size: Number(sizeValue),
        part_size: Number(partSizeValue),
        part_count: Number(partCountValue),
        status: 'pending',
        created_at: String(createdAtValue),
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

  return { ...setup, reservations, manifestStates };
}
