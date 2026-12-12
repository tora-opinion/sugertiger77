import { describe, expect, it, vi } from 'vitest';
import { MANIFEST_QUOTA_ALLOWANCE_BYTES, MULTIPART_THRESHOLD_BYTES } from 'r2-vault-contracts';
import { handleStorage, sweepOrphans } from '../../src/storage/index.js';
import { scheduled } from '../../src/index.js';
import { createAuthHandler } from '../../src/auth/index.js';
import { registerUser } from '../auth/helpers.js';
import {
  bearer,
  executionContext,
  makeStorageEnv as makeEnv,
  TEST_PLAN_QUOTA_BYTES,
} from './helpers.js';

vi.mock(import('r2-vault-contracts'), async (importOriginal) => ({
  ...await importOriginal(),
  MULTIPART_MAX_OBJECT_BYTES: 10_000 * 90 * 1024 ** 2,
  multipartPartSize: (size: number) => Math.max(4, Math.ceil(size / 100) * 4),
  multipartPartCount: (size: number) => Math.ceil(size / Math.max(4, Math.ceil(size / 100) * 4)),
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

interface UploadUrl {
  objectKey: string;
  url: string;
  expiresAt: string;
}

async function firstUploadUrl(response: Response | null): Promise<UploadUrl> {
  expect(response?.status).toBe(200);
  return (await response!.json() as { urls: UploadUrl[] }).urls[0]!;
}

function putRequest(url: string | URL, length: number, headers: HeadersInit = { 'Content-Length': String(length) }): Request {
  return new Request(url, { method: 'PUT', headers, body: new Uint8Array(length) });
}

function put(setup: ReturnType<typeof makeEnv>, request: Request): Promise<Response | null> {
  return handleStorage(request, setup.env, executionContext());
}

async function reserveObject(setup: ReturnType<typeof makeEnv>, userId: string, objectKey: string, size: number): Promise<UploadUrl> {
  return firstUploadUrl(await requestFor(setup, userId, '/v1/storage/upload-urls', { objects: [{ objectKey, size }] }));
}

async function uploadObject(setup: ReturnType<typeof makeEnv>, userId: string, objectKey: string, size: number): Promise<UploadUrl> {
  const upload = await reserveObject(setup, userId, objectKey, size);
  expect((await put(setup, putRequest(upload.url, size)))?.status).toBe(200);
  return upload;
}

async function errorJson(response: Response | null): Promise<unknown> {
  return response!.json();
}

describe('storage endpoints', () => {
  it('blocks a Free upload URL request before creating reservations after the monthly sync is used', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan: 'free' });
    setup.db.recordSync(user.id);

    const response = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'blocked.enc', size: 4 }],
    });

    expect(response?.status).toBe(403);
    expect(await response!.json()).toMatchObject({ error: { code: 'sync_limit_exceeded' } });
    expect(setup.reservations.size).toBe(0);
  });

  it('keeps Free downloads, manifest reads, and deletion available after the monthly sync is used', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan: 'free', bytes_used: 4 });
    const dataKey = 'saved-data.enc';
    const manifestKey = 'manifest-abcdefghijklmnop.enc';
    setup.db.recordSync(user.id);
    setup.db.objectUsage.set(`${user.id}\0${dataKey}`, {
      user_id: user.id, object_key: dataKey, size: 4, updated_at: new Date().toISOString(),
    });
    setup.manifestStates.set(user.id, {
      user_id: user.id, version: 1, object_key: manifestKey, object_size: 4,
    });
    setup.bucket.objects.set(`u/${user.id}/${dataKey}`, { size: 4 });
    setup.bucket.objects.set(`u/${user.id}/${manifestKey}`, { size: 4 });

    const download = await requestFor(setup, user.id, '/v1/storage/download-urls', {
      objectKeys: [dataKey, 'manifest.enc'],
    });
    expect(download?.status).toBe(200);
    expect(await download!.json()).toMatchObject({
      urls: [{ objectKey: dataKey }, { objectKey: 'manifest.enc' }],
      manifestVersion: 1,
    });

    const deletion = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [dataKey],
    });
    expect(deletion?.status).toBe(200);
    expect(await deletion!.json()).toMatchObject({ usage: { bytesUsed: 0, quotaBytes: 5 * 1024 ** 3 } });
  });

  it.each([
    ['free', 5 * 1024 ** 3],
    ['plus', 100 * 1024 ** 3],
    ['pro', 500 * 1024 ** 3],
    ['ultra', 2 * 1024 ** 4],
  ] as const)('reports the hard quota for the %s plan', async (plan, quotaBytes) => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan });
    await uploadObject(setup, user.id, 'quota-check.enc', 4);

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['quota-check.enc'], deleted: [],
    });

    expect(response?.status).toBe(200);
    const body = await response!.json() as { usage: { bytesUsed: number; quotaBytes: number } };
    expect(body.usage).toEqual({ bytesUsed: 4, quotaBytes });
  });

  it('allows a Free user one manifest update per UTC month and resets at the month boundary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T23:59:00.000Z'));
      const setup = makeEnv();
      const user = setup.db.addUser({ plan: 'free' });
      const firstKey = 'manifest-abcdefghijklmnop.enc';
      const secondKey = 'manifest-qrstuvwxyzABCDEF.enc';
      await uploadObject(setup, user.id, firstKey, 4);
      await uploadObject(setup, user.id, secondKey, 5);

      const first = await requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: [], deleted: [], manifest: { stagingKey: firstKey, baseVersion: 0 },
      });
      expect(first?.status).toBe(200);
      expect(await first!.json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
      expect(setup.db.syncsUsed(user.id, '2026-12')).toBe(1);

      const exhaustedUpload = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
        objects: [{ objectKey: 'blocked.enc', size: 4 }],
      });
      expect(exhaustedUpload?.status).toBe(403);
      expect(await exhaustedUpload!.json()).toMatchObject({ error: { code: 'sync_limit_exceeded' } });

      const second = await requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: [], deleted: [], manifest: { stagingKey: secondKey, baseVersion: 1 },
      });
      expect(second?.status).toBe(403);
      expect(await second!.json()).toMatchObject({ error: { code: 'sync_limit_exceeded' } });

      vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
      const nextMonth = await requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: [], deleted: [], manifest: { stagingKey: secondKey, baseVersion: 1 },
      });
      expect(nextMonth?.status).toBe(200);
      expect(await nextMonth!.json()).toMatchObject({ manifest: { status: 'applied', version: 2 } });
      expect(setup.db.syncsUsed(user.id, '2026-12')).toBe(1);
      expect(setup.db.syncsUsed(user.id, '2027-01')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets only one concurrent Free manifest update apply', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan: 'free' });
    const stageA = 'manifest-abcdefghijklmnop.enc';
    const stageB = 'manifest-qrstuvwxyzABCDEF.enc';
    await uploadObject(setup, user.id, stageA, 4);
    await uploadObject(setup, user.id, stageB, 5);

    const [responseA, responseB] = await Promise.all([
      requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: [], deleted: [], manifest: { stagingKey: stageA, baseVersion: 0 },
      }),
      requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: [], deleted: [], manifest: { stagingKey: stageB, baseVersion: 0 },
      }),
    ]);
    const bodyA = await responseA!.json() as { manifest: { status: string } };
    const bodyB = await responseB!.json() as { manifest: { status: string } };

    expect(responseA?.status).toBe(200);
    expect(responseB?.status).toBe(200);
    expect([bodyA.manifest.status, bodyB.manifest.status].sort()).toEqual(['applied', 'conflict']);
    expect(setup.db.syncsUsed(user.id)).toBe(1);
  });

  it.each(['plus', 'pro', 'ultra'] as const)('allows repeated manifest updates on the %s plan', async (plan) => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan });
    const firstKey = 'manifest-abcdefghijklmnop.enc';
    const secondKey = 'manifest-qrstuvwxyzABCDEF.enc';
    await uploadObject(setup, user.id, firstKey, 4);
    await uploadObject(setup, user.id, secondKey, 5);

    const first = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey: firstKey, baseVersion: 0 },
    });
    const second = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey: secondKey, baseVersion: 1 },
    });

    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);
    expect(await first!.json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
    expect(await second!.json()).toMatchObject({ manifest: { status: 'applied', version: 2 } });
    expect(setup.db.syncsUsed(user.id)).toBe(2);
  });

  it('rejects invalid Content-Length before reading any of the PUT body', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await reserveObject(setup, user.id, 'length.enc', 4);
    const cases: Array<[HeadersInit, number]> = [
      [{ 'Content-Length': '5' }, 413],
      [{ 'Content-Length': '3' }, 400],
      [{}, 411],
      [{ 'Content-Length': '4', 'Transfer-Encoding': 'chunked' }, 400],
      [[['Content-Length', '4'], ['Content-Length', '4']], 400],
      [{ 'Content-Length': '+4' }, 400],
    ];
    for (const [headers, status] of cases) {
      const request = putRequest(upload.url, 4, headers);
      expect((await put(setup, request))?.status).toBe(status);
      expect(request.bodyUsed).toBe(false);
    }
    expect(setup.bucket.objects.size).toBe(0);
    expect(setup.reservations.get(`${user.id}\0length.enc`)?.put_started_at).toBeNull();
  });

  it('rejects a byte count that differs from a valid Content-Length during streaming', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await reserveObject(setup, user.id, 'stream-length.enc', 4);
    for (const [actual, status] of [[5, 413], [3, 400]]) {
      expect((await put(setup, putRequest(upload.url, actual, { 'Content-Length': '4' })))?.status).toBe(status);
      expect(setup.bucket.objects.size).toBe(0);
      expect(setup.reservations.get(`${user.id}\0stream-length.enc`)?.put_started_at).toBeNull();
    }
    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(200);
  });

  it('binds the PUT token to its tenant, object key, and reservation', async () => {
    const setup = makeEnv();
    const owner = setup.db.addUser();
    const other = setup.db.addUser({ email: 'token-other@example.test' });
    const upload = await reserveObject(setup, owner.id, 'token.enc', 4);
    const url = new URL(upload.url);
    const [payload, signature] = url.searchParams.get('token')!.split('.');
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
    const variants = [
      { ...claims, userId: other.id },
      { ...claims, objectKey: 'different.enc' },
      { ...claims, size: 5 },
      { ...claims, reservationId: crypto.randomUUID() },
    ];
    for (const variant of variants) {
      url.searchParams.set('token', `${base64url(JSON.stringify(variant))}.${signature}`);
      const request = putRequest(url, 4);
      expect((await put(setup, request))?.status).toBe(403);
      expect(request.bodyUsed).toBe(false);
    }
    const otherRequest = putRequest(upload.url, 4, {
      ...bearer(await tokenFor(setup.env.JWT_SECRET, other.id)), 'Content-Length': '4',
    });
    expect((await put(setup, otherRequest))?.status).toBe(403);
    expect(otherRequest.bodyUsed).toBe(false);
    expect(setup.bucket.objects.size).toBe(0);
  });

  it('checks subscription, plan, and the current manifest at PUT time', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const stagingKey = 'manifest-abcdefghijklmnop.enc';
    const staging = await reserveObject(setup, user.id, stagingKey, 4);
    user.subscription_status = 'canceled';
    const unsubscribed = putRequest(staging.url, 4);
    expect((await put(setup, unsubscribed))?.status).toBe(402);
    expect(unsubscribed.bodyUsed).toBe(false);
    user.subscription_status = 'trialing';
    user.plan = null;
    expect((await put(setup, putRequest(staging.url, 4)))?.status).toBe(402);
    user.plan = 'plus';
    setup.manifestStates.set(user.id, { user_id: user.id, object_key: stagingKey, version: 1 });
    expect((await put(setup, putRequest(staging.url, 4)))?.status).toBe(400);

    // Even a correctly signed token and matching D1 row cannot write the alias.
    const aliasUrl = new URL(staging.url);
    const row = setup.reservations.get(`${user.id}\0${stagingKey}`)!;
    setup.reservations.delete(`${user.id}\0${stagingKey}`);
    setup.reservations.set(`${user.id}\0manifest.enc`, { ...row, object_key: 'manifest.enc' });
    const payload = base64url(JSON.stringify({
      userId: user.id, objectKey: 'manifest.enc', reservationId: row.id, size: 4, expiresAt: Date.parse(row.expires_at),
    }));
    const encoder = new TextEncoder();
    const algorithm = { name: 'HMAC', hash: 'SHA-256' };
    const root = await crypto.subtle.importKey('raw', encoder.encode(setup.env.JWT_SECRET), algorithm, false, ['sign']);
    const derived = await crypto.subtle.sign('HMAC', root, encoder.encode('r2-vault/object-put/v1'));
    const key = await crypto.subtle.importKey('raw', derived, algorithm, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
    aliasUrl.searchParams.set('token', `${payload}.${base64url(String.fromCharCode(...new Uint8Array(signature)))}`);
    expect((await put(setup, putRequest(aliasUrl, 4)))?.status).toBe(400);
    expect(setup.bucket.objects.size).toBe(0);
  });

  it('releases only the failed PUT claim and refuses a replay after a successful retry', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await reserveObject(setup, user.id, 'retry.enc', 4);
    const originalPut = setup.bucket.put;
    setup.bucket.put = async () => { throw new Error('simulated R2 write failure'); };
    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(500);
    expect(setup.reservations.get(`${user.id}\0retry.enc`)?.put_started_at).toBeNull();
    setup.bucket.put = originalPut;
    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(200);
    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(409);
    const reissued = await reserveObject(setup, user.id, 'retry.enc', 4);
    expect((await put(setup, putRequest(reissued.url, 4)))?.status).toBe(409);
    expect((await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: ['retry.enc'], deleted: [] }))?.status).toBe(200);
    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(403);
  });

  it('recovers a lost completion update from HEAD without reading the retry body', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'recover.enc';
    const key = `${user.id}\0${objectKey}`;
    const r2Key = `u/${user.id}/${objectKey}`;
    const upload = await reserveObject(setup, user.id, objectKey, 4);
    const execute = setup.db.execute.bind(setup.db);
    let loseCompletion = true;
    setup.db.execute = (sql, values) => {
      if (loseCompletion && sql.startsWith('UPDATE upload_reservations SET put_at')) {
        loseCompletion = false;
        throw new Error('simulated lost completion update');
      }
      return execute(sql, values);
    };
    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(500);
    const row = setup.reservations.get(key)!;
    expect(row.put_at).toBeNull();
    const claimedAt = Date.parse(row.put_started_at!);
    expect(setup.bucket.objects.get(r2Key)?.uploaded?.getTime()).toBeGreaterThanOrEqual(claimedAt);

    for (const object of [{ size: 4, uploaded: new Date(claimedAt - 1) }, { size: 3, uploaded: new Date(claimedAt) }]) {
      setup.bucket.objects.set(r2Key, object);
      const retry = putRequest(upload.url, 4);
      expect((await put(setup, retry))?.status).toBe(409);
      expect(retry.bodyUsed).toBe(false);
    }
    setup.bucket.objects.set(r2Key, { size: 4, uploaded: new Date(claimedAt) });
    const retry = putRequest(upload.url, 4);
    const recovered = await put(setup, retry);
    expect(recovered?.status).toBe(200);
    expect(recovered?.headers.get('ETag')).toBe('"fake-single-put-etag"');
    expect(retry.bodyUsed).toBe(false);
    expect(Date.parse(row.expires_at) - Date.parse(row.put_at!)).toBe(3_600_000);
    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(409);
    expect((await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] }))?.status).toBe(200);
    expect(user.bytes_used).toBe(4);
  });

  it('blocks single-PUT recovery before HEAD when the account is being deleted', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'retiring-put.enc';
    const upload = await reserveObject(setup, user.id, objectKey, 4);
    const row = setup.reservations.get(`${user.id}\0${objectKey}`)!;
    row.put_started_at = new Date().toISOString();
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 4, uploaded: new Date() });
    user.deletion_started_at = new Date().toISOString();

    const request = putRequest(upload.url, 4);
    expect((await put(setup, request))?.status).toBe(410);
    expect(request.bodyUsed).toBe(false);
    expect(setup.bucket.heads).toEqual([]);
    expect(row.put_at).toBeNull();
  });

  it('cannot recover completion when deletion starts between the account check and D1 update', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'recover-during-deletion.enc';
    const upload = await reserveObject(setup, user.id, objectKey, 4);
    const row = setup.reservations.get(`${user.id}\0${objectKey}`)!;
    const r2Key = `u/${user.id}/${objectKey}`;
    const startedAt = new Date();
    row.put_started_at = startedAt.toISOString();
    setup.bucket.objects.set(r2Key, { size: 4, uploaded: startedAt });
    const head = setup.bucket.head.bind(setup.bucket);
    vi.spyOn(setup.bucket, 'head').mockImplementationOnce(async (key) => {
      user.deletion_started_at = new Date().toISOString();
      return head(key);
    });

    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(409);
    expect(row.put_at).toBeNull();
    expect(setup.bucket.deletes).toEqual([]);
  });

  it('deletes the just-written object if the reservation disappears before completion', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'removed-during-put.enc';
    const r2Key = `u/${user.id}/${objectKey}`;
    const upload = await reserveObject(setup, user.id, objectKey, 4);
    const originalPut = setup.bucket.put;
    setup.bucket.put = async (key, body) => {
      const stored = await originalPut(key, body);
      setup.reservations.delete(`${user.id}\0${objectKey}`);
      return stored;
    };

    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(409);
    expect(setup.bucket.deletes).toEqual([r2Key]);
    expect(setup.bucket.objects.has(r2Key)).toBe(false);
  });

  it('keeps the object when a retry records completion while the original PUT is returning', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'concurrent-retry.enc';
    const upload = await reserveObject(setup, user.id, objectKey, 4);
    const originalPut = setup.bucket.put;
    let replayStatus: number | undefined;
    setup.bucket.put = async (key, body) => {
      const stored = await originalPut(key, body);
      replayStatus = (await put(setup, putRequest(upload.url, 4)))?.status;
      return stored;
    };

    expect((await put(setup, putRequest(upload.url, 4)))?.status).toBe(409);
    expect(replayStatus).toBe(200);
    expect(setup.bucket.objects.has(`u/${user.id}/${objectKey}`)).toBe(true);
    expect(setup.bucket.deletes).toEqual([]);
  });

  it('preserves an in-flight claim beyond the start deadline and allows a late commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const setup = makeEnv();
      const user = setup.db.addUser();
      const objectKey = 'late.enc';
      const upload = await reserveObject(setup, user.id, objectKey, 4);
      const deadline = Date.parse(upload.expiresAt);
      const originalPut = setup.bucket.put;
      let entered!: () => void;
      let finish!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      setup.bucket.put = async (key, body) => {
        entered();
        await gate;
        return originalPut(key, body);
      };
      vi.setSystemTime(deadline - 1);
      const pending = put(setup, putRequest(upload.url, 4));
      await started;
      try {
        const concurrent = putRequest(upload.url, 4);
        expect((await put(setup, concurrent))?.status).toBe(409);
        expect(concurrent.bodyUsed).toBe(false);
        vi.setSystemTime(deadline + 1);
        await sweepOrphans(setup.env, new Date());
        expect(setup.reservations.get(`${user.id}\0${objectKey}`)?.put_started_at).toBe(new Date(deadline - 1).toISOString());
      } finally {
        finish();
      }
      expect((await pending)?.status).toBe(200);
      const row = setup.reservations.get(`${user.id}\0${objectKey}`)!;
      expect(row.put_at).toBe(new Date(deadline + 1).toISOString());
      expect(Date.parse(row.expires_at)).toBe(deadline + 1 + 3_600_000);
      vi.setSystemTime(Date.parse(row.expires_at) + 1);
      const response = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
      expect(response?.status).toBe(200);
      expect(user.bytes_used).toBe(4);
      expect(setup.reservations.has(`${user.id}\0${objectKey}`)).toBe(false);

      const orphan = await uploadObject(setup, user.id, 'orphan-put.enc', 2);
      vi.setSystemTime(Date.parse(orphan.expiresAt) + 3_600_001);
      await sweepOrphans(setup.env, new Date());
      expect(setup.bucket.objects.has(`u/${user.id}/orphan-put.enc`)).toBe(false);
      expect(setup.reservations.has(`${user.id}\0orphan-put.enc`)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects single PUT overwrites without touching the finalized object', async () => {
    const setup = makeEnv();
    const quota = TEST_PLAN_QUOTA_BYTES.plus;
    const user = setup.db.addUser({ bytes_used: quota - 1 });
    const objectKey = 'delta.enc';
    const r2Key = `u/${user.id}/${objectKey}`;
    setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
      user_id: user.id, object_key: objectKey, size: 8, updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(r2Key, { size: 8 });
    const reserve = (size: number) => requestFor(setup, user.id, '/v1/storage/upload-urls', { objects: [{ objectKey, size }] });
    for (const size of [10, 9, 8, 1]) {
      const response = await reserve(size);
      expect(response?.status).toBe(400);
      const error = await errorJson(response);
      expect(error).toEqual({ error: { code: 'invalid_request', message: 'finalized object key cannot be reused' } });
    }
    expect(setup.bucket.objects.get(r2Key)?.size).toBe(8);
    expect(setup.reservations.size).toBe(0);
    expect(user.bytes_used).toBe(quota - 1);
  });

  it('makes capacity available only after a finalized key is deleted', async () => {
    const setup = makeEnv();
    const quota = TEST_PLAN_QUOTA_BYTES.plus;
    const user = setup.db.addUser({ bytes_used: quota });
    const objectKey = 'old.enc';
    setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
      user_id: user.id, object_key: objectKey, size: 50, updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 50 });
    const reserve = () => requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'new.enc', size: 50 }],
    });
    expect((await reserve())?.status).toBe(413);

    const commit = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [], deleted: [objectKey] });
    expect(commit?.status).toBe(200);
    expect(await commit!.json()).toMatchObject({ usage: { bytesUsed: quota - 50 } });
    expect((await reserve())?.status).toBe(200);
  });

  it.each([
    { freeMiB: 0, sizeMiB: 50, extraBytes: 0, status: 400 },
    { freeMiB: 10, sizeMiB: 60, extraBytes: 0, status: 400 },
    { freeMiB: 10, sizeMiB: 60, extraBytes: 1, status: 400 },
  ])('rejects a $sizeMiB MiB finalized single-PUT key with $freeMiB MiB free pro $extraBytes bytes with status $status',
    async ({ freeMiB, sizeMiB, extraBytes, status }) => {
      const setup = makeEnv();
      const mib = 1024 ** 2;
      const user = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.plus - freeMiB * mib + extraBytes });
      const objectKey = 'old.enc';
      setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
        user_id: user.id, object_key: objectKey, size: 50 * mib, updated_at: new Date().toISOString(),
      });
      const response = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
        objects: [{ objectKey, size: sizeMiB * mib }],
      });
      expect(response?.status).toBe(status);
    });

  it('commits available uploads and reports missing keys again on retry', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    await uploadObject(setup, user.id, 'present.enc', 4);
    const body = { uploaded: ['missing.enc', 'present.enc'], deleted: [] };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await requestFor(setup, user.id, '/v1/storage/commit', body);
      expect(response?.status).toBe(200);
      expect(await response!.json()).toEqual({
        missingObjectKeys: ['missing.enc'],
        usage: { bytesUsed: 4, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
      });
    }
    expect(setup.db.objectUsage.has(`${user.id}\0present.enc`)).toBe(true);
    expect(setup.db.objectUsage.has(`${user.id}\0missing.enc`)).toBe(false);
  });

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

  it('creates properly scoped Worker PUT URLs after subscription and quota checks', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan: 'plus', subscription_status: 'active', bytes_used: 100 });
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
    expect(url.host).toBe('api.example.test');
    expect(url.pathname).toBe('/v1/storage/object');
    expect(url.searchParams.get('token')).toBeTruthy();
    expect(url.searchParams.has('X-Amz-Algorithm')).toBe(false);
    const reservation = setup.reservations.get(`${user.id}\0abc_DEF-9.enc`)!;
    expect(body.urls[0].expiresAt).toBe(reservation.expires_at);
    expect(Date.parse(reservation.created_at)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(reservation.expires_at) - Date.parse(reservation.created_at)).toBe(3_600_000);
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
    for (const item of body.urls) {
      const url = new URL(item.url);
      expect(url.host).toBe('abc123def456.r2.cloudflarestorage.com');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    }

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
      manifestDeletionEpoch: 0,
      serverTime: expect.any(String),
    });
  });

  it('rejects manifest aliases and the active manifest as PUT keys, with the normal reservation TTL for staging', async () => {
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
    const reservation = setup.reservations.get(`${user.id}\0${stagingKey}`)!;
    expect(body.urls[0]!.expiresAt).toBe(reservation.expires_at);
    expect(Date.parse(reservation.expires_at) - Date.parse(reservation.created_at)).toBe(3_600_000);
    expect(reservation.reserved_size).toBe(8);
  });

  it('rejects inactive uploads, quota excess, oversized objects, and batches over 500', async () => {
    const setup = makeEnv();
    const inactive = setup.db.addUser({ subscription_status: 'past_due' });
    const inactiveResponse = await requestFor(setup, inactive.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'one', size: 1 }],
    });
    expect(inactiveResponse?.status).toBe(402);
    expect(await errorJson(inactiveResponse)).toMatchObject({ error: { code: 'subscription_inactive' } });

    const overQuota = setup.db.addUser({ plan: 'plus', subscription_status: 'active', bytes_used: TEST_PLAN_QUOTA_BYTES.plus });
    const quotaResponse = await requestFor(setup, overQuota.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'one', size: 1 }],
    });
    expect(quotaResponse?.status).toBe(413);
    expect(await errorJson(quotaResponse)).toMatchObject({ error: { code: 'quota_exceeded' } });

    const underQuota = setup.db.addUser({ plan: 'ultra', subscription_status: 'active' });
    const tooBig = await requestFor(setup, underQuota.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'huge', size: MULTIPART_THRESHOLD_BYTES + 1 }],
    });
    expect(tooBig?.status).toBe(400);
    expect(await errorJson(tooBig)).toMatchObject({ error: { code: 'invalid_request' } });
    await reserveObject(setup, underQuota.id, 'max-single', MULTIPART_THRESHOLD_BYTES);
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

  it('reuses reservations without extending their TTL and replaces expired generations', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const first = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'same.enc', size: 3 }],
    });
    expect(first?.status).toBe(200);
    const firstUrl = await firstUploadUrl(first);
    const original = { ...setup.reservations.get(`${user.id}\0same.enc`)! };
    const repeated = await firstUploadUrl(await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'same.enc', size: 3 }],
    }));
    expect(repeated.expiresAt).toBe(firstUrl.expiresAt);
    expect(setup.reservations.get(`${user.id}\0same.enc`)).toEqual(original);
    const changed = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'same.enc', size: 5 }, { objectKey: 'atomic.enc', size: 1 }],
    });
    expect(changed?.status).toBe(409);
    expect(setup.reservations.size).toBe(1);

    setup.reservations.get(`${user.id}\0same.enc`)!.expires_at = new Date(Date.now() - 1).toISOString();
    expect((await put(setup, putRequest(firstUrl.url, 3)))?.status).toBe(403);
    const replaced = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'same.enc', size: 5 }],
    });
    expect(replaced?.status).toBe(200);
    expect(setup.reservations.get(`${user.id}\0same.enc`)?.id).not.toBe(original.id);
    expect((await put(setup, putRequest(firstUrl.url, 3)))?.status).toBe(403);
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
    user.bytes_used = TEST_PLAN_QUOTA_BYTES.plus - 1;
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
      objects: [{ objectKey, size: 2 }, { objectKey, size: 2 }],
    });

    expect(response?.status).toBe(200);
    const { urls } = await response!.json() as { urls: UploadUrl[] };
    expect(urls).toHaveLength(2);
    expect(urls[0]).toEqual(urls[1]);
    expect(setup.bucket.heads).toEqual([r2Key, r2Key]);
    expect(setup.bucket.deletes).toEqual([r2Key]);
    expect(reservationAtDelete).toEqual(expired);
    expect(setup.bucket.objects.has(r2Key)).toBe(false);
    expect(setup.reservations.get(`${user.id}\0${objectKey}`)?.reserved_size).toBe(2);
  });

  it('rejects different sizes for a duplicate key before reserving any batch item', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const response = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'other.enc', size: 1 }, { objectKey: 'duplicate.enc', size: 2 }, { objectKey: 'duplicate.enc', size: 3 }],
    });
    expect(response?.status).toBe(409);
    expect(setup.reservations.size).toBe(0);
    expect(setup.bucket.heads).toEqual([]);
  });

  it('preserves finalized keys with legacy expired reservations and sweeps expired unfinalized keys', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const finalized = 'finalized.enc';
    const abandoned = 'abandoned.enc';
    const commit = (uploaded: string[]) => requestFor(setup, user.id, '/v1/storage/commit', { uploaded, deleted: [] });
    await uploadObject(setup, user.id, finalized, 1);
    const legacy = { ...setup.reservations.get(`${user.id}\0${finalized}`)! };
    expect((await commit([finalized]))?.status).toBe(200);

    const expired = new Date(Date.now() - 1).toISOString();
    setup.reservations.set(`${user.id}\0${finalized}`, { ...legacy, expires_at: expired });
    await uploadObject(setup, user.id, abandoned, 64);
    setup.reservations.get(`${user.id}\0${abandoned}`)!.expires_at = expired;
    expect((await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: abandoned, size: 64 }],
    }))?.status).toBe(409);

    await sweepOrphans(setup.env, new Date());
    expect(user.bytes_used).toBe(1);
    expect(setup.db.objectUsage.get(`${user.id}\0${finalized}`)?.size).toBe(1);
    expect(setup.bucket.objects.get(`u/${user.id}/${finalized}`)?.size).toBe(1);
    expect(setup.reservations.get(`${user.id}\0${finalized}`)?.expires_at).toBe(expired);
    expect(setup.reservations.has(`${user.id}\0${abandoned}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${abandoned}`)).toBe(false);
    expect(await (await commit([abandoned]))!.json()).toMatchObject({ missingObjectKeys: [abandoned] });
  });

  it('collects repeated abandoned uploads even when immediate R2 cleanup fails', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'repeated.enc';
    const key = `${user.id}\0${objectKey}`;
    const r2Key = `u/${user.id}/${objectKey}`;
    const deleteObject = setup.bucket.delete.bind(setup.bucket);
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await uploadObject(setup, user.id, objectKey, 64);
      setup.reservations.get(key)!.expires_at = new Date(Date.now() - 1).toISOString();
      setup.bucket.delete = async () => { throw new Error('simulated R2 delete failure'); };
      await sweepOrphans(setup.env, new Date());
      expect(setup.bucket.objects.get(r2Key)?.size).toBe(64);
      expect(setup.reservations.has(key)).toBe(false);
      expect(setup.db.objectUsage.has(key)).toBe(false);
      expect(user.bytes_used).toBe(0);
      setup.bucket.delete = deleteObject;
      await sweepOrphans(setup.env, new Date(Date.now() + 3 * 3_600_000));
      expect(setup.bucket.objects.has(r2Key)).toBe(false);
      expect(user.bytes_used).toBe(0);
    }
  });

  it('does not recreate usage if the sweep wins between commit HEAD and its transaction', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'sweep-wins.enc';
    const commit = () => requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
    await uploadObject(setup, user.id, objectKey, 64);
    setup.reservations.get(`${user.id}\0${objectKey}`)!.expires_at = new Date(Date.now() - 1).toISOString();
    const head = setup.bucket.head;
    setup.bucket.head = async (key) => {
      const object = await head(key);
      await sweepOrphans(setup.env, new Date());
      return object;
    };

    expect((await commit())?.status).toBe(409);
    expect(user.bytes_used).toBe(0);
    expect(setup.db.objectUsage.size).toBe(0);
    expect(setup.bucket.objects.size).toBe(0);
  });

  it('leaves completed reservations beyond the sweep limit protected for the next run', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const now = new Date();
    const uploaded = new Date(now.getTime() - 3 * 3_600_000);
    const expiresAt = new Date(uploaded.getTime() + 3_600_000).toISOString();
    for (let index = 0; index < 101; index += 1) {
      const objectKey = `abandoned-${index.toString().padStart(3, '0')}.enc`;
      setup.reservations.set(`${user.id}\0${objectKey}`, {
        user_id: user.id, object_key: objectKey, reserved_size: 1, id: crypto.randomUUID(),
        created_at: uploaded.toISOString(), put_started_at: uploaded.toISOString(), put_at: uploaded.toISOString(),
        expires_at: expiresAt,
      });
      setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 1, uploaded });
    }
    await sweepOrphans(setup.env, now);
    expect(setup.reservations.size).toBe(1);
    expect(setup.bucket.objects.size).toBe(1);
    await sweepOrphans(setup.env, now);
    expect(setup.reservations.size).toBe(0);
    expect(setup.bucket.objects.size).toBe(0);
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
        !reReserved && normalized.startsWith('select object_key from upload_reservations where user_id = ? and (expires_at > ?') &&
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

  it('retries the same deleted-user prefix when the listing consumes the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const setup = makeEnv();
      const now = new Date();
      const uploaded = new Date(now.getTime() - 3 * 3_600_000);
      const first = 'u/a-deleted/old.enc';
      const second = 'u/b-deleted/old.enc';
      setup.bucket.objects.set(first, { size: 1, uploaded });
      setup.bucket.objects.set(second, { size: 1, uploaded });
      const list = setup.bucket.list.bind(setup.bucket);
      vi.spyOn(setup.bucket, 'list').mockImplementationOnce(async (options) => {
        const page = await list(options);
        expect(page.delimitedPrefixes).toEqual(['u/a-deleted/']);
        expect(page.truncated).toBe(true);
        vi.setSystemTime(now.getTime() + 9 * 60_000);
        return page;
      });

      await sweepOrphans(setup.env, now);
      expect(setup.db.lifecycleSweepState.deleted_prefix_cursor).toBeNull();
      expect(setup.bucket.objects.has(first)).toBe(true);
      await sweepOrphans(setup.env, new Date());
      expect(setup.bucket.deletes).toEqual([first, second]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('excludes overlapping cron invocations and takes over an expired lease', async () => {
    const setup = makeEnv();
    setup.db.cronLeases.set('storage-orphans', { holder: 'expired-fixture', expiresAt: Date.now() - 1 });
    const list = setup.bucket.list.bind(setup.bucket);
    const listSpy = vi.spyOn(setup.bucket, 'list').mockImplementationOnce(async (options) => {
      expect(setup.db.cronLeases.get('storage-orphans')?.holder).not.toBe('expired-fixture');
      await sweepOrphans(setup.env, new Date());
      expect(listSpy).toHaveBeenCalledOnce();
      return list(options);
    });
    await sweepOrphans(setup.env, new Date());
    expect(setup.db.cronLeases.size).toBe(0);
  });

  it('rechecks R2 generation and D1 protection after listing an orphan', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const now = new Date();
    const old = new Date(now.getTime() - 3 * 3_600_000);
    const keys = ['changed.enc', 'claimed.enc', 'orphan.enc'];
    for (const key of keys) setup.bucket.objects.set(`u/${user.id}/${key}`, { size: 4, uploaded: old });
    const head = setup.bucket.head.bind(setup.bucket);
    vi.spyOn(setup.bucket, 'head').mockImplementation(async (key) => {
      if (key.endsWith('/changed.enc')) setup.bucket.objects.set(key, { size: 4, uploaded: now });
      if (key.endsWith('/claimed.enc')) {
        setup.db.objectUsage.set(`${user.id}\0claimed.enc`, {
          user_id: user.id, object_key: 'claimed.enc', size: 4, updated_at: now.toISOString(),
        });
      }
      return head(key);
    });
    await sweepOrphans(setup.env, now);
    expect(setup.bucket.deletes).toEqual([`u/${user.id}/orphan.enc`]);
    expect(setup.bucket.objects.get(`u/${user.id}/changed.enc`)?.uploaded).toEqual(now);
    expect(setup.bucket.objects.has(`u/${user.id}/claimed.enc`)).toBe(true);
  });

  it('checkpoints each user and resumes when the D1 budget is reached', async () => {
    const setup = makeEnv();
    const users = Array.from({ length: 201 }, (_, index) => setup.db.addUser({
      id: `${String(index).padStart(3, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`,
      email: `sweep-${index}@example.test`,
    }));
    const oldUploaded = new Date(Date.now() - 3 * 60 * 60 * 1000);
    for (const user of users) setup.bucket.objects.set(`u/${user.id}/old.enc`, { size: 1, uploaded: oldUploaded });
    const deletedPrefix = 'u/000-0000-4000-8000-000000000000-deleted/late.enc';
    setup.bucket.objects.set(deletedPrefix, { size: 1, uploaded: oldUploaded });
    const orderedIds = users.map(({ id }) => id).sort();
    const controller = { scheduledTime: Date.now() } as ScheduledController;

    await scheduled(controller, setup.env, executionContext());
    const remainingAfterFirstRun = users.filter(({ id }) => setup.bucket.objects.has(`u/${id}/old.enc`));
    const completed = users.length - remainingAfterFirstRun.length;
    expect(completed).toBeGreaterThan(0);
    expect(completed).toBeLessThan(200);
    expect(setup.bucket.objects.has(deletedPrefix)).toBe(false);
    expect(remainingAfterFirstRun.map(({ id }) => id)).toEqual(orderedIds.slice(completed));
    expect(setup.db.lifecycleSweepState.user_cursor).toBe(orderedIds[completed - 1]);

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

  it('rejects an unfenced manifest staging key deletion', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [`manifest-${'a'.repeat(16)}.enc`],
    });

    expect(response?.status).toBe(409);
  });

  it('releases an abandoned manifest reservation so a replacement fits the staging allowance', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const mib = 1024 ** 2;
    const oldKey = `manifest-${'a'.repeat(16)}.enc`;
    const newKey = `manifest-${'b'.repeat(16)}.enc`;
    const oldSize = 34 * mib;
    const newSize = 33 * mib;
    await reserveObject(setup, user.id, oldKey, oldSize);
    const oldRow = setup.reservations.get(`${user.id}\0${oldKey}`)!;
    const completedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    oldRow.created_at = completedAt;
    oldRow.put_started_at = completedAt;
    oldRow.put_at = completedAt;
    oldRow.expires_at = new Date(Date.now() - 3_600_000).toISOString();
    setup.bucket.objects.set(`u/${user.id}/${oldKey}`, { size: oldSize, uploaded: new Date() });

    const blocked = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: newKey, size: newSize }],
    });
    expect(blocked?.status).toBe(413);

    const cleanup = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [oldKey], deleteBaseVersion: 0,
    });
    expect(cleanup?.status).toBe(200);
    expect(setup.reservations.has(`${user.id}\0${oldKey}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${oldKey}`)).toBe(false);

    const replacement = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: newKey, size: newSize }],
    });
    expect(replacement?.status).toBe(200);
  });

  it('does not cancel a manifest staging reservation that was ever adopted', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const firstKey = `manifest-${'a'.repeat(16)}.enc`;
    const secondKey = `manifest-${'b'.repeat(16)}.enc`;
    await uploadObject(setup, user.id, firstKey, 4);
    const abandonedRow = { ...setup.reservations.get(`${user.id}\0${firstKey}`)! };
    expect((await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey: firstKey, baseVersion: 0 },
    }))?.status).toBe(200);
    await uploadObject(setup, user.id, secondKey, 4);
    expect((await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey: secondKey, baseVersion: 1 },
    }))?.status).toBe(200);

    setup.bucket.objects.set(`u/${user.id}/${firstKey}`, { size: 4, uploaded: new Date() });
    setup.reservations.set(`${user.id}\0${firstKey}`, abandonedRow);
    const cleanup = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [firstKey], deleteBaseVersion: 2,
    });

    expect(cleanup?.status).toBe(200);
    expect(setup.reservations.has(`${user.id}\0${firstKey}`)).toBe(true);
    expect(setup.bucket.objects.has(`u/${user.id}/${firstKey}`)).toBe(true);
  });

  it('keeps a concurrent manifest publication from winning after cancellation removes its reservation', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const stagingKey = `manifest-${'a'.repeat(16)}.enc`;
    await uploadObject(setup, user.id, stagingKey, 4);
    const head = setup.bucket.head.bind(setup.bucket);
    let cancellation: Promise<Response | null> | undefined;
    vi.spyOn(setup.bucket, 'head').mockImplementation(async (key) => {
      const object = await head(key);
      if (key === `u/${user.id}/${stagingKey}` && cancellation === undefined) {
        cancellation = requestFor(setup, user.id, '/v1/storage/commit', {
          uploaded: [], deleted: [stagingKey], deleteBaseVersion: 0,
        });
        expect((await cancellation)?.status).toBe(200);
      }
      return object;
    });

    const publication = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey, baseVersion: 0 },
    });

    expect(publication?.status).toBe(409);
    expect(setup.manifestStates.has(user.id)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0${stagingKey}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${stagingKey}`)).toBe(false);
  });

  it('caps staging across batches and upload modes without granting capacity to data keys', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.plus });
    const max = MANIFEST_QUOTA_ALLOWANCE_BYTES;
    const key = (index: number) => `manifest-${String(index).padStart(16, '0')}.enc`;
    const reserve = (objects: Array<{ objectKey: string; size: number }>) =>
      requestFor(setup, user.id, '/v1/storage/upload-urls', { objects });
    const multipart = (objectKey: string, size: number) =>
      requestFor(setup, user.id, '/v1/storage/multipart/create', { objectKey, size });

    const tooMany = Array.from({ length: 200 }, (_, index) => ({ objectKey: key(index), size: max }));
    expect((await reserve(tooMany))?.status).toBe(413);
    expect(setup.reservations.size).toBe(0);
    expect((await reserve([{ objectKey: key(0), size: 1 }, { objectKey: 'data.enc', size: 1 }]))?.status).toBe(413);
    expect(setup.reservations.size).toBe(0);
    expect((await multipart('manifest-short.enc', 1))?.status).toBe(413);
    expect((await reserve([{ objectKey: key(0), size: max - 1 }]))?.status).toBe(200);
    expect((await multipart(key(1), 2))?.status).toBe(413);
    const accepted = await multipart(key(1), 1);
    expect(accepted?.status).toBe(200);
    const { uploadId } = await accepted!.json() as { uploadId: string };
    setup.db.multipartUploads.get(uploadId)!.created_at = new Date(Date.now() - 25 * 3_600_000).toISOString();
    expect((await reserve([{ objectKey: key(2), size: 1 }]))?.status).toBe(413);
    expect((await reserve([{ objectKey: key(0), size: max - 1 }]))?.status).toBe(200);
    const aborted = await requestFor(setup, user.id, '/v1/storage/multipart/abort', { objectKey: key(1), uploadId });
    expect(aborted?.status).toBe(200);
    expect((await reserve([{ objectKey: key(2), size: 1 }]))?.status).toBe(200);
  });

  it('charges oversized manifest reservations to the plan across both upload modes', async () => {
    const setup = makeEnv();
    const max = MANIFEST_QUOTA_ALLOWANCE_BYTES;
    const user = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.plus - (max + 1) });
    const large = 'manifest-abcdefghijklmnop.enc';
    const small = 'manifest-qrstuvwxyzABCDEF.enc';
    const multipart = (objectKey: string, size: number) =>
      requestFor(setup, user.id, '/v1/storage/multipart/create', { objectKey, size });
    const reserve = (objectKey: string, size: number) =>
      requestFor(setup, user.id, '/v1/storage/upload-urls', { objects: [{ objectKey, size }] });

    expect((await reserve('data.enc', 1))?.status).toBe(200);
    expect((await multipart(large, max + 1))?.status).toBe(413);
    expect((await multipart(large, max))?.status).toBe(200);

    const otherUser = setup.db.addUser({ bytes_used: user.bytes_used });
    const accepted = await requestFor(setup, otherUser.id, '/v1/storage/multipart/create', {
      objectKey: large, size: max + 1,
    });
    expect(accepted?.status).toBe(200);
    expect((await requestFor(setup, otherUser.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: small, size: max }],
    }))?.status).toBe(200);
    expect((await requestFor(setup, otherUser.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'data.enc', size: 1 }],
    }))?.status).toBe(413);
    expect((await requestFor(setup, otherUser.id, '/v1/storage/multipart/create', {
      objectKey: 'data.enc', size: 1,
    }))?.status).toBe(413);
  });

  it('allows a full-quota manifest swap and then reclaims a finalized data key', async () => {
    const setup = makeEnv();
    const quota = TEST_PLAN_QUOTA_BYTES.plus;
    const user = setup.db.addUser({ bytes_used: quota });
    const oldManifest = 'manifest-abcdefghijklmnop.enc';
    const staged = 'manifest-qrstuvwxyzABCDEF.enc';
    const data = 'old-data.enc';
    setup.manifestStates.set(user.id, { user_id: user.id, version: 1, object_key: oldManifest, object_size: 3 });
    setup.bucket.objects.set(`u/${user.id}/${oldManifest}`, { size: 19 });
    setup.bucket.objects.set(`u/${user.id}/${data}`, { size: 8 });
    setup.db.objectUsage.set(`${user.id}\0${data}`, {
      user_id: user.id, object_key: data, size: 8, updated_at: new Date().toISOString(),
    });
    const reserve = (objectKey: string, size: number) => requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey, size }],
    });
    expect((await reserve('manifest-short.enc', 1))?.status).toBe(413);
    expect((await reserve('data.enc', 1))?.status).toBe(413);
    expect((await requestFor(setup, user.id, '/v1/storage/multipart/create', {
      objectKey: staged, size: MANIFEST_QUOTA_ALLOWANCE_BYTES + 1,
    }))?.status).toBe(413);
    await uploadObject(setup, user.id, staged, 4);
    const applied = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey: staged, baseVersion: 1 },
    });
    expect(await applied!.json()).toMatchObject({ usage: { bytesUsed: quota + 1 }, manifest: { status: 'applied', version: 2 } });

    const anotherUser = setup.db.addUser({ email: 'another-tenant@example.test' });
    const foreign = `u/${anotherUser.id}/foreign.enc`;
    setup.bucket.objects.set(foreign, { size: 9 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await requestFor(setup, user.id, '/v1/storage/commit', {
        uploaded: [], deleted: [staged, data, foreign, 'missing.enc'],
      });
      expect(response?.status).toBe(200);
      expect(await response!.json()).toMatchObject({ usage: { bytesUsed: quota - 7 } });
    }
    expect(setup.bucket.objects.has(foreign)).toBe(true);
    expect(setup.bucket.objects.has(`u/${user.id}/${staged}`)).toBe(true);
    expect((await reserve('data.enc', 7))?.status).toBe(200);
  });

  it('applies a first manifest commit at base version 0 using the reserved R2 size', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 0 });
    const stagingKey = 'manifest-abcdefghijklmnop.enc';
    const reservation = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: stagingKey, size: 12 }],
    });
    expect(reservation?.status).toBe(200);
    const upload = await firstUploadUrl(reservation);
    expect((await put(setup, putRequest(upload.url, 12)))?.status).toBe(200);

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey, baseVersion: 0 },
    });

    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      usage: { bytesUsed: 12, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
      missingObjectKeys: [],
      manifest: { status: 'applied', version: 1 },
    });
    expect(setup.manifestStates.get(user.id)).toEqual({ user_id: user.id, version: 1, object_key: stagingKey, object_size: 12 });
    expect(setup.db.objectUsage.has(`${user.id}\0${stagingKey}`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0${stagingKey}`)).toBe(false);
    const reuseActiveKey = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: stagingKey, size: 9 }],
    });
    expect(reuseActiveKey?.status).toBe(400);
  });

  it('replaces the previous manifest, deletes its R2 object, and adjusts usage by the staged HEAD and recorded old size', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 17 });
    const previousKey = 'manifest-abcdefghijklmnop.enc';
    const stagingKey = 'manifest-qrstuvwxyzABCDEF.enc';
    setup.manifestStates.set(user.id, { user_id: user.id, version: 4, object_key: previousKey, object_size: 17 });
    setup.bucket.objects.set(`u/${user.id}/${previousKey}`, { size: 99 });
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
      usage: { bytesUsed: 21, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
      missingObjectKeys: [],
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

  it('conflicts when a future manifest base version becomes current after the state read', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const firstKey = 'manifest-abcdefghijklmnop.enc';
    const futureKey = 'manifest-qrstuvwxyzABCDEF.enc';
    await uploadObject(setup, user.id, firstKey, 5);
    await uploadObject(setup, user.id, futureKey, 7);
    const commit = (stagingKey: string, baseVersion: number) => requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [], manifest: { stagingKey, baseVersion },
    });

    let firstCommit: Response | null = null;
    const head = setup.bucket.head.bind(setup.bucket);
    vi.spyOn(setup.bucket, 'head').mockImplementation(async (key) => {
      if (key === `u/${user.id}/${futureKey}`) firstCommit = await commit(firstKey, 0);
      return head(key);
    });

    const futureCommit = await commit(futureKey, 1);
    expect(await firstCommit!.json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
    expect(futureCommit?.status).toBe(200);
    expect(await futureCommit!.json()).toMatchObject({
      manifest: { status: 'conflict', version: 1 },
      usage: { bytesUsed: 5 },
    });
    expect(user.bytes_used).toBe(5);
    expect(setup.manifestStates.get(user.id)).toMatchObject({ object_key: firstKey, object_size: 5 });
  });

  it('rejects manifest aliases or staging keys in uploaded and preserves manifest fields on 413', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.plus - 1 });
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
      usage: { bytesUsed: TEST_PLAN_QUOTA_BYTES.plus + 4, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
      manifest: { status: 'applied', version: 1 },
    });
    expect(setup.bucket.objects.has(`u/${user.id}/${rejectedKey}`)).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${stagingKey}`)).toBe(true);
    expect(setup.reservations.has(`${user.id}\0${stagingKey}`)).toBe(false);
  });

  it('protects active and committing manifest keys while leaving unfinalized cleanup to cron', async () => {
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
    expect(deleteActive?.status).toBe(200);
    expect(setup.bucket.objects.has(`u/${user.id}/${activeKey}`)).toBe(true);

    const deleteSameCommit = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [stagedKey], manifest: { stagingKey: stagedKey, baseVersion: 1 },
    });
    expect(deleteSameCommit?.status).toBe(200);
    expect(setup.bucket.objects.has(`u/${user.id}/${stagedKey}`)).toBe(true);

    const deleteStale = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [], deleted: [staleKey],
    });
    expect(deleteStale?.status).toBe(200);
    expect(setup.bucket.objects.has(`u/${user.id}/${staleKey}`)).toBe(true);
    expect(setup.bucket.objects.has(`u/${user.id}/${stagedKey}`)).toBe(true);
  });

  it('deletes the manifest object and state during account deletion', async () => {
    const setup = makeEnv();
    const password = 'storage-fixture-password-only';
    const { userId, token } = await registerUser(setup.env, 'delete-manifest@example.test', password);
    const user = setup.db.users.get(userId)!;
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
    const auth = createAuthHandler({ cancelStripeSubscriptions: async () => undefined });
    const response = await auth(new Request('https://api.example.test/v1/account', {
      method: 'DELETE',
      headers: { ...bearer(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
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
    const password = 'storage-fixture-password-only';
    const { userId, token } = await registerUser(setup.env, 'delete-storage@example.test', password);
    const user = setup.db.users.get(userId)!;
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
      headers: { ...bearer(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    }), setup.env, executionContext());
    const afterDeletion = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'after-deletion.enc', size: 1 }],
    });

    expect(deletion?.status).toBe(204);
    expect(duringDeletionStatus).toBe(401);
    expect(afterDeletion?.status).toBe(401);
    expect(setup.reservations.has(`${user.id}\0during-deletion.enc`)).toBe(false);
  });

  it('commits actual HEAD sizes, deduplicates keys, and rejects overwrites', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 0 });
    const ownKey = `u/${user.id}/file.enc`;
    const other = setup.db.addUser({ email: 'tenant@example.test' });
    setup.bucket.objects.set(`u/${other.id}/file.enc`, { size: 999 });
    const firstReservation = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'file.enc', size: 120 }],
    });
    expect((await put(setup, putRequest((await firstUploadUrl(firstReservation)).url, 120)))?.status).toBe(200);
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
    expect(await first!.json()).toEqual({ usage: { bytesUsed: 120, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus }, missingObjectKeys: [] });
    expect(setup.bucket.heads).toEqual([ownKey]);
    expect(setup.db.objectUsage.get(`${user.id}\0file.enc`)?.size).toBe(120);
    expect(setup.reservations.has(`${user.id}\0expired-unrelated.enc`)).toBe(true);

    const overwriteReservation = await requestFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'file.enc', size: 150 }],
    });
    expect(overwriteReservation?.status).toBe(400);
    expect(setup.db.objectUsage.get(`${user.id}\0file.enc`)?.size).toBe(120);
    expect(setup.bucket.objects.get(`u/${other.id}/file.enc`)?.size).toBe(999);
  });

  it('keeps a finalized object when the client retries after losing the commit response', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'lost-response.enc';
    await uploadObject(setup, user.id, objectKey, 12);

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
    await uploadObject(setup, user.id, objectKey, 8);

    const firstDevice = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
    const secondDevice = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });

    expect(firstDevice?.status).toBe(200);
    expect(secondDevice?.status).toBe(200);
    expect(user.bytes_used).toBe(8);
    expect(setup.bucket.objects.has(`u/${user.id}/${objectKey}`)).toBe(true);
  });

  it('recommits a same-size finalized key above quota without deleting it', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const key = 'retained.enc';
    await uploadObject(setup, user.id, key, 4);
    const commit = () => requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [key], deleted: [] });
    expect((await commit())?.status).toBe(200);
    user.bytes_used = TEST_PLAN_QUOTA_BYTES.plus + 4;
    const response = await commit();
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({
      usage: { bytesUsed: TEST_PLAN_QUOTA_BYTES.plus + 4, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
      missingObjectKeys: [],
    });
    expect(setup.bucket.deletes).toEqual([]);
    expect(setup.db.objectUsage.get(`${user.id}\0${key}`)?.size).toBe(4);
  });

  it('keeps a finalized recommit and logs a fixed category when its HEAD size differs', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.plus + 1 });
    const objectKey = 'finalized-overflow.enc';
    setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
      user_id: user.id,
      object_key: objectKey,
      size: 2,
      updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(`u/${user.id}/${objectKey}`, { size: 5 });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });

    expect(response?.status).toBe(200);
    expect(warn.mock.calls).toEqual([['finalized_object_size_mismatch']]);
    warn.mockRestore();
    expect(setup.bucket.objects.get(`u/${user.id}/${objectKey}`)?.size).toBe(5);
    expect(setup.db.objectUsage.get(`${user.id}\0${objectKey}`)?.size).toBe(2);
    expect(user.bytes_used).toBe(TEST_PLAN_QUOTA_BYTES.plus + 1);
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
    await uploadObject(setup, user.id, 'new-key.enc', 1);
    user.subscription_status = 'canceled';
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
    let trackedAtDelete: boolean | undefined;
    const deleteObject = vi.spyOn(setup.bucket, 'delete').mockImplementation(async () => {
      trackedAtDelete = setup.db.objectUsage.has(`${user.id}\0${objectKey}`);
      throw new Error('simulated R2 delete failure');
    });

    const response = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [], deleted: [objectKey] });

    expect(response?.status).toBe(200);
    expect(deleteObject).toHaveBeenCalledExactlyOnceWith([`u/${user.id}/${objectKey}`]);
    expect(trackedAtDelete).toBe(false);
    expect(user.bytes_used).toBe(0);
    expect(setup.db.objectUsage.has(`${user.id}\0${objectKey}`)).toBe(false);
  });

  it('deletes and rejects objects larger than their reservation or without a reservation', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const oversizedKey = `u/${user.id}/oversized.enc`;
    setup.bucket.objects.set(oversizedKey, { size: 5 });
    setup.reservations.set(`${user.id}\0oversized.enc`, {
      user_id: user.id, object_key: 'oversized.enc', reserved_size: 4,
      created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const oversized = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['oversized.enc'], deleted: [],
    });
    expect(oversized?.status).toBe(413);
    expect(await oversized!.json()).toMatchObject({
      error: { code: 'quota_exceeded' },
      rejectedObjectKeys: ['oversized.enc'],
      usage: { bytesUsed: 0, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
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
    await uploadObject(setup, user.id, 'overflow-a.enc', 1);
    await uploadObject(setup, user.id, 'overflow-b.enc', 1);
    user.bytes_used = TEST_PLAN_QUOTA_BYTES.plus - 1;

    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['overflow-a.enc', 'overflow-b.enc', 'missing.enc'], deleted: [],
    });

    expect(response?.status).toBe(413);
    expect(await response!.json()).toMatchObject({
      rejectedObjectKeys: ['overflow-a.enc'],
      missingObjectKeys: ['missing.enc'],
      usage: { bytesUsed: TEST_PLAN_QUOTA_BYTES.plus, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
    });
    expect(user.bytes_used).toBe(TEST_PLAN_QUOTA_BYTES.plus);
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
    expect(await response!.json()).toEqual({ usage: { bytesUsed: 100, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus }, missingObjectKeys: [] });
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

  it('reports missing uploads idempotently and ignores deletion for keys being committed', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 55 });
    const missing = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: ['missing'], deleted: [] });
    expect(missing?.status).toBe(200);
    expect(await missing!.json()).toMatchObject({ missingObjectKeys: ['missing'] });
    expect(user.bytes_used).toBe(55);
    expect(setup.bucket.deletes).toHaveLength(0);

    await uploadObject(setup, user.id, 'same', 4);
    const overlap = await requestFor(setup, user.id, '/v1/storage/commit', { uploaded: ['same'], deleted: ['same'] });
    expect(overlap?.status).toBe(200);
    expect(setup.bucket.objects.has(`u/${user.id}/same`)).toBe(true);
    expect(setup.bucket.heads).toEqual([`u/${user.id}/missing`, `u/${user.id}/same`]);
    expect(setup.bucket.deletes).toHaveLength(0);
  });

  it.each([1, 10])('rejects the entire growth batch when a deletion is recreated with size %s', async (replacementSize) => {
    const setup = makeEnv();
    const quota = TEST_PLAN_QUOTA_BYTES.plus;
    const user = setup.db.addUser({ bytes_used: quota - 10 });
    const oldKey = 'delete-and-recreate.enc';
    const newKey = 'waiting-to-commit.enc';
    const usageKey = `${user.id}\0${oldKey}`;
    const oldR2Key = `u/${user.id}/${oldKey}`;
    await uploadObject(setup, user.id, newKey, 10);
    user.bytes_used = quota;
    setup.db.objectUsage.set(usageKey, { user_id: user.id, object_key: oldKey, size: 10, updated_at: 'initial' });
    setup.bucket.objects.set(oldR2Key, { size: 10 });
    const head = setup.bucket.head.bind(setup.bucket);
    vi.spyOn(setup.bucket, 'head').mockImplementationOnce(async (key) => {
      setup.db.objectUsage.set(usageKey, {
        user_id: user.id, object_key: oldKey, size: replacementSize, updated_at: 'replacement',
      });
      setup.bucket.objects.set(oldR2Key, { size: replacementSize });
      // A concurrent commit also grew another key, keeping aggregate usage equal.
      setup.db.objectUsage.set(`${user.id}\0unrelated.enc`, {
        user_id: user.id, object_key: 'unrelated.enc', size: 10 - replacementSize, updated_at: 'replacement',
      });
      return head(key);
    });
    const response = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: [newKey], deleted: [oldKey, 'already-absent.enc'],
    });
    expect(response?.status).toBe(409);
    expect(user.bytes_used).toBe(quota);
    expect(setup.db.objectUsage.get(usageKey)?.size).toBe(replacementSize);
    expect(setup.db.objectUsage.has(`${user.id}\0${newKey}`)).toBe(false);
    expect(setup.reservations.has(`${user.id}\0${newKey}`)).toBe(true);
    expect(setup.bucket.objects.get(oldR2Key)?.size).toBe(replacementSize);
    expect(setup.bucket.deletes).toEqual([]);
  });

  it('does not commit positive growth if quota accounting changes after the initial read', async () => {
    const setup = makeEnv();
    const basicQuota = TEST_PLAN_QUOTA_BYTES.plus;
    const user = setup.db.addUser({ plan: 'pro', bytes_used: basicQuota });
    const objectKey = 'downgraded.enc';
    const r2Key = `u/${user.id}/${objectKey}`;
    await uploadObject(setup, user.id, objectKey, 4);
    const head = setup.bucket.head.bind(setup.bucket);
    vi.spyOn(setup.bucket, 'head').mockImplementationOnce(async (key) => {
      user.plan = 'plus';
      return head(key);
    });
    const commit = () => requestFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });

    expect((await commit())?.status).toBe(409);
    expect(setup.bucket.objects.has(r2Key)).toBe(true);
    expect(setup.reservations.has(`${user.id}\0${objectKey}`)).toBe(true);
    expect(setup.db.objectUsage.size).toBe(0);
    const retry = await commit();
    expect(retry?.status).toBe(413);
    expect(await retry!.json()).toMatchObject({ rejectedObjectKeys: [objectKey] });
    expect(user.bytes_used).toBe(basicQuota);
    expect(setup.bucket.objects.has(r2Key)).toBe(false);
  });
});
