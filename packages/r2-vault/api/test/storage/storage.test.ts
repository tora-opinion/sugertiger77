import { describe, expect, it, vi } from 'vitest';
import { SINGLE_PUT_MAX_BYTES } from 'r2-vault-contracts';
import { handleStorage, sweepOrphans } from '../../src/storage/index.js';
import { scheduled } from '../../src/index.js';
import { createAuthHandler } from '../../src/auth/index.js';
import {
  bearer,
  executionContext,
  makeStorageEnv as makeEnv,
  TEST_PLAN_QUOTA_BYTES,
} from './helpers.js';

vi.mock('r2-vault-contracts', () => ({
  MANIFEST_OBJECT_KEY: 'manifest.enc',
  SINGLE_PUT_MAX_BYTES: 5 * 1024 ** 3 - 5 * 1024 ** 2,
  MULTIPART_MAX_OBJECT_BYTES: 10_000 * 90 * 1024 ** 2,
  multipartPartSize: (size: number) => Math.max(4, Math.ceil(size / 100) * 4),
  multipartPartCount: (size: number) => Math.ceil(size / Math.max(4, Math.ceil(size / 100) * 4)),
  PLAN_QUOTA_BYTES: {
    basic: 100 * 1024 ** 3,
    plus: 500 * 1024 ** 3,
    pro: 2 * 1024 ** 4,
  },
  isSubscriptionUsable: (status: string) => status === 'active' || status === 'trialing',
}));

function base64url(text: string): string {
  return btoa(text).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function tokenFor(secret: string, userId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ sub: userId, iat: now, exp: now + 3600 }));
  const input = `${header}.${payload}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  let binary = '';
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return `${input}.${btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
}

