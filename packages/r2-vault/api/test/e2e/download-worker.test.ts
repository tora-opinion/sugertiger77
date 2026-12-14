import { expect, it, vi } from 'vitest';
import { MANIFEST_OBJECT_KEY } from 'r2-vault-contracts';
import { bearer } from '../storage/helpers.js';
import { apiJson, makeRouterHarness, registerAndLogin } from './helpers.js';

type Harness = ReturnType<typeof makeRouterHarness>;

async function downloadUrls(harness: Harness, token: string, objectKeys: string[]) {
  const response = await apiJson(harness, token, '/v1/storage/download-urls', { objectKeys });
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    urls: { objectKey: string; url: string; expiresAt: string }[];
    manifestVersion: number;
  }>;
}

it('streams the uploaded ciphertext and resolved manifest without Authorization or R2 credentials', async () => {
  const harness = makeRouterHarness();
  harness.env.DOWNLOAD_MODE = 'worker';
  harness.env.R2_ACCESS_KEY_ID = '';
  harness.env.R2_SECRET_ACCESS_KEY = '';
  const { userId, token } = await registerAndLogin(harness, 'worker-download@e2e.invalid');
  const manifestKey = 'manifest-abcdefghijklmnop.enc';
  const objects = ['ciphertext.enc', manifestKey].map((objectKey) => ({
    objectKey,
    ciphertext: crypto.getRandomValues(new Uint8Array(32)),
  }));
  const response = await apiJson(harness, token, '/v1/storage/upload-urls', {
    objects: objects.map(({ objectKey, ciphertext }) => ({ objectKey, size: ciphertext.byteLength })),
  });
  expect(response.status).toBe(200);
  const { urls } = await response.json() as { urls: { url: string }[] };
  for (const [index, { ciphertext }] of objects.entries()) {
    const put = await harness.routerFetch(urls[index]!.url, {
      method: 'PUT', headers: { 'Content-Length': String(ciphertext.byteLength) }, body: ciphertext,
    });
    expect(put.status).toBe(200);
  }
  harness.storageManifestStates.set(userId, { user_id: userId, version: 3, object_key: manifestKey });

  const downloads = await downloadUrls(harness, token, ['ciphertext.enc', MANIFEST_OBJECT_KEY]);
  expect(downloads.manifestVersion).toBe(3);
  expect(downloads.urls.map(({ objectKey }) => objectKey)).toEqual(['ciphertext.enc', MANIFEST_OBJECT_KEY]);
  for (const [index, { url }] of downloads.urls.entries()) {
    const ciphertext = objects[index]!.ciphertext;
    expect(new URL(url).pathname).toBe('/v1/storage/object');
    const result = await harness.routerFetch(url);
    expect(result.status).toBe(200);
    expect(result.headers.get('Content-Length')).toBe(String(ciphertext.byteLength));
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(ciphertext);
  }
  expect((await harness.routerFetch(urls[0]!.url)).status).toBe(403);
});

it('rejects tampered, expired and foreign-identity downloads and keeps key lookups tenant-scoped', async () => {
  const harness = makeRouterHarness();
  harness.env.DOWNLOAD_MODE = 'worker';
  const owner = await registerAndLogin(harness, 'download-owner@e2e.invalid');
  const other = await registerAndLogin(harness, 'download-other@e2e.invalid');
  const key = 'owner-only.enc';
  harness.objectBytes.set(`u/${owner.userId}/${key}`, Uint8Array.of(11));
  const { urls: [signed] } = await downloadUrls(harness, owner.token, [key]);

  const changed = new URL(signed!.url);
  const [payload, signature] = changed.searchParams.get('token')!.split('.');
  const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
  claims.userId = other.userId;
  changed.searchParams.set('token', `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`);
  expect((await harness.routerFetch(changed)).status).toBe(403);
  expect((await harness.routerFetch(signed!.url, { headers: bearer(other.token) })).status).toBe(403);

  const { urls: [foreignLookup] } = await downloadUrls(harness, other.token, [key]);
  expect((await harness.routerFetch(foreignLookup!.url)).status).toBe(404);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(signed!.expiresAt));
  try {
    expect((await harness.routerFetch(signed!.url)).status).toBe(403);
  } finally {
    vi.restoreAllMocks();
  }
});

it.each([undefined, 'presigned', 'invalid'])('uses the R2 presigned URL for DOWNLOAD_MODE=%s', async (mode) => {
  const harness = makeRouterHarness();
  harness.env.DOWNLOAD_MODE = mode;
  const { userId, token } = await registerAndLogin(harness, 'presigned-download@e2e.invalid');
  const { urls: [signed] } = await downloadUrls(harness, token, ['ciphertext.enc']);
  const url = new URL(signed!.url);
  expect(url.hostname).toBe(`${harness.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  expect(url.pathname).toBe(`/${harness.env.R2_BUCKET_NAME}/u/${userId}/ciphertext.enc`);
  expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
  expect((await harness.routerFetch('https://api.example.test/v1/storage/object')).status).toBe(404);
});
