import { describe, expect, it, vi } from 'vitest';
import { MULTIPART_MAX_OBJECT_BYTES } from 'r2-vault-contracts';
import { handleStorage } from '../../src/storage/index.js';
import { bearer, executionContext, makeStorageEnv as makeEnv, TEST_PLAN_QUOTA_BYTES } from './helpers.js';

const TEST_PART_SIZE = 4;

vi.mock('r2-vault-contracts', () => {
  const partSize = (size: number) => Math.max(4, Math.ceil(size / 100) * 4);
  return {
    MANIFEST_OBJECT_KEY: 'manifest.enc',
    MANIFEST_QUOTA_ALLOWANCE_BYTES: 64 * 1024 ** 2,
    MULTIPART_THRESHOLD_BYTES: 64 * 1024 ** 2,
    MULTIPART_MAX_OBJECT_BYTES: 10_000 * 90 * 1024 ** 2,
    multipartPartSize: partSize,
    multipartPartCount: (size: number) => Math.ceil(size / partSize(size)),
    PLAN_QUOTA_BYTES: {
      free: 5 * 1024 ** 3,
      plus: 100 * 1024 ** 3,
      pro: 500 * 1024 ** 3,
      ultra: 2 * 1024 ** 4,
    },
    PLAN_MONTHLY_SYNC_LIMIT: { free: 1, plus: null, pro: null, ultra: null },
    PLAN_LLM_MONTHLY_BUDGET_MICROUSD: { free: 0, plus: 0, pro: 10_000_000, ultra: 50_000_000 },
    isSubscriptionUsable: (status: string) => status === 'active' || status === 'trialing',
  };
});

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

async function postFor(setup: ReturnType<typeof makeEnv>, userId: string, path: string, body: unknown, origin = 'https://api.example.test'): Promise<Response | null> {
  const token = await tokenFor(setup.env.JWT_SECRET, userId);
  return handleStorage(new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(token) },
    body: JSON.stringify(body),
  }), setup.env, executionContext());
}

async function createUpload(setup: ReturnType<typeof makeEnv>, userId: string, objectKey = 'large.enc', size = 10) {
  const response = await postFor(setup, userId, '/v1/storage/multipart/create', { objectKey, size });
  expect(response?.status).toBe(200);
  return response!.json() as Promise<{ uploadId: string; partSize: number; partCount: number }>;
}

async function partUrls(setup: ReturnType<typeof makeEnv>, userId: string, objectKey: string, uploadId: string, partNumbers: number[]) {
  return postFor(setup, userId, '/v1/storage/multipart/part-urls', { objectKey, uploadId, partNumbers });
}

function putPart(setup: ReturnType<typeof makeEnv>, url: string, length?: string, body?: BodyInit | null): Promise<Response | null> {
  const headers: HeadersInit = length === undefined ? {} : { 'Content-Length': length };
  return handleStorage(new Request(url, {
    method: 'PUT',
    headers,
    ...(body === undefined ? { body: 'x'.repeat(length ? Number(length) : 1) } : { body }),
  }), setup.env, executionContext());
}

function partLength(size: number, partSize: number, partCount: number, partNumber: number): number {
  return partNumber === partCount ? size - partSize * (partCount - 1) : partSize;
}