async function requestFor(
  setup: ReturnType<typeof makeEnv>,
  userId: string,
  path: string,
  body: unknown,
) {
  const token = await tokenFor(setup.env.JWT_SECRET, userId);
  return handleStorage(new Request(`https://api.example.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(token) },
    body: JSON.stringify(body),
  }), setup.env, executionContext());
}

async function errorJson(response: Response | null): Promise<unknown> {
  return response!.json();
}

describe('storage endpoints', () => {
  it('requires valid auth and returns null for unowned methods and paths', async () => {
    const setup = makeEnv();
    const missingAuth = await handleStorage(new Request('https://api.example.test/v1/storage/download-urls', {
      method: 'POST',
      body: JSON.stringify({ objectKeys: [] }),
    }), setup.env, executionContext());
    expect(missingAuth?.status).toBe(401);
    expect(await errorJson(missingAuth)).toEqual({ error: { code: 'unauthorized', message: 'unauthorized' } });
    expect(await handleStorage(new Request('https://api.example.test/v1/storage/commit'), setup.env, executionContext())).toBeNull();
    expect(await handleStorage(new Request('https://api.example.test/v1/storage/other', { method: 'POST' }), setup.env, executionContext())).toBeNull();
  });

  it('creates properly scoped 15-minute PUT URLs after subscription and quota checks', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan: 'basic', subscription_status: 'active', bytes_used: 100 });
    const before = Date.now();
    const response = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'abc_DEF-9.enc', size: 123 }],
    });
    expect(response?.status).toBe(200);
    const body = await response!.json() as { urls: Array<{ objectKey: string; url: string; expiresAt: string }> };
    expect(body.urls).toHaveLength(1);
    expect(body.urls[0].objectKey).toBe('abc_DEF-9.enc');
    const url = new URL(body.urls[0].url);
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe('abc123def456.r2.cloudflarestorage.com');
    expect(url.pathname).toBe(`/test-vault/u/${user.id}/abc_DEF-9.enc`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(new Date(body.urls[0].expiresAt).getTime()).toBeGreaterThanOrEqual(before + 899_000);
    expect(new Date(body.urls[0].expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + 901_000);
    expect(setup.db.users.has(user.id)).toBe(true);
  });

  it('allows scoped GET URLs when inactive and rejects cross-tenant key syntax', async () => {
    const setup = makeEnv();
    const inactive = setup.db.addUser({ subscription_status: 'canceled' });
    const other = setup.db.addUser({ email: 'other@example.test' });
    const manifestKey = 'manifest-abcdefghijklmnop.enc';
    setup.manifestStates.set(inactive.id, { user_id: inactive.id, version: 3, object_key: manifestKey });
    setup.bucket.objects.set(`u/${inactive.id}/${manifestKey}`, { size: 123 });
    const response = await requestFor(setup, inactive.id, '/v1/storage/download-urls', { objectKeys: ['same_key', 'manifest.enc'] });
    expect(response?.status).toBe(200);
    const body = await response!.json() as { urls: Array<{ objectKey: string; url: string }>; manifestVersion: number };
    expect(body.manifestVersion).toBe(3);
    expect(body.urls.map(({ objectKey }) => objectKey)).toEqual(['same_key', 'manifest.enc']);
    expect(body.urls.map((item) => new URL(item.url).pathname)).toEqual([
      `/test-vault/u/${inactive.id}/same_key`,
      `/test-vault/u/${inactive.id}/${manifestKey}`,
    ]);
    expect(body.urls.every((item) => new URL(item.url).searchParams.get('X-Amz-Expires') === '900')).toBe(true);

    for (const invalid of ['../secret', 'folder/key', '', '.enc', 'x'.repeat(129)]) {
      const rejected = await requestFor(setup, inactive.id, '/v1/storage/download-urls', { objectKeys: [invalid] });
      expect(rejected?.status, invalid).toBe(400);
      expect(await errorJson(rejected)).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect(other.id).not.toBe(inactive.id);
  });

  it('returns manifestVersion 0 and omits a manifest alias when no current object exists', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const response = await requestFor(setup, user.id, '/v1/storage/download-urls', {
      objectKeys: ['manifest.enc', 'ordinary.enc'],
    });
    expect(await response!.json()).toEqual({
      urls: [{
        objectKey: 'ordinary.enc',
        url: expect.stringContaining(`/u/${user.id}/ordinary.enc`),
        expiresAt: expect.any(String),
      }],
      manifestVersion: 0,
    });
  });

  it('rejects manifest aliases and the active manifest as PUT keys, with a five-minute staging URL', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const activeKey = 'manifest-abcdefghijklmnop.enc';
    setup.manifestStates.set(user.id, { user_id: user.id, version: 1, object_key: activeKey });
    const rejected = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'manifest.enc', size: 8 }],
    });
    expect(rejected?.status).toBe(400);
    const activeManifest = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: activeKey, size: 8 }],
    });
    expect(activeManifest?.status).toBe(400);

    const stagingKey = 'manifest-qrstuvwxyzABCDEF.enc';
    const allowed = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: stagingKey, size: 8 }],
    });
    expect(allowed?.status).toBe(200);
    const body = await allowed!.json() as { urls: Array<{ url: string; expiresAt: string }> };
    expect(new URL(body.urls[0]!.url).searchParams.get('X-Amz-Expires')).toBe('300');
    expect(Date.parse(body.urls[0]!.expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
    expect(setup.reservations.get(`${user.id}\0${stagingKey}`)?.reserved_size).toBe(8);
  });

  it('rejects inactive uploads, quota excess, oversized objects, and batches over 500', async () => {
    const setup = makeEnv();
    const inactive = setup.db.addUser({ subscription_status: 'past_due' });
    const inactiveResponse = await requestFor(setup, inactive.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'one', size: 1 }],
    });
    expect(inactiveResponse?.status).toBe(402);
    expect(await errorJson(inactiveResponse)).toMatchObject({ error: { code: 'subscription_inactive' } });

    const overQuota = setup.db.addUser({ plan: 'basic', subscription_status: 'active', bytes_used: TEST_PLAN_QUOTA_BYTES.basic });
    const quotaResponse = await requestFor(setup, overQuota.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'one', size: 1 }],
    });
    expect(quotaResponse?.status).toBe(413);
    expect(await errorJson(quotaResponse)).toMatchObject({ error: { code: 'quota_exceeded' } });

    const underQuota = setup.db.addUser({ plan: 'pro', subscription_status: 'active' });
    const tooBig = await requestFor(setup, underQuota.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'huge', size: SINGLE_PUT_MAX_BYTES + 1 }],
    });
    expect(tooBig?.status).toBe(400);
    expect(await errorJson(tooBig)).toMatchObject({ error: { code: 'invalid_request' } });
    const tooMany = await requestFor(setup, underQuota.id, '/v1/storage/upload-urls', {
      objects: Array.from({ length: 501 }, (_, index) => ({ objectKey: `k${index}`, size: 0 })),
    });
    expect(tooMany?.status).toBe(400);

    const noPlan = setup.db.addUser({ plan: null, subscription_status: 'active' });
    const noPlanUpload = await requestFor(setup, noPlan.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'zero', size: 0 }],
    });
    expect(noPlanUpload?.status).toBe(400);
    const noPlanNonzero = await requestFor(setup, noPlan.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'nonzero', size: 1 }],
    });
    expect(noPlanNonzero?.status).toBe(413);
  });

  it('rejects zero-size single PUT reservations', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const response = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'empty.enc', size: 0 }],
    });
    expect(response?.status).toBe(400);
    expect(await errorJson(response)).toMatchObject({ error: { code: 'invalid_request' } });
    expect(setup.reservations.size).toBe(0);
  });

  it('overwrites reservations by key and excludes expired reservations without deleting unrelated rows', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const first = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'same.enc', size: 3 }],
    });
    expect(first?.status).toBe(200);
    const second = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'same.enc', size: 5 }],
    });
    expect(second?.status).toBe(200);
    expect([...setup.reservations.values()].filter((row) => row.user_id === user.id)).toHaveLength(1);
    const overwritten = setup.reservations.get(`${user.id}\0same.enc`)!;
    expect(overwritten.reserved_size).toBe(5);
    expect(Date.parse(overwritten.expires_at) - Date.parse(overwritten.created_at)).toBe(60 * 60 * 1000);

    setup.reservations.get(`${user.id}\0same.enc`)!.expires_at = new Date(Date.now() - 1).toISOString();
    setup.reservations.set(`${user.id}\0stale.enc`, {
      user_id: user.id,
      object_key: 'stale.enc',
      reserved_size: 99,
      created_at: new Date(Date.now() - 3_600_000).toISOString(),
      expires_at: new Date(Date.now() - 1).toISOString(),
    });
    const other = setup.db.addUser({ email: 'expired-reservation@example.test' });
    setup.reservations.set(`${other.id}\0other-stale.enc`, {
      user_id: other.id,
      object_key: 'other-stale.enc',
      reserved_size: 99,
      created_at: new Date(Date.now() - 3_600_000).toISOString(),
      expires_at: new Date(Date.now() - 1).toISOString(),
    });
    user.bytes_used = TEST_PLAN_QUOTA_BYTES.basic - 1;
    const afterExpiry = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'new.enc', size: 1 }],
    });
    expect(afterExpiry?.status).toBe(200);
    expect(setup.reservations.get(`${user.id}\0same.enc`)?.reserved_size).toBe(5);
    expect(setup.reservations.has(`${user.id}\0stale.enc`)).toBe(true);
    expect(setup.reservations.has(`${other.id}\0other-stale.enc`)).toBe(true);
    expect(setup.reservations.get(`${user.id}\0new.enc`)?.reserved_size).toBe(1);

    const commit = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [], deleted: [] });
    expect(commit?.status).toBe(200);
    expect(setup.reservations.has(`${user.id}\0same.enc`)).toBe(true);
    expect(setup.reservations.has(`${user.id}\0stale.enc`)).toBe(true);
    expect(setup.reservations.has(`${other.id}\0other-stale.enc`)).toBe(true);
  });

  it('deletes an expired oversized object before replacing its reservation, with duplicate keys canonicalized', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'launder.enc';
    const r2Key = `u/${user.id}/${objectKey}`;
    const expired = {
      user_id: user.id,
      object_key: objectKey,
      reserved_size: 4,
      created_at: new Date(Date.now() - 3_600_000).toISOString(),
      expires_at: new Date(Date.now() - 1).toISOString(),
    };
    setup.reservations.set(`${user.id}\0${objectKey}`, expired);
    setup.bucket.objects.set(r2Key, { size: 5 });

    const originalDelete = setup.bucket.delete.bind(setup.bucket);
    let reservationAtDelete: typeof expired | undefined;
    setup.bucket.delete = async (keys: string | string[]) => {
      reservationAtDelete = { ...setup.reservations.get(`${user.id}\0${objectKey}`)! };
      await originalDelete(keys);
    };

    const response = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey, size: 3 }, { objectKey, size: 2 }],
    });

    expect(response?.status).toBe(200);
    expect(setup.bucket.heads).toEqual([r2Key]);
    expect(setup.bucket.deletes).toEqual([r2Key]);
    expect(reservationAtDelete).toEqual(expired);
    expect(setup.bucket.objects.has(r2Key)).toBe(false);
    expect(setup.reservations.get(`${user.id}\0${objectKey}`)?.reserved_size).toBe(2);
  });

  it('collects uncommitted objects after grace even when they fit their expired reservation', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const expiredAt = new Date(Date.now() - 1000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    for (const [objectKey, reservedSize] of [['too-large.enc', 4], ['within.enc', 6], ['missing.enc', 4], ['raced.enc', 4]] as const) {
      setup.reservations.set(`${user.id}\0${objectKey}`, {
        user_id: user.id,
        object_key: objectKey,
        reserved_size: reservedSize,
        created_at: expiredAt,
        expires_at: expiredAt,
      });
    }
    setup.reservations.set(`${user.id}\0future.enc`, {
      user_id: user.id,
      object_key: 'future.enc',
      reserved_size: 10,
      created_at: new Date().toISOString(),
      expires_at: future,
    });
    const oldUploaded = new Date(Date.now() - 3 * 60 * 60 * 1000);
    setup.bucket.objects.set(`u/${user.id}/too-large.enc`, { size: 5, uploaded: oldUploaded });
    setup.bucket.objects.set(`u/${user.id}/within.enc`, { size: 5, uploaded: oldUploaded });
    setup.bucket.objects.set(`u/${user.id}/raced.enc`, { size: 5, uploaded: oldUploaded });

    const originalExecute = setup.db.execute.bind(setup.db);
    let reReserved = false;
    setup.db.execute = (sql, values) => {
      const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (
        !reReserved && normalized.startsWith('select object_key from upload_reservations where user_id = ? and expires_at > ?') &&
        String(values[2]).includes('raced.enc')
      ) {
        reReserved = true;
        setup.reservations.set(`${user.id}\0raced.enc`, {
          user_id: user.id,
          object_key: 'raced.enc',
          reserved_size: 10,
          created_at: new Date().toISOString(),
          expires_at: future,
        });
      }
      return originalExecute(sql, values);
    };

    await sweepOrphans(setup.env, new Date());

    expect(setup.bucket.deletes).toContain(`u/${user.id}/too-large.enc`);
    expect(setup.bucket.deletes).toContain(`u/${user.id}/within.enc`);
    expect(setup.bucket.objects.has(`u/${user.id}/too-large.enc`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/within.enc`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/raced.enc`)).toBe(true);
    expect(setup.reservations.has(`${user.id}\0too-large.enc`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0within.enc`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0missing.enc`)).toBe(false);
    expect(setup.reservations.get(`${user.id}\0raced.enc`)?.reserved_size).toBe(10);
    expect(setup.reservations.has(`${user.id}\0future.enc`)).toBe(true);
  });

  it('protects finalized objects, pending multipart keys, and the current manifest during orphan collection', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const oldUploaded = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const finalizedKey = 'finalized.enc';
    const multipartKey = 'multipart-pending.enc';
    const manifestKey = 'manifest-abcdefghijklmnop.enc';
    for (const key of [finalizedKey, multipartKey, manifestKey, 'uncommitted.enc']) {
      setup.bucket.objects.set(`u/${user.id}/${key}`, { size: 4, uploaded: oldUploaded });
    }
    setup.db.objectUsage.set(`${user.id}\0${finalizedKey}`, {
      user_id: user.id, object_key: finalizedKey, size: 4, updated_at: new Date().toISOString(),
    });
    setup.db.multipartUploads.set('pending-lifecycle-upload', {
      upload_id: 'pending-lifecycle-upload',
      user_id: user.id,
      object_key: multipartKey,
      size: 4,
      part_size: 4,
      part_count: 1,
      status: 'pending',
      created_at: new Date().toISOString(),
    });
    const staleMultipart = await setup.bucket.createMultipartUpload(`u/${user.id}/stale-multipart.enc`);
    setup.db.multipartUploads.set(staleMultipart.uploadId, {
      upload_id: staleMultipart.uploadId,
      user_id: user.id,
      object_key: 'stale-multipart.enc',
      size: 4,
      part_size: 4,
      part_count: 1,
      status: 'pending',
      created_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    });
    setup.manifestStates.set(user.id, {
      user_id: user.id, version: 2, object_key: manifestKey, object_size: 4,
    });

    await sweepOrphans(setup.env, new Date());

    expect(setup.bucket.objects.has(`u/${user.id}/${finalizedKey}`)).toBe(true);
    expect(setup.bucket.objects.has(`u/${user.id}/${multipartKey}`)).toBe(true);
    expect(setup.bucket.objects.has(`u/${user.id}/${manifestKey}`)).toBe(true);
    expect(setup.bucket.objects.has(`u/${user.id}/uncommitted.enc`)).toBe(false);
    expect(setup.bucket.abortedUploadIds).toContain(staleMultipart.uploadId);
    expect(setup.db.multipartUploads.has(staleMultipart.uploadId)).toBe(false);
  });

  it('collects stale objects under a user prefix after that user row has been deleted', async () => {
    const setup = makeEnv();
    const deletedUserId = crypto.randomUUID();
    const otherDeletedUserId = crypto.randomUUID();
    const oldUploaded = new Date(Date.now() - 3 * 60 * 60 * 1000);
    setup.bucket.objects.set(`u/${deletedUserId}/late-write.enc`, { size: 9, uploaded: oldUploaded });
    setup.bucket.objects.set(`u/${deletedUserId}/recent-write.enc`, { size: 9, uploaded: new Date() });
    setup.bucket.objects.set(`u/${otherDeletedUserId}/stale.enc`, { size: 9, uploaded: oldUploaded });

    await sweepOrphans(setup.env, new Date());

    expect(setup.bucket.objects.has(`u/${deletedUserId}/late-write.enc`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${deletedUserId}/recent-write.enc`)).toBe(true);
    expect(setup.bucket.objects.has(`u/${otherDeletedUserId}/stale.enc`)).toBe(false);
  });

  it('limits scheduled sweeps to 200 users and resumes the next page on the next run', async () => {
    const setup = makeEnv();
    const users = Array.from({ length: 201 }, (_, index) => setup.db.addUser({
      id: `${String(index).padStart(3, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`,
      email: `sweep-${index}@example.test`,
    }));
    const oldUploaded = new Date(Date.now() - 3 * 60 * 60 * 1000);
    for (const user of users) setup.bucket.objects.set(`u/${user.id}/old.enc`, { size: 1, uploaded: oldUploaded });
    const orderedIds = users.map(({ id }) => id).sort();
    const controller = { scheduledTime: Date.now() } as ScheduledController;

    await scheduled(controller, setup.env, executionContext());
    const remainingAfterFirstRun = users.filter(({ id }) => setup.bucket.objects.has(`u/${id}/old.enc`));
    expect(remainingAfterFirstRun.map(({ id }) => id)).toEqual([orderedIds[200]]);
    expect(setup.db.lifecycleSweepState.user_cursor).toBe(orderedIds[199]);

    await scheduled(controller, setup.env, executionContext());
    expect(users.some(({ id }) => setup.bucket.objects.has(`u/${id}/old.enc`))).toBe(false);
    expect(setup.db.lifecycleSweepState.user_cursor).toBeNull();
  });

  it('caps download batches at 500', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const response = await requestFor(setup, user.id, '/v1/storage/download-urls', {
      objectKeys: Array.from({ length: 501 }, (_, index) => `key${index}`),
    });
    expect(response?.status).toBe(400);
    expect(await errorJson(response)).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('applies a first manifest commit at base version 0 using the reserved R2 size', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 0 });
    const stagingKey = 'manifest-abcdefghijklmnop.enc';
    const reservation = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: stagingKey, size: 12 }],
    });
    expect(reservation?.status).toBe(200);
    setup.bucket.objects.set(`u/${user.id}/${stagingKey}`, { size: 9 });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey, baseVersion: 0 },
    });

    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      usage: { bytesUsed: 9, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic },
      manifest: { status: 'applied', version: 1 },
    });
    expect(setup.manifestStates.get(user.id)).toEqual({ user_id: user.id, version: 1, object_key: stagingKey, object_size: 9 });
    expect(setup.db.objectUsage.has(`${user.id}\0${stagingKey}`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0${stagingKey}`)).toBe(false);
    const reuseActiveKey = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: stagingKey, size: 9 }],
    });
    expect(reuseActiveKey?.status).toBe(400);
  });

  it('replaces the previous manifest, deletes its R2 object, and adjusts usage by HEAD sizes', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 17 });
    const previousKey = 'manifest-abcdefghijklmnop.enc';
    const stagingKey = 'manifest-qrstuvwxyzABCDEF.enc';
    setup.manifestStates.set(user.id, { user_id: user.id, version: 4, object_key: previousKey });
    setup.bucket.objects.set(`u/${user.id}/${previousKey}`, { size: 17 });
    setup.bucket.objects.set(`u/${user.id}/${stagingKey}`, { size: 21 });
    setup.reservations.set(`${user.id}\0${stagingKey}`, {
      user_id: user.id,
      object_key: stagingKey,
      reserved_size: 25,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey, baseVersion: 4 },
    });

    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      usage: { bytesUsed: 21, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic },
      manifest: { status: 'applied', version: 5 },
    });
    expect(setup.bucket.deletes).toContain(`u/${user.id}/${previousKey}`);
    expect(setup.bucket.objects.has(`u/${user.id}/${previousKey}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${stagingKey}`)).toBe(true);
    expect(user.bytes_used).toBe(21);
    expect(setup.db.objectUsage.has(`${user.id}\0${stagingKey}`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0${stagingKey}`)).toBe(false);
  });

  it('uses the recorded manifest size when the prior R2 object is already missing', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 17 });
    const previousKey = 'manifest-abcdefghijklmnop.enc';
    const stagingKey = 'manifest-qrstuvwxyzABCDEF.enc';
    setup.manifestStates.set(user.id, {
      user_id: user.id, version: 4, object_key: previousKey, object_size: 17,
    });
    setup.bucket.objects.set(`u/${user.id}/${stagingKey}`, { size: 21 });
    setup.reservations.set(`${user.id}\0${stagingKey}`, {
      user_id: user.id,
      object_key: stagingKey,
      reserved_size: 25,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey, baseVersion: 4 },
    });

    expect(response?.status).toBe(200);
    expect((await response!.json() as { usage: { bytesUsed: number } }).usage.bytesUsed).toBe(21);
    expect(user.bytes_used).toBe(21);
  });

  it('leaves a failed old-manifest delete for the orphan sweep to collect', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 5 });
    const previousKey = 'manifest-abcdefghijklmnop.enc';
    const stagingKey = 'manifest-qrstuvwxyzABCDEF.enc';
    const oldUploaded = new Date(Date.now() - 3 * 60 * 60 * 1000);
    setup.manifestStates.set(user.id, {
      user_id: user.id, version: 1, object_key: previousKey, object_size: 5,
    });
    setup.bucket.objects.set(`u/${user.id}/${previousKey}`, { size: 5, uploaded: oldUploaded });
    setup.bucket.objects.set(`u/${user.id}/${stagingKey}`, { size: 7 });
    setup.reservations.set(`${user.id}\0${stagingKey}`, {
      user_id: user.id,
      object_key: stagingKey,
      reserved_size: 7,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const originalDelete = setup.bucket.delete.bind(setup.bucket);
    let failOldDeleteOnce = true;
    setup.bucket.delete = async (keys) => {
      const requested = typeof keys === 'string' ? [keys] : keys;
      if (failOldDeleteOnce && requested.includes(`u/${user.id}/${previousKey}`)) {
        failOldDeleteOnce = false;
        throw new Error('simulated old manifest delete failure');
      }
      await originalDelete(keys);
    };

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey, baseVersion: 1 },
    });
    expect(response?.status).toBe(200);
    expect(setup.bucket.objects.has(`u/${user.id}/${previousKey}`)).toBe(true);

    await sweepOrphans(setup.env, new Date());
    expect(setup.bucket.objects.has(`u/${user.id}/${previousKey}`)).toBe(false);
  });

  it('serializes concurrent manifest commits and still processes other uploads and deletions', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 9 });
    const stageA = 'manifest-abcdefghijklmnop.enc';
    const stageB = 'manifest-qrstuvwxyzABCDEF.enc';
    const oldDataKey = 'old-data.enc';
    setup.db.objectUsage.set(`${user.id}\0${oldDataKey}`, {
      user_id: user.id,
      object_key: oldDataKey,
      size: 9,
      updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(`u/${user.id}/${oldDataKey}`, { size: 9 });
    setup.bucket.objects.set(`u/${user.id}/${stageA}`, { size: 5 });
    setup.bucket.objects.set(`u/${user.id}/${stageB}`, { size: 7 });
    setup.bucket.objects.set(`u/${user.id}/data-a.enc`, { size: 3 });
    setup.bucket.objects.set(`u/${user.id}/data-b.enc`, { size: 4 });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    for (const [objectKey, size] of [[stageA, 5], [stageB, 7], ['data-a.enc', 3], ['data-b.enc', 4]] as const) {
      setup.reservations.set(`${user.id}\0${objectKey}`, {
        user_id: user.id,
        object_key: objectKey,
        reserved_size: size,
        created_at: new Date().toISOString(),
        expires_at: expiresAt,
      });
    }

    const [responseA, responseB] = await Promise.all([
      requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: ['data-a.enc'], deleted: [oldDataKey], manifest: { stagingKey: stageA, baseVersion: 0 },
      }),
      requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: ['data-b.enc'], deleted: [], manifest: { stagingKey: stageB, baseVersion: 0 },
      }),
    ]);
    const bodyA = await responseA!.json() as { usage: { bytesUsed: number }; manifest: { status: string; version: number } };
    const bodyB = await responseB!.json() as { usage: { bytesUsed: number }; manifest: { status: string; version: number } };
    const outcomes = [bodyA.manifest.status, bodyB.manifest.status].sort();
    expect(responseA?.status).toBe(200);
    expect(responseB?.status).toBe(200);
    expect(outcomes).toEqual(['applied', 'conflict']);
    expect([bodyA.manifest.version, bodyB.manifest.version].sort((a, b) => a - b)).toEqual([1, 1]);
    expect(setup.manifestStates.get(user.id)?.version).toBe(1);
    expect([stageA, stageB].filter((key) => setup.bucket.objects.has(`u/${user.id}/${key}`))).toHaveLength(1);
    expect([stageA, stageB].filter((key) => setup.bucket.deletes.includes(`u/${user.id}/${key}`))).toHaveLength(1);
    expect(user.bytes_used).toBe(3 + 4 + (setup.manifestStates.get(user.id)?.object_key === stageA ? 5 : 7));
    expect(setup.bucket.objects.has(`u/${user.id}/${oldDataKey}`)).toBe(false);
    expect(setup.db.objectUsage.has(`${user.id}\0data-a.enc`)).toBe(true);
    expect(setup.db.objectUsage.has(`${user.id}\0data-b.enc`)).toBe(true);
    expect(setup.db.objectUsage.has(`${user.id}\0${stageA}`)).toBe(false);
    expect(setup.db.objectUsage.has(`${user.id}\0${stageB}`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0${stageA}`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0${stageB}`)).toBe(false);
  });

  it('rejects manifest aliases or staging keys in uploaded and preserves manifest fields on 413', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.basic - 1 });
    const stagingKey = 'manifest-abcdefghijklmnop.enc';
    for (const key of ['manifest.enc', stagingKey]) {
      const invalid = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [key], deleted: [] });
      expect(invalid?.status).toBe(400);
    }

    const rejectedKey = 'too-large.enc';
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    setup.bucket.objects.set(`u/${user.id}/${stagingKey}`, { size: 5 });
    setup.bucket.objects.set(`u/${user.id}/${rejectedKey}`, { size: 2 });
    setup.reservations.set(`${user.id}\0${stagingKey}`, {
      user_id: user.id, object_key: stagingKey, reserved_size: 5,
      created_at: new Date().toISOString(), expires_at: expiresAt,
    });
    setup.reservations.set(`${user.id}\0${rejectedKey}`, {
      user_id: user.id, object_key: rejectedKey, reserved_size: 1,
      created_at: new Date().toISOString(), expires_at: expiresAt,
    });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [rejectedKey], deleted: [], manifest: { stagingKey, baseVersion: 0 },
    });
    expect(response?.status).toBe(413);
    expect(await response!.json()).toMatchObject({
      error: { code: 'quota_exceeded' },
      rejectedObjectKeys: [rejectedKey],
      usage: { bytesUsed: TEST_PLAN_QUOTA_BYTES.basic + 4, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic },
      manifest: { status: 'applied', version: 1 },
    });
    expect(setup.bucket.objects.has(`u/${user.id}/${rejectedKey}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${stagingKey}`)).toBe(true);
    expect(setup.reservations.has(`${user.id}\0${stagingKey}`)).toBe(false);
  });

  it('protects active and committing manifest keys while allowing stale staging deletion', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const activeKey = 'manifest-abcdefghijklmnop.enc';
    const staleKey = 'manifest-qrstuvwxyzABCDEF.enc';
    const stagedKey = 'manifest-zzzzzzzzzzzzzzzz.enc';
    setup.manifestStates.set(user.id, { user_id: user.id, version: 1, object_key: activeKey });
    setup.bucket.objects.set(`u/${user.id}/${activeKey}`, { size: 11 });
    setup.bucket.objects.set(`u/${user.id}/${staleKey}`, { size: 7 });
    setup.bucket.objects.set(`u/${user.id}/${stagedKey}`, { size: 5 });
    setup.reservations.set(`${user.id}\0${stagedKey}`, {
      user_id: user.id,
      object_key: stagedKey,
      reserved_size: 5,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });

    const deleteActive = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [activeKey],
    });
    expect(deleteActive?.status).toBe(400);
    expect(setup.bucket.objects.has(`u/${user.id}/${activeKey}`)).toBe(true);

    const deleteSameCommit = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [stagedKey], manifest: { stagingKey: stagedKey, baseVersion: 1 },
    });
    expect(deleteSameCommit?.status).toBe(400);
    expect(setup.bucket.objects.has(`u/${user.id}/${stagedKey}`)).toBe(true);

    const deleteStale = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [staleKey],
    });
    expect(deleteStale?.status).toBe(200);
    expect(setup.bucket.objects.has(`u/${user.id}/${staleKey}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${activeKey}`)).toBe(true);
  });

  it('deletes the manifest object and state during account deletion', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const activeManifest = 'manifest-abcdefghijklmnop.enc';
    setup.manifestStates.set(user.id, { user_id: user.id, version: 2, object_key: activeManifest });
    setup.bucket.objects.set(`u/${user.id}/${activeManifest}`, { size: 11 });
    setup.bucket.objects.set(`u/${user.id}/data.enc`, { size: 5 });
    setup.reservations.set(`${user.id}\0pending.enc`, {
      user_id: user.id,
      object_key: 'pending.enc',
      reserved_size: 5,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const token = await tokenFor(setup.env.JWT_SECRET, user.id);
    const auth = createAuthHandler({ cancelStripeSubscriptions: async () => undefined });
    const response = await auth(new Request('https://api.example.test/v1/account', {
      method: 'DELETE',
      headers: bearer(token),
    }), setup.env, executionContext());

    expect(response?.status).toBe(204);
    expect(setup.bucket.objects.has(`u/${user.id}/${activeManifest}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/data.enc`)).toBe(false);
    expect(setup.manifestStates.has(user.id)).toBe(false);
    expect([...setup.reservations.values()].some(({ user_id }) => user_id === user.id)).toBe(false);
    expect(setup.db.users.has(user.id)).toBe(false);
  });

  it('blocks URL issuance during account deletion and after the user row is removed', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const token = await tokenFor(setup.env.JWT_SECRET, user.id);
    let duringDeletionStatus = 0;
    const auth = createAuthHandler({
      cancelStripeSubscriptions: async () => {
        expect(user.deletion_started_at).not.toBeNull();
        const duringDeletion = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
          objects: [{ objectKey: 'during-deletion.enc', size: 1 }],
        });
        duringDeletionStatus = duringDeletion?.status ?? 0;
      },
    });

    const deletion = await auth(new Request('https://api.example.test/v1/account', {
      method: 'DELETE',
      headers: bearer(token),
    }), setup.env, executionContext());
    const afterDeletion = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'after-deletion.enc', size: 1 }],
    });

    expect(deletion?.status).toBe(204);
    expect(duringDeletionStatus).toBe(410);
    expect(afterDeletion?.status).toBe(410);
    expect(setup.reservations.has(`${user.id}\0during-deletion.enc`)).toBe(false);
  });

  it('commits actual HEAD sizes, deduplicates keys, and applies overwrite deltas', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 0 });
    const ownKey = `u/${user.id}/file.enc`;
    const other = setup.db.addUser({ email: 'tenant@example.test' });
    setup.bucket.objects.set(ownKey, { size: 120 });
    setup.bucket.objects.set(`u/${other.id}/file.enc`, { size: 999 });
    const firstReservation = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'file.enc', size: 120 }],
    });
    expect(firstReservation?.status).toBe(200);
    setup.reservations.set(`${user.id}\0expired-unrelated.enc`, {
      user_id: user.id,
      object_key: 'expired-unrelated.enc',
      reserved_size: 100,
      created_at: new Date(Date.now() - 3_600_000).toISOString(),
      expires_at: new Date(Date.now() - 1).toISOString(),
    });

    const first = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['file.enc', 'file.enc'],
      deleted: [],
    });
    expect(first?.status).toBe(200);
    expect(await first!.json()).toEqual({ usage: { bytesUsed: 120, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic } });
    expect(setup.bucket.heads).toEqual([ownKey]);
    expect(setup.db.objectUsage.get(`${user.id}\0file.enc`)?.size).toBe(120);
    expect(setup.reservations.has(`${user.id}\0expired-unrelated.enc`)).toBe(true);

    setup.bucket.objects.set(ownKey, { size: 150 });
    const overwriteReservation = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'file.enc', size: 150 }],
    });
    expect(overwriteReservation?.status).toBe(200);
    const overwrite = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['file.enc'],
      deleted: [],
    });
    expect(overwrite?.status).toBe(200);
    expect(await overwrite!.json()).toEqual({ usage: { bytesUsed: 150, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic } });
    expect(setup.db.objectUsage.get(`${user.id}\0file.enc`)?.size).toBe(150);
    expect(setup.bucket.objects.get(`u/${other.id}/file.enc`)?.size).toBe(999);
  });

  it('keeps a finalized object when the client retries after losing the commit response', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'lost-response.enc';
    await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey, size: 12 }],
    });
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 12 });

    // The first response is deliberately ignored to model the network dropping it.
    await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
    const retry = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });

    expect(retry?.status).toBe(200);
    expect(user.bytes_used).toBe(12);
    expect(setup.bucket.objects.has(`u/${user.id}/${objectKey}`)).toBe(true);
    expect(setup.db.objectUsage.get(`${user.id}\0${objectKey}`)?.size).toBe(12);
  });

  it('accepts a second device recommitting the same path after the first device finalized it', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'shared-path.enc';
    await requestFor(setup, user.id, '/v1/storage/upload-urls', { objects: [{ objectKey, size: 6 }] });
    await requestFor(setup, user.id, '/v1/storage/upload-urls', { objects: [{ objectKey, size: 9 }] });
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 7 });

    const firstDevice = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 8 });
    const secondDevice = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });

    expect(firstDevice?.status).toBe(200);
    expect(secondDevice?.status).toBe(200);
    expect(user.bytes_used).toBe(8);
    expect(setup.bucket.objects.has(`u/${user.id}/${objectKey}`)).toBe(true);
  });

  it('removes a finalized recommit and its recorded usage when the new size exceeds quota', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.basic - 1 });
    const objectKey = 'finalized-overflow.enc';
    setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
      user_id: user.id,
      object_key: objectKey,
      size: 2,
      updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 5 });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });

    expect(response?.status).toBe(413);
    expect(await response!.json()).toMatchObject({ rejectedObjectKeys: [objectKey] });
    expect(setup.bucket.objects.has(`u/${user.id}/${objectKey}`)).toBe(false);
    expect(setup.db.objectUsage.has(`${user.id}\0${objectKey}`)).toBe(false);
    expect(user.bytes_used).toBe(TEST_PLAN_QUOTA_BYTES.basic - 3);
  });

  it('allows finalized recommit cleanup after subscription expiry but blocks a new commit', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ subscription_status: 'canceled', bytes_used: 4 });
    const finalizedKey = 'already-finalized.enc';
    setup.db.objectUsage.set(`${user.id}\0${finalizedKey}`, {
      user_id: user.id, object_key: finalizedKey, size: 4, updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(`u/${user.id}/${finalizedKey}`, { size: 4 });
    const recommit = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [finalizedKey], deleted: [] });
    expect(recommit?.status).toBe(200);

    user.subscription_status = 'active';
    await requestFor(setup, user.id, '/v1/storage/upload-urls', { objects: [{ objectKey: 'new-key.enc', size: 1 }] });
    user.subscription_status = 'canceled';
    setup.bucket.objects.set(`u/${user.id}/new-key.enc`, { size: 1 });
    const newCommit = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: ['new-key.enc'], deleted: [] });
    expect(newCommit?.status).toBe(402);
    expect(setup.bucket.objects.has(`u/${user.id}/new-key.enc`)).toBe(true);
  });

  it('finalizes D1 deletion even when deleting the corresponding R2 object fails', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 10 });
    const objectKey = 'delete-after-d1.enc';
    setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
      user_id: user.id, object_key: objectKey, size: 10, updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 10 });
    setup.bucket.delete = async () => {
      expect(setup.db.objectUsage.has(`${user.id}\0${objectKey}`)).toBe(false);
      throw new Error('simulated R2 delete failure');
    };

    const response = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [], deleted: [objectKey] });

    expect(response?.status).toBe(200);
    expect(user.bytes_used).toBe(0);
    expect(setup.db.objectUsage.has(`${user.id}\0${objectKey}`)).toBe(false);
  });

  it('deletes and rejects objects larger than their reservation or without a reservation', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const oversizedKey = `u/${user.id}/oversized.enc`;
    setup.bucket.objects.set(oversizedKey, { size: 5 });
    const reserve = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'oversized.enc', size: 4 }],
    });
    expect(reserve?.status).toBe(200);
    const oversized = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['oversized.enc'], deleted: [],
    });
    expect(oversized?.status).toBe(413);
    expect(await oversized!.json()).toMatchObject({
      error: { code: 'quota_exceeded' },
      rejectedObjectKeys: ['oversized.enc'],
      usage: { bytesUsed: 0, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic },
    });
    expect(setup.bucket.objects.has(oversizedKey)).toBe(false);
    expect(setup.db.objectUsage.has(`${user.id}\0oversized.enc`)).toBe(false);

    const unreservedKey = `u/${user.id}/unreserved.enc`;
    setup.bucket.objects.set(unreservedKey, { size: 2 });
    const unreserved = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['unreserved.enc'], deleted: [],
    });
    expect(unreserved?.status).toBe(413);
    expect(await unreserved!.json()).toMatchObject({ rejectedObjectKeys: ['unreserved.enc'] });
    expect(setup.bucket.objects.has(unreservedKey)).toBe(false);
    expect(setup.db.objectUsage.has(`${user.id}\0unreserved.enc`)).toBe(false);
  });

  it('rejects enough uploads to keep projected usage within quota', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const reserve = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'overflow-a.enc', size: 1 }, { objectKey: 'overflow-b.enc', size: 1 }],
    });
    expect(reserve?.status).toBe(200);
    user.bytes_used = TEST_PLAN_QUOTA_BYTES.basic - 1;
    setup.bucket.objects.set(`u/${user.id}/overflow-a.enc`, { size: 1 });
    setup.bucket.objects.set(`u/${user.id}/overflow-b.enc`, { size: 1 });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['overflow-a.enc', 'overflow-b.enc'], deleted: [],
    });

    expect(response?.status).toBe(413);
    expect(await response!.json()).toMatchObject({
      rejectedObjectKeys: ['overflow-a.enc'],
      usage: { bytesUsed: TEST_PLAN_QUOTA_BYTES.basic, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic },
    });
    expect(user.bytes_used).toBe(TEST_PLAN_QUOTA_BYTES.basic);
    expect(setup.bucket.objects.has(`u/${user.id}/overflow-a.enc`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/overflow-b.enc`)).toBe(true);
    expect(setup.db.objectUsage.get(`${user.id}\0overflow-b.enc`)?.size).toBe(1);
  });

  it('subtracts prior server size on deletion, never goes negative, and deletes only the caller namespace', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 500 });
    const other = setup.db.addUser({ email: 'another@example.test' });
    setup.bucket.objects.set(`u/${user.id}/old`, { size: 1 });
    setup.bucket.objects.set(`u/${other.id}/old`, { size: 20 });
    setup.db.objectUsage.set(`${user.id}\0old`, {
      user_id: user.id,
      object_key: 'old',
      size: 400,
      updated_at: new Date().toISOString(),
    });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [],
      deleted: ['old', 'old'],
    });
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ usage: { bytesUsed: 100, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic } });
    expect(setup.bucket.deletes).toEqual([`u/${user.id}/old`]);
    expect(setup.bucket.objects.has(`u/${other.id}/old`)).toBe(true);
    expect(setup.db.objectUsage.has(`${user.id}\0old`)).toBe(false);

    const staleAccounting = setup.db.addUser({ bytes_used: 12 });
    setup.db.objectUsage.set(`${staleAccounting.id}\0ghost`, {
      user_id: staleAccounting.id,
      object_key: 'ghost',
      size: 900,
      updated_at: new Date().toISOString(),
    });
    const negative = await requestFor(setup, staleAccounting.id, '/v1/storage/commit', { uploaded: [], deleted: ['ghost'] });
    expect((await negative!.json() as { usage: { bytesUsed: number } }).usage.bytesUsed).toBe(0);
  });

  it('caps commit batches at 500 keys per operation', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const uploaded = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: Array.from({ length: 501 }, (_, index) => `upload${index}`),
      deleted: [],
    });
    expect(uploaded?.status).toBe(400);
    const deleted = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [],
      deleted: Array.from({ length: 501 }, (_, index) => `delete${index}`),
    });
    expect(deleted?.status).toBe(400);
    expect(setup.bucket.heads).toHaveLength(0);
    expect(setup.bucket.deletes).toHaveLength(0);
  });

  it('rejects missing uploaded objects and overlap before changing usage or R2', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 55 });
    const missing = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: ['missing'], deleted: [] });
    expect(missing?.status).toBe(400);
    expect(user.bytes_used).toBe(55);
    expect(setup.bucket.deletes).toHaveLength(0);

    const overlap = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: ['same'], deleted: ['same'] });
    expect(overlap?.status).toBe(400);
    expect(setup.bucket.heads).toHaveLength(1);
    expect(setup.bucket.deletes).toHaveLength(0);
  });
});
