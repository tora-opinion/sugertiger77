import { describe, expect, it, vi } from 'vitest';
import { SINGLE_PUT_MAX_BYTES } from 'r2-vault-contracts';
import { handleStorage } from '../../src/storage/index.js';
import {
  bearer,
  executionContext,
  makeEnv,
  TEST_PLAN_QUOTA_BYTES,
} from '../auth/helpers.js';

vi.mock('r2-vault-contracts', () => ({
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
    const response = await requestFor(setup, inactive.id, '/v1/storage/download-urls', { objectKeys: ['same_key', 'manifest.enc'] });
    expect(response?.status).toBe(200);
    const body = await response!.json() as { urls: Array<{ url: string }> };
    expect(body.urls.map((item) => new URL(item.url).pathname)).toEqual([
      `/test-vault/u/${inactive.id}/same_key`,
      `/test-vault/u/${inactive.id}/manifest.enc`,
    ]);
    expect(body.urls.every((item) => new URL(item.url).searchParams.get('X-Amz-Expires') === '900')).toBe(true);

    for (const invalid of ['../secret', 'folder/key', '', '.enc', 'x'.repeat(129)]) {
      const rejected = await requestFor(setup, inactive.id, '/v1/storage/download-urls', { objectKeys: [invalid] });
      expect(rejected?.status, invalid).toBe(400);
      expect(await errorJson(rejected)).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect(other.id).not.toBe(inactive.id);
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
    expect(noPlanUpload?.status).toBe(200);
    const noPlanNonzero = await requestFor(setup, noPlan.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'nonzero', size: 1 }],
    });
    expect(noPlanNonzero?.status).toBe(413);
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

  it('commits actual HEAD sizes, deduplicates keys, and applies overwrite deltas', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 0 });
    const ownKey = `u/${user.id}/file.enc`;
    const other = setup.db.addUser({ email: 'tenant@example.test' });
    setup.bucket.objects.set(ownKey, { size: 120 });
    setup.bucket.objects.set(`u/${other.id}/file.enc`, { size: 999 });

    const first = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['file.enc', 'file.enc'],
      deleted: [],
    });
    expect(first?.status).toBe(200);
    expect(await first!.json()).toEqual({ usage: { bytesUsed: 120, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic } });
    expect(setup.bucket.heads).toEqual([ownKey]);
    expect(setup.db.objectUsage.get(`${user.id}\0file.enc`)?.size).toBe(120);

    setup.bucket.objects.set(ownKey, { size: 150 });
    const overwrite = await requestFor(setup, user.id, '/v1/storage/commit', {
      uploaded: ['file.enc'],
      deleted: [],
    });
    expect(overwrite?.status).toBe(200);
    expect(await overwrite!.json()).toEqual({ usage: { bytesUsed: 150, quotaBytes: TEST_PLAN_QUOTA_BYTES.basic } });
    expect(setup.db.objectUsage.get(`${user.id}\0file.enc`)?.size).toBe(150);
    expect(setup.bucket.objects.get(`u/${other.id}/file.enc`)?.size).toBe(999);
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