describe('multipart storage endpoints', () => {
  it.each([
    ['http://localhost:8787', 'http://localhost:8787'],
    ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
    ['http://[::1]:8787', 'http://[::1]:8787'],
    ['https://localhost:8787', 'https://localhost:8787'],
    ['http://localhost.example.test:8787', 'https://localhost.example.test:8787'],
  ])('generates multipart part URLs from %s with origin %s', async (requestOrigin, expectedOrigin) => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'large.enc';
    const { uploadId } = await createUpload(setup, user.id, objectKey);
    const response = await postFor(setup, user.id, '/v1/storage/multipart/part-urls', {
      objectKey, uploadId, partNumbers: [1],
    }, requestOrigin);
    expect(response?.status).toBe(200);
    const { urls } = await response!.json() as { urls: { url: string }[] };
    expect(new URL(urls[0]!.url).origin).toBe(expectedOrigin);
    expect((await putPart(setup, urls[0]!.url, String(TEST_PART_SIZE)))?.status).toBe(200);
  });

  it('rejects an exhausted Free plan before creating an R2 multipart upload', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ plan: 'free' });
    setup.db.recordSync(user.id);
    const create = vi.spyOn(setup.bucket, 'createMultipartUpload');

    const response = await postFor(setup, user.id, '/v1/storage/multipart/create', {
      objectKey: 'blocked-large.enc', size: 10,
    });

    expect(response?.status).toBe(403);
    expect(await response!.json()).toMatchObject({ error: { code: 'sync_limit_exceeded' } });
    expect(create).not.toHaveBeenCalled();
    expect(setup.db.multipartUploads.size).toBe(0);
    expect(setup.bucket.multipartUploads.size).toBe(0);
  });

  it('uploads one and multiple parts, completes, then commits HEAD sizes including a short final part', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const scenarios = [
      { objectKey: 'one.enc', size: 3, count: 1 },
      { objectKey: 'multiple.enc', size: 8, count: 2 },
      { objectKey: 'remainder.enc', size: 10, count: 3 },
    ];
    let committedBytes = 0;

    for (const scenario of scenarios) {
      const upload = await createUpload(setup, user.id, scenario.objectKey, scenario.size);
      expect(upload.partSize).toBe(TEST_PART_SIZE);
      expect(upload.partCount).toBe(scenario.count);
      const urlsResponse = await partUrls(setup, user.id, scenario.objectKey, upload.uploadId, Array.from({ length: upload.partCount }, (_, index) => index + 1));
      expect(urlsResponse?.status).toBe(200);
      const urls = (await urlsResponse!.json() as { urls: Array<{ partNumber: number; url: string; expiresAt: string }> }).urls;
      const parts: Array<{ partNumber: number; etag: string }> = [];
      for (const item of urls) {
        const length = partLength(scenario.size, upload.partSize, upload.partCount, item.partNumber);
        expect(new URL(item.url).host).toBe('api.example.test');
        expect(new URL(item.url).pathname).toBe('/v1/storage/multipart/part');
        expect(new Date(item.expiresAt).getTime()).toBeGreaterThan(Date.now());
        const response = await putPart(setup, item.url, String(length), 'x'.repeat(length));
        expect(response?.status).toBe(200);
        const result = await response!.json() as { etag: string };
        expect(response!.headers.get('ETag')).toBe(result.etag);
        parts.push({ partNumber: item.partNumber, etag: result.etag });
      }

      const complete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
        objectKey: scenario.objectKey,
        uploadId: upload.uploadId,
        parts,
      });
      expect(complete?.status).toBe(200);
      expect(await complete!.json()).toEqual({ size: scenario.size });
      const updatesBeforeRetry = setup.db.executed.filter(({ sql }) =>
        sql.replace(/\s+/g, ' ').trim().toLowerCase().startsWith("update multipart_uploads set status = 'completed'"),
      ).length;
      const retry = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
        objectKey: scenario.objectKey,
        uploadId: upload.uploadId,
        parts,
      });
      expect(retry?.status).toBe(200);
      expect(await retry!.json()).toEqual({ size: scenario.size });
      expect(setup.db.executed.filter(({ sql }) =>
        sql.replace(/\s+/g, ' ').trim().toLowerCase().startsWith("update multipart_uploads set status = 'completed'"),
      )).toHaveLength(updatesBeforeRetry);
      const reservation = setup.reservations.get(`${user.id}\0${scenario.objectKey}`)!;
      expect(reservation.put_at).toBe(reservation.created_at);
      expect(Date.parse(reservation.expires_at) - Date.parse(reservation.put_at!)).toBe(3_600_000);
      reservation.expires_at = new Date(Date.now() - 1).toISOString();
      const commit = await postFor(setup, user.id, '/v1/storage/commit', { uploaded: [scenario.objectKey], deleted: [] });
      expect(commit?.status).toBe(200);
      committedBytes += scenario.size;
      expect(await commit!.json()).toEqual({
        usage: { bytesUsed: committedBytes, quotaBytes: TEST_PLAN_QUOTA_BYTES.plus },
        missingObjectKeys: [],
      });
    }
    expect(user.bytes_used).toBe(committedBytes);
    expect(setup.bucket.completedUploadIds).toHaveLength(3);
  });

  it('does not let a consumed multipart completion authorize a later oversized single PUT', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'reuse.enc';
    const upload = await createUpload(setup, user.id, objectKey, 3);
    const urlsResponse = await partUrls(setup, user.id, objectKey, upload.uploadId, [1]);
    const url = (await urlsResponse!.json() as { urls: Array<{ url: string }> }).urls[0].url;
    const partResponse = await putPart(setup, url, '3', 'abc');
    const part = await partResponse!.json() as { etag: string };

    const complete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey,
      uploadId: upload.uploadId,
      parts: [{ partNumber: 1, etag: part.etag }],
    });
    expect(complete?.status).toBe(200);
    expect(setup.reservations.get(`${user.id}\0${objectKey}`)?.reserved_size).toBe(3);

    const initialCommit = await postFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
    expect(initialCommit?.status).toBe(200);
    expect(setup.reservations.has(`${user.id}\0${objectKey}`)).toBe(false);
    const deletion = await postFor(setup, user.id, '/v1/storage/commit', { uploaded: [], deleted: [objectKey] });
    expect(deletion?.status).toBe(200);
    expect(user.bytes_used).toBe(0);

    const reserve = await postFor(setup, user.id, '/v1/storage/upload-urls', {
      objects: [{ objectKey, size: 1 }],
    });
    expect(reserve?.status).toBe(200);
    const { urls } = await reserve!.json() as { urls: Array<{ url: string }> };
    const tooLarge = new Request(urls[0].url, {
      method: 'PUT', headers: { 'Content-Length': '2' }, body: 'xx',
    });
    expect((await handleStorage(tooLarge, setup.env, executionContext()))?.status).toBe(413);
    expect(tooLarge.bodyUsed).toBe(false);
    expect(setup.bucket.objects.has(`u/${user.id}/${objectKey}`)).toBe(false);
    expect(setup.db.objectUsage.has(`${user.id}\0${objectKey}`)).toBe(false);
  });

  it('hides other users uploads and rejects mismatched keys for part-urls, complete, and abort', async () => {
    const setup = makeEnv();
    const owner = setup.db.addUser();
    const other = setup.db.addUser({ email: 'other@example.test' });
    const upload = await createUpload(setup, owner.id, 'owned.enc', 8);

    for (const path of ['/v1/storage/multipart/part-urls', '/v1/storage/multipart/complete', '/v1/storage/multipart/abort']) {
      const response = await postFor(setup, other.id, path, {
        objectKey: 'owned.enc',
        uploadId: upload.uploadId,
        partNumbers: [1],
        parts: [],
      });
      expect(response?.status).toBe(404);
      expect(await response!.json()).toMatchObject({ error: { code: 'not_found' } });
    }
    for (const path of ['/v1/storage/multipart/part-urls', '/v1/storage/multipart/complete', '/v1/storage/multipart/abort']) {
      const response = await postFor(setup, owner.id, path, {
        objectKey: 'other-key.enc',
        uploadId: upload.uploadId,
        partNumbers: [1],
        parts: [],
      });
      expect(response?.status).toBe(404);
    }
  });

  it('rejects tampered, expired, cross-part, cross-upload, and cross-key part tokens', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const first = await createUpload(setup, user.id, 'signed.enc', 8);
    const second = await createUpload(setup, user.id, 'other-signed.enc', 8);
    const response = await partUrls(setup, user.id, 'signed.enc', first.uploadId, [1]);
    const validUrl = new URL(((await response!.json()) as { urls: Array<{ url: string }> }).urls[0].url);
    const tampered = new URL(validUrl);
    tampered.searchParams.set('sig', `${tampered.searchParams.get('sig')}x`);
    const expired = new URL(validUrl);
    expired.searchParams.set('exp', String(Math.floor(Date.now() / 1000) - 1));
    const otherPart = new URL(validUrl);
    otherPart.searchParams.set('n', '2');
    const otherUpload = new URL(validUrl);
    otherUpload.searchParams.set('u', second.uploadId);
    const otherKey = new URL(validUrl);
    otherKey.searchParams.set('k', 'somebody-elses.enc');

    for (const url of [tampered, expired, otherPart, otherUpload, otherKey]) {
      const rejected = await putPart(setup, url.toString(), '4', 'xxxx');
      expect(rejected?.status).toBe(403);
      expect(await rejected!.json()).toMatchObject({ error: { code: 'unauthorized' } });
    }
  });

  it('requires exact Content-Length and rejects missing, incorrect, oversized, and absent bodies', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await createUpload(setup, user.id, 'length.enc', 8);
    const response = await partUrls(setup, user.id, 'length.enc', upload.uploadId, [1]);
    const url = ((await response!.json()) as { urls: Array<{ url: string }> }).urls[0].url;

    for (const rejected of [
      await putPart(setup, url, undefined, 'xxxx'),
      await putPart(setup, url, '3', 'xxx'),
      await putPart(setup, url, '5', 'xxxxx'),
      await putPart(setup, url, '4', null),
    ]) {
      expect(rejected?.status).toBe(400);
      expect(await rejected!.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect(setup.bucket.multipartUploads.get(upload.uploadId)?.parts.size).toBe(0);
  });

  it('deduplicates part-url requests and hides R2 completion failures', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await createUpload(setup, user.id, 'dedupe.enc', 12);
    const urlResponse = await partUrls(setup, user.id, 'dedupe.enc', upload.uploadId, [1, 1, 2, 3, 2]);
    expect(urlResponse?.status).toBe(200);
    const body = await urlResponse!.json() as { urls: Array<{ partNumber: number }> };
    expect(body.urls.map((item) => item.partNumber)).toEqual([1, 2, 3]);

    const complete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey: 'dedupe.enc',
      uploadId: upload.uploadId,
      parts: [
        { partNumber: 1, etag: 'missing-1' },
        { partNumber: 2, etag: 'missing-2' },
        { partNumber: 3, etag: 'missing-3' },
      ],
    });
    expect(complete?.status).toBe(400);
    expect(await complete!.json()).toEqual({
      error: { code: 'invalid_request', message: 'multipart upload could not be completed' },
    });
  });

  it('validates part-number bounds and requires every complete part exactly once in ascending order', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await createUpload(setup, user.id, 'parts.enc', 8);
    for (const partNumbers of [[0], [3], Array.from({ length: 501 }, (_, index) => (index % 2) + 1)]) {
      const response = await partUrls(setup, user.id, 'parts.enc', upload.uploadId, partNumbers);
      expect(response?.status).toBe(400);
    }
    const cases = [
      [],
      [{ partNumber: 1, etag: 'one' }],
      [{ partNumber: 1, etag: 'one' }, { partNumber: 1, etag: 'duplicate' }],
      [{ partNumber: 2, etag: 'two' }, { partNumber: 1, etag: 'one' }],
      [{ partNumber: 1, etag: '' }, { partNumber: 2, etag: 'two' }],
      [{ partNumber: 1, etag: 'x'.repeat(1025) }, { partNumber: 2, etag: 'two' }],
    ];
    for (const parts of cases) {
      const response = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
        objectKey: 'parts.enc', uploadId: upload.uploadId, parts,
      });
      expect(response?.status).toBe(400);
    }
  });

  it('deletes a completed object and marks the upload aborted when its HEAD size differs', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await createUpload(setup, user.id, 'wrong-size.enc', 8);
    const urlResponse = await partUrls(setup, user.id, 'wrong-size.enc', upload.uploadId, [1, 2]);
    const urls = (await urlResponse!.json() as { urls: Array<{ partNumber: number; url: string }> }).urls;
    const parts: Array<{ partNumber: number; etag: string }> = [];
    for (const item of urls) {
      const response = await putPart(setup, item.url, '4', 'xxxx');
      const result = await response!.json() as { etag: string };
      parts.push({ partNumber: item.partNumber, etag: result.etag });
    }
    setup.bucket.completeSizeOverrides.set(upload.uploadId, 99);
    const deleteObject = setup.bucket.delete.bind(setup.bucket);
    let statusAtDelete: string | undefined;
    vi.spyOn(setup.bucket, 'delete').mockImplementation(async (keys) => {
      statusAtDelete = setup.db.multipartUploads.get(upload.uploadId)?.status;
      await deleteObject(keys);
    });

    const complete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey: 'wrong-size.enc', uploadId: upload.uploadId, parts,
    });
    expect(complete?.status).toBe(400);
    expect(await complete!.json()).toMatchObject({ error: { code: 'invalid_request' } });
    expect(statusAtDelete).toBe('pending');
    expect(setup.bucket.objects.has(`u/${user.id}/wrong-size.enc`)).toBe(false);
    expect(setup.db.multipartUploads.get(upload.uploadId)?.status).toBe('aborted');
  });

  it.each(['reserved', 'uploaded'])('preserves a newer %s generation after abort releases a mismatched multipart key', async (state) => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'multipart-replacement.enc';
    const r2Key = `u/${user.id}/${objectKey}`;
    const { uploadId } = await createUpload(setup, user.id, objectKey, 4);
    const partResponse = await partUrls(setup, user.id, objectKey, uploadId, [1]);
    const { urls } = await partResponse!.json() as { urls: Array<{ url: string }> };
    const part = await putPart(setup, urls[0]!.url, '4');
    const { etag } = await part!.json() as { etag: string };
    setup.bucket.completeSizeOverrides.set(uploadId, 99);

    const prepare = setup.db.prepare.bind(setup.db);
    let pendingReads = 0;
    let abortStatus: number | undefined;
    let reservationStatus: number | undefined;
    let putStatus: number | undefined;
    vi.spyOn(setup.db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.includes('WHERE upload_id = ? AND user_id = ? AND object_key = ?') || ++pendingReads !== 2) return statement;
      const first = statement.first.bind(statement);
      statement.first = async <T = Record<string, unknown>>() => {
        // Release the key after the cleanup lookup has seen the pending row.
        const pending = await first<T>();
        const abort = await postFor(setup, user.id, '/v1/storage/multipart/abort', { objectKey, uploadId });
        abortStatus = abort?.status;
        const reservation = await postFor(setup, user.id, '/v1/storage/upload-urls', {
          objects: [{ objectKey, size: 3 }],
        });
        reservationStatus = reservation?.status;
        if (state === 'uploaded' && reservation?.ok) {
          const { urls: replacements } = await reservation.json() as { urls: Array<{ url: string }> };
          putStatus = (await putPart(setup, replacements[0]!.url, '3'))?.status;
        }
        return pending;
      };
      return statement;
    });
    const deleteObject = vi.spyOn(setup.bucket, 'delete');

    const complete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey, uploadId, parts: [{ partNumber: 1, etag }],
    });

    expect(abortStatus).toBe(200);
    expect(reservationStatus).toBe(200);
    if (state === 'uploaded') expect(putStatus).toBe(200);
    expect(deleteObject).not.toHaveBeenCalled();
    expect(complete?.status).toBe(404);
    expect(setup.bucket.objects.get(r2Key)?.size).toBe(state === 'uploaded' ? 3 : 99);
  });

  it('keeps an expired pending key exclusive while multipart completion is in flight', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'expires-during-complete.enc';
    const { uploadId } = await createUpload(setup, user.id, objectKey, 4);
    const response = await partUrls(setup, user.id, objectKey, uploadId, [1]);
    const { urls } = await response!.json() as { urls: Array<{ url: string }> };
    const part = await putPart(setup, urls[0]!.url, '4');
    const { etag } = await part!.json() as { etag: string };
    const resume = setup.bucket.resumeMultipartUpload.bind(setup.bucket);
    const wrapped = vi.spyOn(setup.bucket, 'resumeMultipartUpload').mockImplementation((key, id) => {
      const upload = resume(key, id);
      return {
        ...upload,
        complete: async (parts) => {
          // complete has already passed requireMultipartAccess.
          setup.db.multipartUploads.get(uploadId)!.created_at = new Date(Date.now() - 25 * 3_600_000).toISOString();
          const single = await postFor(setup, user.id, '/v1/storage/upload-urls', { objects: [{ objectKey, size: 4 }] });
          expect(single?.status).toBe(409);
          const otherMultipart = await postFor(setup, user.id, '/v1/storage/multipart/create', { objectKey, size: 4 });
          expect(otherMultipart?.status).toBe(409);
          const commit = await postFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
          expect(commit?.status).toBe(200);
          expect(await commit!.json()).toMatchObject({ missingObjectKeys: [objectKey] });
          expect(setup.db.objectUsage.size).toBe(0);

          // A legacy direct-to-R2 reservation may overlap a pending multipart
          // row created by an earlier API version. It must not finalize either.
          const legacyKey = `${user.id}\0${objectKey}`;
          const r2Key = `u/${user.id}/${objectKey}`;
          const now = new Date();
          setup.reservations.set(legacyKey, {
            user_id: user.id, object_key: objectKey, reserved_size: 4,
            created_at: now.toISOString(), expires_at: new Date(now.getTime() + 60_000).toISOString(),
          });
          setup.bucket.objects.set(r2Key, { size: 4, uploaded: now });
          const legacyCommit = await postFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
          expect(legacyCommit?.status).toBe(409);
          expect(setup.db.objectUsage.size).toBe(0);
          setup.reservations.delete(legacyKey);
          setup.bucket.objects.delete(r2Key);
          return upload.complete(parts);
        },
      };
    });
    try {
      const completed = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
        objectKey, uploadId, parts: [{ partNumber: 1, etag }],
      });
      expect(completed?.status).toBe(200);
    } finally {
      wrapped.mockRestore();
    }
    const committed = await postFor(setup, user.id, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
    expect(committed?.status).toBe(200);
    expect(setup.db.objectUsage.get(`${user.id}\0${objectKey}`)?.size).toBe(4);
  });

  it('reserves recent pending capacity, caps pending uploads at ten, and ignores expired reservations', async () => {
    const setup = makeEnv();
    const nearQuota = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.plus - 10 });
    await createUpload(setup, nearQuota.id, 'reserve-a.enc', 6);
    const overReserved = await postFor(setup, nearQuota.id, '/v1/storage/multipart/create', { objectKey: 'reserve-b.enc', size: 5 });
    expect(overReserved?.status).toBe(413);
    expect(await overReserved!.json()).toMatchObject({ error: { code: 'quota_exceeded' } });

    const capped = setup.db.addUser();
    for (let index = 0; index < 10; index += 1) await createUpload(setup, capped.id, `pending-${index}.enc`, 1);
    const eleventh = await postFor(setup, capped.id, '/v1/storage/multipart/create', { objectKey: 'pending-10.enc', size: 1 });
    expect(eleventh?.status).toBe(429);
    expect(await eleventh!.json()).toMatchObject({ error: { code: 'rate_limited' } });

    const expired = setup.db.addUser({ bytes_used: TEST_PLAN_QUOTA_BYTES.plus - 2 });
    const staleCreatedAt = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000).toISOString();
    for (let index = 0; index < 10; index += 1) {
      const oldId = `old-pending-upload-${index}`;
      setup.db.multipartUploads.set(oldId, {
        upload_id: oldId,
        user_id: expired.id,
        object_key: `old-${index}.enc`,
        size: 500,
        part_size: 4,
        part_count: 125,
        status: 'pending',
        created_at: staleCreatedAt,
      });
    }
    const expiredSinglePut = {
      user_id: expired.id,
      object_key: 'new.enc',
      reserved_size: 100,
      created_at: staleCreatedAt,
      expires_at: new Date(Date.now() - 1).toISOString(),
    };
    setup.reservations.set(`${expired.id}\0new.enc`, expiredSinglePut);
    const afterExpiry = await createUpload(setup, expired.id, 'new.enc', 2);
    expect(afterExpiry.uploadId).toBeTruthy();
    expect(setup.reservations.get(`${expired.id}\0new.enc`)).toEqual(expiredSinglePut);
  });

  it('rejects multipart reservations for finalized keys at every quota boundary', async () => {
    const setup = makeEnv();
    const gib = 1024 ** 3;
    const objectKey = 'large-overwrite.enc';
    for (const { used, requested, status } of [
      { used: 90 * gib, requested: 50 * gib, status: 400 },
      { used: 100 * gib, requested: 50 * gib, status: 400 },
      { used: 90 * gib, requested: 60 * gib, status: 400 },
      { used: 90 * gib + 1, requested: 60 * gib, status: 400 },
    ]) {
      const user = setup.db.addUser({ bytes_used: used });
      setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
        user_id: user.id, object_key: objectKey, size: 50 * gib, updated_at: new Date().toISOString(),
      });
      const response = await postFor(setup, user.id, '/v1/storage/multipart/create', { objectKey, size: requested });
      expect(response?.status).toBe(status);
    }
  });

  it('rejects multipart completion before invoking R2 when the pending key is now finalized', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser({ bytes_used: 4 });
    const objectKey = 'pending-now-finalized.enc';
    const upload = await createUpload(setup, user.id, objectKey, 4);
    const r2Key = `u/${user.id}/${objectKey}`;
    setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
      user_id: user.id, object_key: objectKey, size: 4, updated_at: new Date().toISOString(),
    });
    setup.bucket.objects.set(r2Key, { size: 4 });
    const response = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey, uploadId: upload.uploadId, parts: [{ partNumber: 1, etag: 'fixture' }],
    });
    expect(response?.status).toBe(400);
    expect(await response!.json()).toEqual({
      error: { code: 'invalid_request', message: 'finalized object key cannot be reused' },
    });
    expect(setup.bucket.completedUploadIds).toEqual([]);
    expect(setup.bucket.objects.get(r2Key)?.size).toBe(4);
  });

  it('charges a new multipart reservation against remaining capacity', async () => {
    const setup = makeEnv();
    const gib = 1024 ** 3;
    const user = setup.db.addUser({ bytes_used: 90 * gib });
    const pending = await createUpload(setup, user.id, 'pending.enc', gib);
    const rejected = await postFor(setup, user.id, '/v1/storage/multipart/create', {
      objectKey: 'second.enc', size: 10 * gib,
    });
    expect(rejected?.status).toBe(413);
    expect(await rejected!.json()).toMatchObject({ error: { code: 'quota_exceeded' } });
    expect([...setup.db.multipartUploads.keys()]).toEqual([pending.uploadId]);
    expect(setup.bucket.multipartUploads.size).toBe(1);
    expect(user.bytes_used).toBe(90 * gib);
  });

  it('rechecks multipart capacity atomically when another reservation takes the remaining space', async () => {
    const setup = makeEnv();
    const gib = 1024 ** 3;
    const user = setup.db.addUser({ bytes_used: 90 * gib });
    const now = new Date().toISOString();
    const shrink = await createUpload(setup, user.id, 'pending.enc', gib);
    setup.reservations.set(`${user.id}\0completed-put.enc`, {
      user_id: user.id, object_key: 'completed-put.enc', reserved_size: gib,
      id: 'completed-put', created_at: now, expires_at: now, put_started_at: now, put_at: now,
    });

    const create = setup.bucket.createMultipartUpload.bind(setup.bucket);
    const createSpy = vi.spyOn(setup.bucket, 'createMultipartUpload').mockImplementationOnce(async (key) => {
      const concurrent = await postFor(setup, user.id, '/v1/storage/upload-urls', {
        objects: [{ objectKey: 'concurrent.enc', size: 1 }],
      });
      expect(concurrent?.status).toBe(200);
      return create(key);
    });
    const rejected = await postFor(setup, user.id, '/v1/storage/multipart/create', {
      objectKey: 'racing.enc', size: 8 * gib,
    });
    expect(createSpy).toHaveBeenCalledOnce();
    expect(rejected?.status).toBe(413);
    expect(await rejected!.json()).toMatchObject({ error: { code: 'quota_exceeded' } });
    expect([...setup.db.multipartUploads.keys()]).toEqual([shrink.uploadId]);
    expect(setup.bucket.abortedUploadIds).toHaveLength(1);
    expect(setup.reservations.has(`${user.id}\0concurrent.enc`)).toBe(true);
  });

  it('rejects overwriting a finalized multipart key when already over quota', async () => {
    const setup = makeEnv();
    const gib = 1024 ** 3;
    const user = setup.db.addUser({ bytes_used: 100 * gib + 1 });
    const objectKey = 'old.enc';
    setup.db.objectUsage.set(`${user.id}\0${objectKey}`, {
      user_id: user.id, object_key: objectKey, size: 50 * gib, updated_at: new Date().toISOString(),
    });
    const rejected = await postFor(setup, user.id, '/v1/storage/multipart/create', { objectKey, size: gib });
    expect(rejected?.status).toBe(400);
    expect(await rejected!.json()).toMatchObject({ error: { code: 'invalid_request' } });
    expect(setup.db.multipartUploads.size).toBe(0);
    expect(setup.bucket.multipartUploads.size).toBe(0);
  });

  it('blocks create for inactive subscriptions while allowing abort and missing-id retries', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await createUpload(setup, user.id, 'abort.enc', 2);
    const expiredOnR2 = await createUpload(setup, user.id, 'expired.enc', 2);
    user.subscription_status = 'canceled';
    const blocked = await postFor(setup, user.id, '/v1/storage/multipart/create', { objectKey: 'blocked.enc', size: 2 });
    expect(blocked?.status).toBe(402);

    const blockedPartUrls = await partUrls(setup, user.id, 'abort.enc', upload.uploadId, [1]);
    expect(blockedPartUrls?.status).toBe(402);
    const blockedComplete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey: 'expired.enc', uploadId: expiredOnR2.uploadId, parts: [],
    });
    expect(blockedComplete?.status).toBe(402);

    const aborted = await postFor(setup, user.id, '/v1/storage/multipart/abort', { objectKey: 'abort.enc', uploadId: upload.uploadId });
    expect(aborted?.status).toBe(200);
    expect(setup.db.multipartUploads.get(upload.uploadId)?.status).toBe('aborted');
    expect(setup.bucket.abortedUploadIds).toEqual([upload.uploadId]);

    setup.bucket.missingMultipartUploadIds.add(expiredOnR2.uploadId);
    const missingOnR2 = await postFor(setup, user.id, '/v1/storage/multipart/abort', { objectKey: 'expired.enc', uploadId: expiredOnR2.uploadId });
    expect(missingOnR2?.status).toBe(200);
    expect(setup.db.multipartUploads.get(expiredOnR2.uploadId)?.status).toBe('aborted');

    const repeated = await postFor(setup, user.id, '/v1/storage/multipart/abort', { objectKey: 'missing.enc', uploadId: 'missing-id' });
    expect(repeated?.status).toBe(200);
  });

  it('checks subscription and 24-hour expiration before consuming a multipart part body', async () => {
    const setup = makeEnv();
    const inactive = setup.db.addUser();
    const inactiveUpload = await createUpload(setup, inactive.id, 'inactive-part.enc', 4);
    const inactiveUrls = await partUrls(setup, inactive.id, 'inactive-part.enc', inactiveUpload.uploadId, [1]);
    const inactiveUrl = ((await inactiveUrls!.json()) as { urls: Array<{ url: string }> }).urls[0]!.url;
    inactive.subscription_status = 'canceled';
    const inactiveRequest = new Request(inactiveUrl, {
      method: 'PUT',
      headers: { 'Content-Length': '4' },
      body: 'data',
    });

    const inactiveResponse = await handleStorage(inactiveRequest, setup.env, executionContext());

    expect(inactiveResponse?.status).toBe(402);
    expect(inactiveRequest.bodyUsed).toBe(false);
    expect(setup.bucket.multipartUploads.get(inactiveUpload.uploadId)?.parts.size).toBe(0);

    const expired = setup.db.addUser();
    const expiredUpload = await createUpload(setup, expired.id, 'expired-part.enc', 4);
    const expiredUrls = await partUrls(setup, expired.id, 'expired-part.enc', expiredUpload.uploadId, [1]);
    const expiredUrl = ((await expiredUrls!.json()) as { urls: Array<{ url: string }> }).urls[0]!.url;
    setup.db.multipartUploads.get(expiredUpload.uploadId)!.created_at = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1).toISOString();
    const expiredRequest = new Request(expiredUrl, {
      method: 'PUT',
      headers: { 'Content-Length': '4' },
      body: 'data',
    });

    const expiredResponse = await handleStorage(expiredRequest, setup.env, executionContext());

    expect(expiredResponse?.status).toBe(400);
    expect(expiredRequest.bodyUsed).toBe(false);
    expect(setup.bucket.multipartUploads.get(expiredUpload.uploadId)?.parts.size).toBe(0);
  });

  it('returns an idempotent completion after subscription expiry and the 24-hour window', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const objectKey = 'complete-retry.enc';
    const upload = await createUpload(setup, user.id, objectKey, 4);
    const urlsResponse = await partUrls(setup, user.id, objectKey, upload.uploadId, [1]);
    const url = ((await urlsResponse!.json()) as { urls: Array<{ url: string }> }).urls[0]!.url;
    const partResponse = await putPart(setup, url, '4', 'data');
    const part = await partResponse!.json() as { etag: string };
    const parts = [{ partNumber: 1, etag: part.etag }];
    const completed = await postFor(setup, user.id, '/v1/storage/multipart/complete', { objectKey, uploadId: upload.uploadId, parts });
    expect(completed?.status).toBe(200);

    user.subscription_status = 'canceled';
    setup.db.multipartUploads.get(upload.uploadId)!.created_at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const retry = await postFor(setup, user.id, '/v1/storage/multipart/complete', { objectKey, uploadId: upload.uploadId, parts: [] });

    expect(retry?.status).toBe(200);
    expect(await retry!.json()).toEqual({ size: 4 });
  });

  it('rejects manifest keys on multipart create and rechecks the active manifest at completion', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const activeKey = 'manifest-abcdefghijklmnop.enc';
    setup.manifestStates.set(user.id, { user_id: user.id, version: 1, object_key: activeKey });

    const manifestAlias = await postFor(setup, user.id, '/v1/storage/multipart/create', { objectKey: 'manifest.enc', size: 4 });
    const currentManifest = await postFor(setup, user.id, '/v1/storage/multipart/create', { objectKey: activeKey, size: 4 });
    expect(manifestAlias?.status).toBe(400);
    expect(currentManifest?.status).toBe(400);

    const stagingKey = 'manifest-qrstuvwxyzABCDEF.enc';
    const upload = await createUpload(setup, user.id, stagingKey, 4);
    setup.manifestStates.set(user.id, { user_id: user.id, version: 2, object_key: stagingKey });
    const complete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey: stagingKey, uploadId: upload.uploadId, parts: [],
    });
    expect(complete?.status).toBe(400);
    expect(setup.bucket.completedUploadIds).not.toContain(upload.uploadId);
  });

  it('rejects part-url and complete requests for multipart uploads older than 24 hours', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await createUpload(setup, user.id, 'old.enc', 4);
    setup.db.multipartUploads.get(upload.uploadId)!.created_at = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1).toISOString();

    const urls = await partUrls(setup, user.id, 'old.enc', upload.uploadId, [1]);
    expect(urls?.status).toBe(400);
    expect(await urls!.json()).toMatchObject({ error: { code: 'invalid_request' } });
    const complete = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey: 'old.enc', uploadId: upload.uploadId, parts: [{ partNumber: 1, etag: 'etag' }],
    });
    expect(complete?.status).toBe(400);
    expect(await complete!.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('repairs a pending row after R2 reports NoSuchUpload when the completed object exists', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    const upload = await createUpload(setup, user.id, 'repair.enc', 4);
    setup.bucket.objects.set(`u/${user.id}/repair.enc`, { size: upload.partSize });
    const originalResume = setup.bucket.resumeMultipartUpload.bind(setup.bucket);
    setup.bucket.resumeMultipartUpload = (key, uploadId) => {
      const resumed = originalResume(key, uploadId);
      return {
        ...resumed,
        complete: async () => { throw new Error('NoSuchUpload (10024)'); },
      };
    };

    const response = await postFor(setup, user.id, '/v1/storage/multipart/complete', {
      objectKey: 'repair.enc',
      uploadId: upload.uploadId,
      parts: [{ partNumber: 1, etag: 'already-completed' }],
    });

    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ size: 4 });
    expect(setup.db.multipartUploads.get(upload.uploadId)?.status).toBe('completed');
  });

  it('rejects invalid multipart sizes and object keys', async () => {
    const setup = makeEnv();
    const user = setup.db.addUser();
    for (const [objectKey, size] of [['invalid/key', 1], ['valid.enc', 0], ['valid.enc', MULTIPART_MAX_OBJECT_BYTES + 1]] as const) {
      const response = await postFor(setup, user.id, '/v1/storage/multipart/create', { objectKey, size });
      expect(response?.status).toBe(400);
    }
  });
});
