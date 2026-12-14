import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { MANIFEST_OBJECT_KEY, MANIFEST_QUOTA_ALLOWANCE_BYTES, MULTIPART_THRESHOLD_BYTES, PLAN_QUOTA_BYTES, multipartPartCount,
  type Classification, type CommitRequest, type Manifest } from 'r2-vault-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { registerUser } from '../auth/helpers.js';
import { handleAuth } from '../../src/auth/index.js';
import { handleStorage, sweepOrphans } from '../../src/storage/index.js';
import { bearer, executionContext, makeStorageEnv, readPutBytes } from './helpers.js';
import { vaultCrypto } from '../../../core/src/crypto/index.js';
import { createApiClient, createFileStateStore, createSyncEngine, type SyncEngineOptions } from '../../../core/src/sync/index.js';
import { createVaultService } from '../../../client/src/service.js';

const apiBase = 'https://api.example.test';

class SqliteStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: SQLInputValue[] = [],
  ) {}

  bind(...params: SQLInputValue[]) {
    return new SqliteStatement(this.db, this.sql, params);
  }

  async first<T>(): Promise<T | null> {
    return (this.execute().results[0] as T | undefined) ?? null;
  }

  async run() { return this.execute(); }
  async all() { return this.execute(); }

  execute() {
    const totalChanges = this.db.prepare('SELECT total_changes() AS total');
    const before = Number(totalChanges.get()?.total);
    const results = this.db.prepare(this.sql).all(...this.params);
    return { success: true, results, meta: { changes: Number(totalChanges.get()?.total) - before } };
  }
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const db of databases.splice(0)) db.close();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeHarness() {
  const sqlite = new DatabaseSync(':memory:');
  databases.push(sqlite);
  const migrations = new URL('../../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort()) {
    sqlite.exec(`BEGIN;\n${readFileSync(new URL(file, migrations), 'utf8')}\nCOMMIT;`);
  }
  const { env, bucket } = makeStorageEnv();
  const d1 = {
    prepare: (sql: string) => new SqliteStatement(sqlite, sql),
    async batch(statements: SqliteStatement[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  env.DB = d1 as unknown as typeof env.DB;
  const identity = { email: 'sqlite-manifest@example.test', password: randomBytes(24).toString('base64url') };
  const { userId, token } = await registerUser(env, identity.email, identity.password);
  const request = async (req: Request) => await handleStorage(req, env, executionContext())
    ?? handleAuth(req, env, executionContext());
  const account = () => handleAuth(new Request(`${apiBase}/v1/me`, { headers: bearer(token) }), env, executionContext());
  const post = async (path: string, body: unknown) => (await request(new Request(`${apiBase}/v1/storage/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...bearer(token) }, body: JSON.stringify(body),
  })))!;
  const commit = (stagingKey: string, baseVersion = 0) => post('commit', {
    uploaded: [], deleted: [], manifest: { stagingKey, baseVersion },
  });
  const upload = async (objectKey: string, size: number) => {
    const reservation = await post('upload-urls', { objects: [{ objectKey, size }] });
    expect(reservation.status).toBe(200);
    const { urls } = await reservation.json() as { urls: [{ url: string }] };
    expect((await request(new Request(urls[0].url, {
      method: 'PUT', headers: { 'Content-Length': String(size) }, body: new Uint8Array(size),
    })))?.status).toBe(200);
  };
  const manifest = () => sqlite.prepare('SELECT version, object_key, object_size FROM manifest_state WHERE user_id = ?').get(userId);
  const syncUsage = () => sqlite.prepare('SELECT sync_count FROM sync_usage WHERE user_id = ?').all(userId);
  const usage = () => sqlite.prepare('SELECT bytes_used FROM users WHERE id = ?').get(userId)?.bytes_used;
  const objectUsage = () => sqlite.prepare('SELECT object_key, size FROM object_usage WHERE user_id = ? ORDER BY object_key').all(userId);
  return { sqlite, d1, env, bucket, userId, token, identity, request, account, post, commit, upload, manifest, syncUsage, usage, objectUsage };
}

async function makeSyncHarness() {
  const harness = await makeHarness();
  const { bucket, token, request } = harness;
  const root = await mkdtemp(path.join(tmpdir(), 'r2-manifest-sqlite-'));
  directories.push(root);
  const bytes = new Map<string, Uint8Array>();
  const put = bucket.put.bind(bucket);
  vi.spyOn(bucket, 'put').mockImplementation(async (key, body) => {
    const data = await readPutBytes(body);
    const result = await put(key, new Response(new Uint8Array(data)).body!);
    bytes.set(key, data);
    return result;
  });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin === apiBase) return (await request(req))!;
    expect(req.method).toBe('GET');
    const r2Key = url.pathname.slice(url.pathname.indexOf('/u/') + 1);
    const data = bytes.get(r2Key);
    return data && bucket.objects.has(r2Key)
      ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 });
  };
  const key = randomBytes(32);
  const engine = (transport = fetch, overrides: Partial<SyncEngineOptions> = {}) => createSyncEngine({
    api: createApiClient({ baseUrl: apiBase, token, fetch: transport, homeDir: root, sleep: async () => {} }),
    fetch: transport, key, crypto: vaultCrypto, ...overrides,
  });
  async function file(name: string, contents: string) {
    const filePath = path.join(root, name);
    await writeFile(filePath, contents);
    const { mtimeMs, size } = await stat(filePath);
    const classification: Classification = {
      path: filePath, verdict: 'keep', reason: 'personal-file', detail: 'fixture', confidence: 1, sensitive: false,
    };
    return { entry: { path: filePath, size, mtimeMs, isSymlink: false }, classification };
  }
  return { ...harness, root, engine, file, fetch };
}

type FencedCommit = CommitRequest & { deleteBaseVersion?: number };

async function commitBody(req: Request): Promise<FencedCommit | undefined> {
  if (new URL(req.url).pathname !== '/v1/storage/commit') return undefined;
  return await req.clone().json() as FencedCommit;
}

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((release) => { resolve = release; });
  return { promise, resolve };
}

async function completeMultipart({ bucket, post }: Awaited<ReturnType<typeof makeHarness>>, objectKey: string, size: number) {
  const created = await post('multipart/create', { objectKey, size });
  expect(created.status).toBe(200);
  const { uploadId, partSize, partCount } = await created.json() as { uploadId: string; partSize: number; partCount: number };
  const pending = bucket.multipartUploads.get(uploadId)!;
  // Populate the R2 mock with uploaded part metadata without allocating hundreds of MiB.
  const parts = Array.from({ length: partCount }, (_, index) => {
    const partNumber = index + 1;
    const etag = `fixture-part-${partNumber}`;
    pending.parts.set(partNumber, { etag, size: Math.min(partSize, size - index * partSize) });
    return { partNumber, etag };
  });
  const completed = await post('multipart/complete', { objectKey, uploadId, parts });
  expect(completed.status).toBe(200);
  expect(await completed.json()).toEqual({ size });
}

const firstKey = 'manifest-abcdefghijklmnop.enc';
const secondKey = 'manifest-qrstuvwxyzABCDEF.enc';

it.each([
  ['free', 'UPLOAD_OPS_LIMIT_FREE', 20_000],
  ['plus', 'UPLOAD_OPS_LIMIT_PLUS', 150_000],
  ['pro', 'UPLOAD_OPS_LIMIT_PRO', 600_000],
  ['ultra', 'UPLOAD_OPS_LIMIT_ULTRA', 3_000_000],
] as const)('exposes the default and valid overrides for %s', async (plan, variable, limit) => {
  const h = await makeHarness();
  h.sqlite.prepare('UPDATE users SET plan = ? WHERE id = ?').run(plan, h.userId);
  for (const value of [undefined, '', '0', '-1', '1.5', '1e3', ' 5 ', '9007199254740992']) {
    h.env[variable] = value;
    expect(await (await h.account())!.json()).toMatchObject({ uploadOps: { used: 0, limit } });
  }
  h.env[variable] = '42';
  expect(await (await h.account())!.json()).toMatchObject({ uploadOps: { used: 0, limit: 42 } });
});

it('admits exactly the monthly PUT limit under concurrent requests and resets at UTC midnight', async () => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  const h = await makeHarness();
  h.env.UPLOAD_OPS_LIMIT_FREE = '2';
  h.env.MANIFEST_OPS_LIMIT = '1';
  const write = vi.spyOn(h.bucket, 'put');
  const reserved = await h.post('upload-urls', {
    objects: ['data-one', 'data-two', 'data-three'].map((objectKey) => ({ objectKey, size: 1 })),
  });
  expect(reserved.status).toBe(200);
  const { urls } = await reserved.json() as { urls: Array<{ url: string }> };
  const put = ({ url }: { url: string }) => h.request(new Request(url, {
    method: 'PUT', headers: { 'Content-Length': '1' }, body: 'x',
  }));
  const results = await Promise.all(urls.map(put));
  expect(results.map((response) => response?.status).sort()).toEqual([200, 200, 403]);
  expect(write).toHaveBeenCalledTimes(2);
  const denied = results.find((response) => response?.status === 403)!;
  expect(await denied.json()).toEqual({
    error: { code: 'upload_limit_exceeded', message: expect.any(String) },
    limitScope: 'data',
    uploadOps: { used: 2, limit: 2, resetsAt: '2027-01-01T00:00:00.000Z' },
  });
  await h.upload(firstKey, 1);
  expect((await h.commit(firstKey)).status).toBe(200);
  expect(h.manifest()?.version).toBe(1);
  expect(await (await h.account())!.json()).toMatchObject({
    uploadOps: { used: 2, limit: 2 },
    manifestUploadOps: { used: 1, limit: 1, resetsAt: '2027-01-01T00:00:00.000Z' },
  });

  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  expect(await (await h.account())!.json()).toMatchObject({
    uploadOps: { used: 0, limit: 2, resetsAt: '2027-02-01T00:00:00.000Z' },
    manifestUploadOps: { used: 0, limit: 1, resetsAt: '2027-02-01T00:00:00.000Z' },
  });
  const deniedIndex = results.indexOf(denied);
  expect((await put(urls[deniedIndex]!))?.status).toBe(200);
});

it.each([undefined, '0', '1e3'] as const)('caps manifest PUTs at the default with MANIFEST_OPS_LIMIT=%s', async (override) => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  const h = await makeHarness();
  h.env.MANIFEST_OPS_LIMIT = override;
  h.sqlite.prepare('INSERT INTO manifest_upload_ops_usage (user_id, month_key, used) VALUES (?, ?, ?)')
    .run(h.userId, '2026-12', 9_999);
  const write = vi.spyOn(h.bucket, 'put');
  const reserved = await h.post('upload-urls', {
    objects: [firstKey, secondKey].map((objectKey) => ({ objectKey, size: 1 })),
  });
  expect(reserved.status).toBe(200);
  const { urls } = await reserved.json() as { urls: Array<{ url: string }> };
  const put = ({ url }: { url: string }) => h.request(new Request(url, {
    method: 'PUT', headers: { 'Content-Length': '1' }, body: 'x',
  }));
  const responses = await Promise.all(urls.map(put));
  expect(responses.map((response) => response?.status).sort()).toEqual([200, 403]);
  expect(write).toHaveBeenCalledTimes(1);
  const denied = responses.find((response) => response?.status === 403)!;
  expect(await denied.json()).toMatchObject({
    error: { code: 'upload_limit_exceeded' },
    limitScope: 'manifest',
    uploadOps: { used: 0, limit: 20_000, resetsAt: '2027-01-01T00:00:00.000Z' },
    manifestUploadOps: { used: 10_000, limit: 10_000, resetsAt: '2027-01-01T00:00:00.000Z' },
  });
  expect(await (await h.account())!.json()).toMatchObject({
    manifestUploadOps: { used: 10_000, limit: 10_000, resetsAt: '2027-01-01T00:00:00.000Z' },
  });
  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  expect((await put(urls[responses.indexOf(denied)]!))?.status).toBe(200);
});

it('refuses data multipart creation while the current month manifest budget is full', async () => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  const h = await makeHarness();
  h.env.MANIFEST_OPS_LIMIT = '1';
  await h.upload(firstKey, 1);
  const create = vi.spyOn(h.bucket, 'createMultipartUpload');
  const body = { objectKey: 'data-multipart', size: 1 };
  const denied = await h.post('multipart/create', body);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({
    error: { code: 'upload_limit_exceeded' },
    limitScope: 'manifest',
    uploadOps: { used: 0, limit: 20_000, resetsAt: '2027-01-01T00:00:00.000Z' },
    manifestUploadOps: { used: 1, limit: 1, resetsAt: '2027-01-01T00:00:00.000Z' },
  });
  expect(create).not.toHaveBeenCalled();
  expect(h.sqlite.prepare('SELECT month_key FROM upload_ops_usage WHERE user_id = ?').all(h.userId)).toEqual([]);
  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  expect((await h.post('multipart/create', body)).status).toBe(200);
  expect(create).toHaveBeenCalledTimes(1);
});

it('shares the manifest PUT budget with multipart creation, part attempts and completion', async () => {
  vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
  const h = await makeHarness();
  h.env.MANIFEST_OPS_LIMIT = '4';
  await h.upload(firstKey, 1);
  const create = vi.spyOn(h.bucket, 'createMultipartUpload');
  const created = await h.post('multipart/create', { objectKey: secondKey, size: 1 });
  expect(created.status).toBe(200);
  const { uploadId } = await created.json() as { uploadId: string };
  const denied = await h.post('multipart/create', { objectKey: 'manifest-xxxxxxxxxxxxxxxx.enc', size: 1 });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: { code: 'upload_limit_exceeded' }, uploadOps: { used: 0, limit: 20_000 } });
  expect(create).toHaveBeenCalledTimes(1);

  const parts = await h.post('multipart/part-urls', { objectKey: secondKey, uploadId, partNumbers: [1] });
  const { urls: [{ url }] } = await parts.json() as { urls: [{ url: string }] };
  const resume = vi.spyOn(h.bucket, 'resumeMultipartUpload');
  const put = () => h.request(new Request(url, { method: 'PUT', headers: { 'Content-Length': '1' }, body: 'x' }));
  const uploaded = await put();
  expect(uploaded?.status).toBe(200);
  expect((await put())?.status).toBe(403);
  expect(resume).toHaveBeenCalledTimes(1);
  const { etag } = await uploaded!.json() as { etag: string };
  const completion = { objectKey: secondKey, uploadId, parts: [{ partNumber: 1, etag }] };
  const resumed = h.bucket.resumeMultipartUpload(`u/${h.userId}/${secondKey}`, uploadId);
  resume.mockReturnValueOnce({ ...resumed, complete: async () => { throw new Error('fake R2 write failure'); } });
  expect((await h.post('multipart/complete', completion)).status).toBe(400);
  const attempts = resume.mock.calls.length;
  expect((await h.post('multipart/complete', completion)).status).toBe(403);
  expect(resume).toHaveBeenCalledTimes(attempts);
  h.env.MANIFEST_OPS_LIMIT = '5';
  expect((await h.post('multipart/complete', completion)).status).toBe(200);
  expect((await h.post('multipart/complete', completion)).status).toBe(200);
  expect(h.bucket.completedUploadIds).toEqual([uploadId]);
  expect((await h.commit(secondKey)).status).toBe(200);
  expect(await (await h.account())!.json()).toMatchObject({ uploadOps: { used: 0, limit: 20_000 } });
});

it('reserves all multipart operations before R2 and prevents a signed part replay from bypassing the cap', async () => {
  vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
  const h = await makeHarness();
  const create = vi.spyOn(h.bucket, 'createMultipartUpload');
  h.env.UPLOAD_OPS_LIMIT_FREE = '3';
  const tooLarge = MULTIPART_THRESHOLD_BYTES + 1;
  expect(multipartPartCount(tooLarge)).toBeGreaterThan(1);
  const denied = await h.post('multipart/create', { objectKey: 'denied-multipart', size: tooLarge });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: { code: 'upload_limit_exceeded' }, uploadOps: { used: 0, limit: 3 } });
  expect(create).not.toHaveBeenCalled();

  const objectKey = 'one-part';
  const created = await h.post('multipart/create', { objectKey, size: 3 });
  expect(created.status).toBe(200);
  const { uploadId, partCount } = await created.json() as { uploadId: string; partCount: number };
  expect(partCount).toBe(1);
  const partUrls = await h.post('multipart/part-urls', { objectKey, uploadId, partNumbers: [1] });
  expect(partUrls.status).toBe(200);
  const { urls: [{ url }] } = await partUrls.json() as { urls: [{ url: string }] };
  const resume = vi.spyOn(h.bucket, 'resumeMultipartUpload');
  const part = (body: string) => h.request(new Request(url, { method: 'PUT', headers: { 'Content-Length': '3' }, body }));
  const responses = await Promise.all([part('abc'), part('def')]);
  const uploaded = responses.find((response) => response?.status === 200);
  const replay = responses.find((response) => response?.status === 403);
  expect(uploaded).toBeDefined();
  expect(await replay?.json()).toMatchObject({ error: { code: 'upload_limit_exceeded' } });
  expect(resume).toHaveBeenCalledTimes(1);
  const { etag } = await uploaded!.json() as { etag: string };
  expect(h.bucket.multipartUploads.get(uploadId)?.parts.size).toBe(1);
  const completion = { objectKey, uploadId, parts: [{ partNumber: 1, etag }] };
  expect((await h.post('multipart/complete', completion)).status).toBe(200);
  expect((await h.post('multipart/complete', completion)).status).toBe(200);
  expect(h.bucket.completedUploadIds).toEqual([uploadId]);
  expect(h.sqlite.prepare('SELECT operation FROM multipart_upload_ops WHERE upload_id = ?').all(uploadId)).toEqual([]);

  await completeMultipart(h, firstKey, 3);
  expect((await h.commit(firstKey)).status).toBe(200);
  expect(await (await h.account())!.json()).toMatchObject({ uploadOps: { used: 3, limit: 3 } });
});

it('recovers a multipart completion already written to R2 after a D1 failure at the exact cap', async () => {
  vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
  const h = await makeHarness();
  h.env.UPLOAD_OPS_LIMIT_FREE = '3';
  const objectKey = 'recover-completion';
  const created = await h.post('multipart/create', { objectKey, size: 1 });
  expect(created.status).toBe(200);
  const { uploadId } = await created.json() as { uploadId: string };
  h.bucket.multipartUploads.get(uploadId)!.parts.set(1, { etag: 'fixture-part', size: 1 });
  const completion = { objectKey, uploadId, parts: [{ partNumber: 1, etag: 'fixture-part' }] };
  vi.spyOn(h.d1, 'batch').mockRejectedValueOnce(new Error('temporary D1 failure'));
  expect((await h.post('multipart/complete', completion)).status).toBe(500);
  expect(h.bucket.completedUploadIds).toEqual([uploadId]);
  expect((await h.post('multipart/complete', completion)).status).toBe(200);
  expect(h.bucket.completedUploadIds).toEqual([uploadId]);
  expect(await (await h.account())!.json()).toMatchObject({ uploadOps: { used: 3, limit: 3 } });
});

it('holds capacity across month-end for already-admitted multipart parts and completion', async () => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  const h = await makeHarness();
  h.env.UPLOAD_OPS_LIMIT_FREE = '3';
  const objectKey = 'month-end';
  const createInR2 = h.bucket.createMultipartUpload.bind(h.bucket);
  vi.spyOn(h.bucket, 'createMultipartUpload').mockImplementationOnce(async (key) => {
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    return createInR2(key);
  });
  const create = await h.post('multipart/create', { objectKey, size: 1 });
  expect(create.status).toBe(200);
  const { uploadId } = await create.json() as { uploadId: string };
  expect(await (await h.account())!.json()).toMatchObject({ uploadOps: { used: 3, limit: 3 } });
  const denied = await h.post('multipart/create', { objectKey: 'new-month-multipart', size: 1 });
  expect(denied.status).toBe(403);
  const parts = await h.post('multipart/part-urls', { objectKey, uploadId, partNumbers: [1] });
  const { urls: [{ url }] } = await parts.json() as { urls: [{ url: string }] };
  const uploaded = await h.request(new Request(url, { method: 'PUT', headers: { 'Content-Length': '1' }, body: 'x' }));
  expect(uploaded?.status).toBe(200);
  const { etag } = await uploaded!.json() as { etag: string };
  expect((await h.post('multipart/complete', { objectKey, uploadId, parts: [{ partNumber: 1, etag }] })).status).toBe(200);
  expect(await (await h.account())!.json()).toMatchObject({ uploadOps: { used: 3, limit: 3 } });
});

it('does not reserve either month if a multipart admission would exceed the next month capacity', async () => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  const h = await makeHarness();
  h.env.UPLOAD_OPS_LIMIT_FREE = '3';
  h.sqlite.prepare('INSERT INTO upload_ops_usage (user_id, month_key, used) VALUES (?, ?, ?)').run(h.userId, '2027-01', 1);
  const create = vi.spyOn(h.bucket, 'createMultipartUpload');
  const denied = await h.post('multipart/create', { objectKey: 'rejected-carry', size: 1 });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({
    error: { code: 'upload_limit_exceeded' },
    limitScope: 'data',
    uploadOps: { used: 1, limit: 3, resetsAt: '2027-02-01T00:00:00.000Z' },
  });
  expect(create).not.toHaveBeenCalled();
  expect(h.sqlite.prepare('SELECT month_key, used FROM upload_ops_usage WHERE user_id = ?').all(h.userId))
    .toEqual([{ month_key: '2027-01', used: 1 }]);
});

it('reports both budgets for the next month blocking a manifest multipart reservation', async () => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  const h = await makeHarness();
  h.env.MANIFEST_OPS_LIMIT = '3';
  h.sqlite.prepare('INSERT INTO manifest_upload_ops_usage (user_id, month_key, used) VALUES (?, ?, ?)').run(h.userId, '2027-01', 1);
  h.sqlite.prepare('INSERT INTO upload_ops_usage (user_id, month_key, used) VALUES (?, ?, ?)').run(h.userId, '2027-01', 7);
  const create = vi.spyOn(h.bucket, 'createMultipartUpload');
  const denied = await h.post('multipart/create', { objectKey: firstKey, size: 1 });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({
    error: { code: 'upload_limit_exceeded' },
    limitScope: 'manifest',
    uploadOps: { used: 7, limit: 20_000, resetsAt: '2027-02-01T00:00:00.000Z' },
    manifestUploadOps: { used: 1, limit: 3, resetsAt: '2027-02-01T00:00:00.000Z' },
  });
  expect(create).not.toHaveBeenCalled();
  expect(h.sqlite.prepare('SELECT month_key, used FROM manifest_upload_ops_usage WHERE user_id = ?').all(h.userId))
    .toEqual([{ month_key: '2027-01', used: 1 }]);
});

it('publishes a partial sync, preserves the old version of a deferred change, and resumes next month', async () => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  const h = await makeSyncHarness();
  h.sqlite.prepare("UPDATE users SET plan = 'plus' WHERE id = ?").run(h.userId);
  h.env.UPLOAD_OPS_LIMIT_PLUS = '3';
  const changed = await h.file('b-changed.txt', 'old contents');
  const unchanged = await h.file('d-unchanged.txt', 'keep contents');
  const engine = h.engine(h.fetch, { concurrency: 1 });
  const baseline = await engine.run([changed, unchanged]);
  expect(baseline.uploaded).toBe(2);
  const original = baseline.manifest.entries[changed.entry.path]!;
  const newFile = await h.file('a-new.txt', 'first new contents');
  const changedFile = await h.file('b-changed.txt', 'replacement contents');
  const deferredFile = await h.file('c-deferred.txt', 'other new contents');
  const candidates = [newFile, changedFile, deferredFile, unchanged];

  const partial = await engine.run(candidates);
  expect(partial.uploaded).toBe(1);
  expect(partial.failed).toEqual([]);
  expect(partial.warnings).toContainEqual({ code: 'upload_limit_exceeded', deferredFiles: 2, limitScope: 'data' });
  expect(partial.manifest.entries[changed.entry.path]).toEqual(original);
  expect(partial.manifest.entries[unchanged.entry.path]).toEqual(baseline.manifest.entries[unchanged.entry.path]);
  expect(partial.manifest.entries[deferredFile.entry.path]).toBeUndefined();
  expect(partial.manifest.entries[newFile.entry.path]).toBeDefined();
  expect(h.bucket.objects.has(`u/${h.userId}/${original.objectKey}`)).toBe(true);
  expect(h.manifest()?.version).toBe(2);

  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  const next = await h.engine(h.fetch, { concurrency: 1 }).run(candidates);
  expect(next.uploaded).toBe(2);
  expect(next.failed).toEqual([]);
  expect(next.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'upload_limit_exceeded' }));
  expect(next.manifest.entries[changed.entry.path]?.objectKey).not.toBe(original.objectKey);
  expect(next.manifest.entries[changed.entry.path]?.versions).toEqual([expect.objectContaining({ objectKey: original.objectKey })]);
  expect(next.manifest.entries[newFile.entry.path]).toEqual(partial.manifest.entries[newFile.entry.path]);
  expect(next.manifest.entries[deferredFile.entry.path]).toBeDefined();
  expect(h.manifest()?.version).toBe(3);
});

it('skips data writes on repeated syncs at the manifest cap, preserves published data, and resumes next month', async () => {
  vi.setSystemTime(new Date('2026-12-31T20:00:00Z'));
  const h = await makeSyncHarness();
  h.sqlite.prepare("UPDATE users SET plan = 'plus' WHERE id = ?").run(h.userId);
  h.env.MANIFEST_OPS_LIMIT = '1';
  const original = await h.file('changed.txt', 'original contents');
  const engine = h.engine(h.fetch, { concurrency: 1 });
  const baseline = await engine.run([original]);
  expect(baseline).toMatchObject({ uploaded: 1, failed: [] });
  const published = h.manifest();
  const stored = h.objectUsage();
  const writes = vi.mocked(h.bucket.put).mock.calls.length;
  const changed = await h.file('changed.txt', 'replacement contents');
  const added = await h.file('new.txt', 'new contents');
  const candidates = [changed, added];

  for (const hour of [21, 22, 23]) {
    vi.setSystemTime(new Date(`2026-12-31T${hour}:00:00Z`));
    const sync = hour === 23 ? h.engine(h.fetch, { concurrency: 1, retentionDays: 7 }) : engine;
    expect(await sync.run(candidates)).toMatchObject({
      uploaded: 0, failed: [], manifest: baseline.manifest,
      warnings: [{ code: 'upload_limit_exceeded', deferredFiles: 2, limitScope: 'manifest' }],
    });
    expect(h.bucket.put).toHaveBeenCalledTimes(writes);
    expect(h.manifest()).toEqual(published);
    expect(h.objectUsage()).toEqual(stored);
    expect(await (await h.account())!.json()).toMatchObject({
      uploadOps: { used: 1 }, manifestUploadOps: { used: 1, limit: 1 },
    });
  }

  vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
  const next = await h.engine(h.fetch, { concurrency: 1 }).run(candidates);
  expect(next).toMatchObject({ uploaded: 2, failed: [] });
  expect(next.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'upload_limit_exceeded' }));
  const oldVersion = baseline.manifest.entries[changed.entry.path]!;
  expect(next.manifest.entries[changed.entry.path]?.versions).toEqual([expect.objectContaining({ objectKey: oldVersion.objectKey })]);
  expect(h.bucket.objects.has(`u/${h.userId}/${oldVersion.objectKey}`)).toBe(true);
  expect(next.manifest.entries[added.entry.path]).toBeDefined();
  expect(h.manifest()?.version).toBe(2);
});

it('releases an abandoned manifest reservation on real SQLite before enforcing the staging allowance', async () => {
  const h = await makeHarness();
  const oldKey = 'manifest-aaaaaaaaaaaaaaaa.enc';
  const newKey = 'manifest-bbbbbbbbbbbbbbbb.enc';
  const oldSize = Math.floor(MANIFEST_QUOTA_ALLOWANCE_BYTES * 34 / 64);
  const newSize = Math.floor(MANIFEST_QUOTA_ALLOWANCE_BYTES * 33 / 64);
  const now = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const expiresAt = new Date(Date.now() - 3_600_000).toISOString();
  h.sqlite.prepare(
    `INSERT INTO upload_reservations (user_id, object_key, reserved_size, created_at, expires_at, id, put_started_at, put_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(h.userId, oldKey, oldSize, now, expiresAt, randomUUID(), now, now);
  h.bucket.objects.set(`u/${h.userId}/${oldKey}`, { size: oldSize, uploaded: new Date() });

  const blocked = await h.post('upload-urls', { objects: [{ objectKey: newKey, size: newSize }] });
  expect(blocked.status).toBe(413);
  const cleanup = await h.post('commit', { uploaded: [], deleted: [oldKey], deleteBaseVersion: 0 });
  expect(cleanup.status).toBe(200);
  expect(h.sqlite.prepare('SELECT object_key FROM upload_reservations WHERE user_id = ? AND object_key = ?').all(h.userId, oldKey)).toEqual([]);
  expect(h.bucket.objects.has(`u/${h.userId}/${oldKey}`)).toBe(false);
  const replacement = await h.post('upload-urls', { objects: [{ objectKey: newKey, size: newSize }] });
  expect(replacement.status).toBe(200);
});

it('keeps an adopted manifest reservation protected on real SQLite', async () => {
  const h = await makeHarness();
  h.sqlite.prepare("UPDATE users SET plan = 'pro' WHERE id = ?").run(h.userId);
  await h.upload(firstKey, 4);
  const generation = h.sqlite.prepare(
    `SELECT object_key, reserved_size, created_at, expires_at, id, put_started_at, put_at
     FROM upload_reservations WHERE user_id = ? AND object_key = ?`,
  ).get(h.userId, firstKey) as {
    object_key: string; reserved_size: number; created_at: string; expires_at: string;
    id: string | null; put_started_at: string | null; put_at: string | null;
  };
  expect((await h.commit(firstKey)).status).toBe(200);
  await h.upload(secondKey, 5);
  expect((await h.commit(secondKey, 1)).status).toBe(200);

  h.sqlite.prepare(
    `INSERT INTO upload_reservations (user_id, object_key, reserved_size, created_at, expires_at, id, put_started_at, put_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(h.userId, generation.object_key, generation.reserved_size, generation.created_at, generation.expires_at,
    generation.id, generation.put_started_at, generation.put_at);
  h.bucket.objects.set(`u/${h.userId}/${firstKey}`, { size: 4, uploaded: new Date() });
  const cleanup = await h.post('commit', { uploaded: [], deleted: [firstKey], deleteBaseVersion: 2 });

  expect(cleanup.status).toBe(200);
  expect(h.sqlite.prepare('SELECT object_key FROM upload_reservations WHERE user_id = ? AND object_key = ?').all(h.userId, firstKey))
    .toEqual([{ object_key: firstKey }]);
  expect(h.bucket.objects.has(`u/${h.userId}/${firstKey}`)).toBe(true);
});

it('fences a concurrent publication after cancellation removes its reservation on real SQLite', async () => {
  const h = await makeHarness();
  await h.upload(firstKey, 4);
  const head = h.bucket.head.bind(h.bucket);
  let cancellation: Promise<Response> | undefined;
  vi.spyOn(h.bucket, 'head').mockImplementation(async (key) => {
    const object = await head(key);
    if (key === `u/${h.userId}/${firstKey}` && cancellation === undefined) {
      cancellation = h.post('commit', { uploaded: [], deleted: [firstKey], deleteBaseVersion: 0 });
      expect((await cancellation).status).toBe(200);
    }
    return object;
  });

  const publication = await h.commit(firstKey);

  expect(publication.status).toBe(409);
  expect(h.manifest()).toBeUndefined();
  expect(h.sqlite.prepare('SELECT object_key FROM upload_reservations WHERE user_id = ? AND object_key = ?').all(h.userId, firstKey)).toEqual([]);
  expect(h.bucket.objects.has(`u/${h.userId}/${firstKey}`)).toBe(false);
});

it.each(['adoption first', 'deletion first'] as const)('fences a stale sync process after lock takeover (%s)', async (order) => {
  const h = await makeSyncHarness();
  const statePath = path.join(h.root, 'sync-state.json');
  const stateStore = () => createFileStateStore(statePath);
  const file = await h.file('race.txt', 'Recoverable encrypted backup');
  const beforeAdoption = gate<string>();
  const resumeA = gate<void>();
  let uploadedKey: string | undefined;
  let adoptionStatus: number | undefined;
  let takeoverDeletes = 0;
  const a = h.engine(async (input, init) => {
    const req = new Request(input, init);
    const commit = await commitBody(req);
    if (commit?.uploaded.length) {
      uploadedKey = commit.uploaded[0];
    }
    if (commit?.manifest) {
      expect(uploadedKey).toBeDefined();
      beforeAdoption.resolve(uploadedKey!);
      await resumeA.promise;
    }
    const response = await h.fetch(req);
    if (commit?.manifest) adoptionStatus = response.status;
    return response;
  }, { stateStore: stateStore() });
  const b = h.engine(async (input, init) => {
    const req = new Request(input, init);
    const commit = await commitBody(req);
    if (commit?.deleted.length) takeoverDeletes += 1;
    return h.fetch(req);
  }, { stateStore: stateStore() });

  const runA = a.run([file]);
  const objectKey = await Promise.race([beforeAdoption.promise, runA.then(() => { throw new Error('Adoption did not pause'); })]);
  const r2Key = `u/${h.userId}/${objectKey}`;
  try {
    // Every upload is journaled with its path and content before the data commit.
    expect((await stateStore().load()).unpublishedUploads).toEqual([[objectKey, expect.objectContaining({
      path: file.entry.path, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    })]]);
    expect(h.objectUsage()).toMatchObject([{ object_key: objectKey }]);
    await expect(b.cleanupPendingUploads()).rejects.toThrow('Sync state is locked');
    const stale = new Date(Date.now() - 601_000);
    await utimes(`${statePath}.lock`, stale, stale);
    // A process that takes over the lock keeps a committed upload whose path and content are journaled.
    await b.cleanupPendingUploads();
    expect(takeoverDeletes).toBe(0);
    expect(h.bucket.objects.has(r2Key)).toBe(true);
    // A request already past the local state save still relies on the server fence.
    const staleDelete = () => h.post('commit', { uploaded: [], deleted: [objectKey], deleteBaseVersion: 0 });
    if (order === 'adoption first') {
      resumeA.resolve();
      await expect(runA).rejects.toThrow('Sync state lock was lost');
      expect((await staleDelete()).status).toBe(409);
      expect(adoptionStatus).toBe(200);
      expect(h.manifest()).toMatchObject({ version: 1 });
      expect(h.syncUsage()).toEqual([{ sync_count: 1 }]);
      expect(h.objectUsage()).toMatchObject([{ object_key: objectKey }]);
      expect(h.bucket.objects.has(r2Key)).toBe(true);
      expect(await b.restore(path.join(h.root, 'restored'))).toEqual({ restored: 1 });
    } else {
      expect((await staleDelete()).status).toBe(200);
      resumeA.resolve();
      await expect(runA).rejects.toThrow('Sync state lock was lost');
      expect(adoptionStatus).toBe(409);
      expect(h.manifest()).toBeUndefined();
      expect(h.syncUsage()).toEqual([]);
      expect(h.objectUsage()).toEqual([]);
      expect(h.bucket.objects.has(r2Key)).toBe(false);
    }
  } finally {
    resumeA.resolve();
    await Promise.allSettled([runA]);
  }
});

it.each(['resume the original stage', 'reclaim when the stage is missing'] as const)('recovers an undelivered publication with only 170 bytes free (%s)', async (recovery) => {
  const h = await makeSyncHarness();
  const statePath = path.join(h.root, 'sync-state.json');
  const file = await h.file('unfinished.txt', 'a'.repeat(512));
  const stateStore = () => createFileStateStore(statePath);
  const interrupted = h.engine(async (input, init) => {
    const req = new Request(input, init);
    if ((await commitBody(req))?.manifest) throw new Error('Disconnected before manifest commit reached the server');
    return h.fetch(req);
  }, { stateStore: stateStore() });
  expect(await interrupted.run([file])).toMatchObject({ uploaded: 0, failed: [{ error: expect.stringContaining('Disconnected') }] });
  const persisted = await stateStore().load();
  const pending = persisted.pendingManifest!;
  expect(pending).toMatchObject({ baseVersion: 0, deletionEpoch: 0, stagingKey: expect.stringMatching(/^manifest-/) });
  const [data] = h.objectUsage();
  expect(persisted.unpublishedUploads).toEqual([[data.object_key, expect.objectContaining({
    path: file.entry.path, sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  })]]);
  const size = Number(data.size);
  expect(size).toBeGreaterThan(170);
  h.sqlite.prepare('UPDATE users SET bytes_used = ? WHERE id = ?').run(PLAN_QUOTA_BYTES.free - 170, h.userId);
  const probe = await h.post('upload-urls', { objects: [{ objectKey: 'fresh-data.enc', size }] });
  expect(probe.status).toBe(413);
  expect(h.manifest()).toBeUndefined();
  expect(h.syncUsage()).toEqual([]);

  if (recovery === 'reclaim when the stage is missing') h.bucket.objects.delete(`u/${h.userId}/${pending.stagingKey}`);
  const restarted = h.engine(h.fetch, { stateStore: stateStore() });
  const recovered = await restarted.run([file]);
  expect(recovered).toMatchObject({ uploaded: 1, failed: [] });
  const recoveredKey = recovered.manifest.entries[file.entry.path].objectKey;
  // The committed upload is journaled with its content, so both recoveries publish the same object.
  expect(recoveredKey).toBe(data.object_key);
  expect(h.bucket.objects.has(`u/${h.userId}/${data.object_key}`)).toBe(true);
  if (recovery === 'resume the original stage') {
    expect(h.manifest()).toMatchObject({ version: 1, object_key: pending.stagingKey });
  } else {
    expect(h.manifest()).toMatchObject({ version: 1 });
  }
  expect(h.objectUsage()).toEqual([{ object_key: recoveredKey, size }]);
  expect(h.syncUsage()).toEqual([{ sync_count: 1 }]);
  expect(await stateStore().load()).not.toHaveProperty('pendingManifest');
  expect(await restarted.restore(path.join(h.root, 'restored'))).toEqual({ restored: 1 });
});

it.each([false, true])('matches a lost adoption response after a newer version (sweep: %s)', async (sweep) => {
  const h = await makeSyncHarness();
  h.sqlite.prepare("UPDATE users SET plan = 'pro' WHERE id = ?").run(h.userId);
  const statePath = path.join(h.root, 'sync-state.json');
  const first = await h.file('device-a.txt', 'first backup');
  const second = await h.file('device-b.txt', 'second backup');
  let adoption: FencedCommit | undefined;
  const a = h.engine(async (input, init) => {
    const req = new Request(input, init);
    const body = await commitBody(req);
    if (!body?.manifest) return h.fetch(req);
    if (!adoption) {
      const response = await h.fetch(req);
      expect(await response.json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
      adoption = body;
    }
    throw new Error('Response lost');
  }, { stateStore: createFileStateStore(statePath) });
  expect((await a.run([first])).failed[0]?.error).toContain('Response lost');
  expect(await h.engine().run([second])).toMatchObject({ uploaded: 1, failed: [] });
  expect(h.manifest()).toMatchObject({ version: 2 });
  expect(h.bucket.objects.has(`u/${h.userId}/${adoption!.manifest!.stagingKey}`)).toBe(false);
  expect(h.sqlite.prepare('SELECT 1 FROM upload_reservations WHERE user_id = ? AND object_key = ?')
    .get(h.userId, adoption!.manifest!.stagingKey)).toBeUndefined();
  if (sweep) {
    await sweepOrphans(h.env, new Date(Date.now() + 365 * 24 * 60 * 60 * 1000));
  }
  const replay = await h.post('commit', adoption);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
  const restarted = h.engine(h.fetch, { stateStore: createFileStateStore(statePath) });
  expect(Object.keys((await restarted.run([first])).manifest.entries).sort()).toEqual([first.entry.path, second.entry.path].sort());
  expect(h.objectUsage()).toHaveLength(2);
  expect(h.syncUsage()).toEqual([{ sync_count: 2 }]);
});

it.each(['empty scan', 'all reads fail'] as const)('does not consume the first Free sync with seven-day retention (%s)', async (scenario) => {
  const h = await makeSyncHarness();
  const files = [];
  if (scenario === 'all reads fail') {
    const file = await h.file('missing.txt', 'disappeared after scan');
    await rm(file.entry.path);
    files.push(file);
  }
  const sync = h.engine(h.fetch, { retentionDays: 7 });
  const result = await sync.run(files);
  expect(result.uploaded).toBe(0);
  expect(result.failed).toHaveLength(files.length);
  expect(h.manifest()).toBeUndefined();
  expect(h.syncUsage()).toEqual([]);
  const file = await h.file('first.txt', 'First successful backup');
  expect(await sync.run([file])).toMatchObject({ uploaded: 1, failed: [], manifest: { retentionDays: 7 } });
  expect(h.syncUsage()).toEqual([{ sync_count: 1 }]);
});

it('reports an initial SQLite adoption with the sync trigger as applied and accepts a lost-response retry', async () => {
  const { sqlite, userId, upload, commit, manifest, syncUsage, usage } = await makeHarness();
  await upload(firstKey, 4);
  const first = await commit(firstKey);
  expect(first.status).toBe(200);
  expect(await first.clone().json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
  expect(manifest()).toEqual({ version: 1, object_key: firstKey, object_size: 4 });
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
  expect(sqlite.prepare('SELECT object_key FROM upload_reservations WHERE user_id = ?').all(userId)).toEqual([]);

  const retry = await commit(firstKey);
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
  expect(usage()).toBe(4);
  expect((await commit(firstKey, 1)).status).toBe(400);
});

it.each([
  [secondKey, ['applied', 'conflict']],
  [firstKey, ['applied', 'applied']],
])('serializes simultaneous Free commits on real SQLite with second staging key %s', async (otherKey, statuses) => {
  const { bucket, userId, upload, commit, manifest, syncUsage, usage } = await makeHarness();
  await upload(firstKey, 4);
  if (otherKey !== firstKey) await upload(otherKey, 5);

  let arrivals = 0;
  let release = () => {};
  const bothRead = new Promise<void>((resolve) => { release = resolve; });
  const originalHead = bucket.head.bind(bucket);
  vi.spyOn(bucket, 'head').mockImplementation(async (key) => {
    const object = await originalHead(key);
    if (key === `u/${userId}/${firstKey}` || key === `u/${userId}/${otherKey}`) {
      if (++arrivals === 2) release();
      await bothRead;
    }
    return object;
  });

  const responses = await Promise.all([commit(firstKey), commit(otherKey)]);
  expect(responses.map(({ status }) => status)).toEqual([200, 200]);
  const results = await Promise.all(responses.map((response) => response.json() as Promise<{
    manifest: { status: string; version: number };
  }>));
  expect(results.map(({ manifest: value }) => value.status).sort()).toEqual(statuses);
  expect(results.map(({ manifest: value }) => value.version)).toEqual([1, 1]);
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
  const winner = results[0].manifest.status === 'applied' ? firstKey : otherKey;
  const size = winner === firstKey ? 4 : 5;
  expect(manifest()).toEqual({ version: 1, object_key: winner, object_size: size });
  expect(usage()).toBe(size);
  expect(bucket.objects.has(`u/${userId}/${winner}`)).toBe(true);
  if (otherKey !== firstKey) {
    const loser = winner === firstKey ? otherKey : firstKey;
    expect(bucket.objects.has(`u/${userId}/${loser}`)).toBe(false);
  }
});

it.each(['plan downgrade', 'usage increase'] as const)('rejects an oversized completed multipart manifest after a %s', async (change) => {
  const harness = await makeHarness();
  const { sqlite, d1, bucket, userId, upload, commit, manifest, syncUsage, usage } = harness;
  const mib = 1024 ** 2;
  const quota = PLAN_QUOTA_BYTES.plus;
  const size = 200 * mib;
  const initialPlan = change === 'plan downgrade' ? 'pro' : 'plus';
  const initialUsage = change === 'plan downgrade' ? quota - 50 * mib : quota - size;
  const updateUsage = sqlite.prepare('UPDATE users SET plan = ?, bytes_used = ? WHERE id = ?');
  updateUsage.run(initialPlan, initialUsage - 4, userId);
  await upload(firstKey, 4);
  expect(await (await commit(firstKey)).json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });

  await completeMultipart(harness, secondKey, size);

  // Interleave the change after the data commit batch and before the manifest CAS batch.
  const batch = d1.batch.bind(d1);
  vi.spyOn(d1, 'batch').mockImplementationOnce(async (statements) => {
    const results = await batch(statements);
    updateUsage.run('plus', quota - 50 * mib, userId);
    return results;
  });
  const result = await commit(secondKey, 1);
  expect(result.status).toBe(413);
  expect(await result.json()).toMatchObject({ error: { code: 'quota_exceeded' } });
  expect(manifest()).toEqual({ version: 1, object_key: firstKey, object_size: 4 });
  expect(bucket.objects.has(`u/${userId}/${firstKey}`)).toBe(true);
  expect(usage()).toBe(quota - 50 * mib);
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
});

it('adopts a manifest at the special allowance boundary when the paid plan is full', async () => {
  const harness = await makeHarness();
  const { sqlite, bucket, userId, upload, commit, manifest, syncUsage, usage } = harness;
  const quota = PLAN_QUOTA_BYTES.plus;
  const size = MANIFEST_QUOTA_ALLOWANCE_BYTES;
  sqlite.prepare("UPDATE users SET plan = 'plus', bytes_used = ? WHERE id = ?").run(quota - 4, userId);
  await upload(firstKey, 4);
  expect((await commit(firstKey)).status).toBe(200);
  await completeMultipart(harness, secondKey, size);

  const replaced = await commit(secondKey, 1);
  expect(replaced.status).toBe(200);
  expect(await replaced.json()).toMatchObject({ manifest: { status: 'applied', version: 2 } });
  expect(manifest()).toEqual({ version: 2, object_key: secondKey, object_size: size });
  expect(bucket.objects.has(`u/${userId}/${firstKey}`)).toBe(false);
  expect(usage()).toBe(quota + size - 4);
  expect(syncUsage()).toEqual([{ sync_count: 2 }]);
});

it('checks the current Free monthly limit in the adoption transaction after a Pro downgrade', async () => {
  const { sqlite, d1, bucket, userId, upload, commit, manifest, syncUsage, usage } = await makeHarness();
  const setPlan = sqlite.prepare('UPDATE users SET plan = ?, subscription_status = ? WHERE id = ?');
  setPlan.run('pro', 'active', userId);
  await upload(firstKey, 4);
  expect((await commit(firstKey)).status).toBe(200);
  await upload(secondKey, 5);

  const batch = d1.batch.bind(d1);
  vi.spyOn(d1, 'batch').mockImplementationOnce(async (statements) => {
    const results = await batch(statements);
    setPlan.run('free', 'active', userId);
    return results;
  });
  const blocked = await commit(secondKey, 1);
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ error: { code: 'sync_limit_exceeded' } });
  expect(manifest()).toEqual({ version: 1, object_key: firstKey, object_size: 4 });
  expect(bucket.objects.has(`u/${userId}/${firstKey}`)).toBe(true);
  expect(usage()).toBe(4);
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
  const replay = await commit(firstKey);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ manifest: { status: 'applied', version: 1 } });
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
});

it('preserves manifest download, deletion-only commit and multipart abort after Free exhausts its monthly allotment', async () => {
  const { sqlite, bucket, userId, post, upload, commit, manifest, syncUsage, usage } = await makeHarness();
  const dataKey = 'unpublished-data.enc';
  const pendingKey = 'pending-data.enc';
  const pending = await post('multipart/create', { objectKey: pendingKey, size: MULTIPART_THRESHOLD_BYTES + 1 });
  expect(pending.status).toBe(200);
  const { uploadId } = await pending.json() as { uploadId: string };
  await upload(dataKey, 7);
  expect((await post('commit', { uploaded: [dataKey], deleted: [] })).status).toBe(200);
  await upload(firstKey, 4);
  expect((await commit(firstKey)).status).toBe(200);
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
  expect(usage()).toBe(11);
  const blocked = await post('upload-urls', { objects: [{ objectKey: secondKey, size: 4 }] });
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ error: { code: 'sync_limit_exceeded' } });

  const download = await post('download-urls', { objectKeys: [MANIFEST_OBJECT_KEY] });
  expect(download.status).toBe(200);
  expect(await download.json()).toMatchObject({ manifestVersion: 1, urls: [{ objectKey: MANIFEST_OBJECT_KEY }] });
  expect((await post('commit', { uploaded: [], deleted: [dataKey] })).status).toBe(200);
  expect(bucket.objects.has(`u/${userId}/${dataKey}`)).toBe(false);
  expect(sqlite.prepare('SELECT object_key FROM object_usage WHERE user_id = ?').all(userId)).toEqual([]);
  expect(usage()).toBe(4);
  expect((await post('multipart/abort', { objectKey: pendingKey, uploadId })).status).toBe(200);
  expect(bucket.abortedUploadIds).toContain(uploadId);
  expect(sqlite.prepare('SELECT status FROM multipart_uploads WHERE upload_id = ?').get(uploadId)).toEqual({ status: 'aborted' });
  expect(manifest()).toEqual({ version: 1, object_key: firstKey, object_size: 4 });
  expect(syncUsage()).toEqual([{ sync_count: 1 }]);
});

it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
  'reclaims only eligible tombstones in the same month after a quota-blocked Free backup uses its sync',
  async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-28T12:00:00Z'));
      const h = await makeSyncHarness();
      const scanRoot = path.join(h.root, 'scan');
      const otherRoot = path.join(h.root, 'other');
      await mkdir(scanRoot);
      await mkdir(otherRoot);
      const eligiblePath = path.join(scanRoot, 'eligible.jpg');
      const changedPath = path.join(scanRoot, 'changed.jpg');
      const outsidePath = path.join(otherRoot, 'outside.jpg');
      const paths = [eligiblePath, changedPath, outsidePath];

      const storageWrites: Array<{ endpoint: string; commit?: FencedCommit }> = [];
      const transport: typeof globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        const endpoint = new URL(req.url).pathname;
        if (req.method === 'PUT' || (endpoint.startsWith('/v1/storage/') && endpoint !== '/v1/storage/download-urls')) {
          storageWrites.push({ endpoint, commit: await commitBody(req) });
        }
        return h.fetch(req);
      };
      const secrets = new Map<string, Uint8Array>([['session-token', new TextEncoder().encode(h.token)]]);
      const makeService = (name: string) => createVaultService({
        dataDir: path.join(h.root, name),
        defaultApiUrl: apiBase, homeDir: h.root, fetch: transport,
        secrets: {
          async get(key) { return secrets.get(key) ?? null; },
          async set(key, value) { secrets.set(key, value); },
          async delete(key) { secrets.delete(key); },
        },
      });
      const service = makeService('client');
      await service.updateConfig({ roots: [scanRoot, otherRoot], include: ['**/*.jpg'] });
      const { recoveryPhrase } = await service.beginKeySetup();
      await service.confirmRecoveryPhrase(recoveryPhrase);
      const manifestKey = vaultCrypto.masterKeyFromPhrase(recoveryPhrase);
      async function readPublished() {
        const urls = await h.post('download-urls', { objectKeys: [MANIFEST_OBJECT_KEY] });
        const { urls: [{ url }] } = await urls.json() as { urls: [{ url: string }] };
        const blob = new Uint8Array(await (await h.fetch(url)).arrayBuffer());
        return vaultCrypto.decryptJson<Manifest>(manifestKey, blob);
      }
      for (const filePath of paths) await writeFile(filePath, 'original fixture contents');
      h.sqlite.prepare("UPDATE users SET plan = 'pro' WHERE id = ?").run(h.userId);
      expect(await service.backup()).toMatchObject({ uploaded: 3, failed: [] });
      const original = await readPublished();
      vi.setSystemTime(new Date('2026-03-29T12:00:00Z'));
      for (const filePath of paths) await writeFile(filePath, 'current fixture contents');
      expect(await service.backup()).toMatchObject({ uploaded: 3, failed: [] });

      vi.setSystemTime(new Date('2026-04-01T12:00:00Z'));
      // SQLite's 'now' uses the real clock, so move the setup syncs to the previous test month.
      h.sqlite.prepare("UPDATE sync_usage SET month_key = '2026-03' WHERE user_id = ?").run(h.userId);
      h.sqlite.prepare("UPDATE users SET plan = 'free', bytes_used = ? WHERE id = ?").run(PLAN_QUOTA_BYTES.free, h.userId);
      const newPath = path.join(scanRoot, 'new.jpg');
      await writeFile(newPath, 'new fixture contents');
      expect(await service.backup()).toMatchObject({ uploaded: 0, failed: [{ path: newPath }] });
      const manifest = h.manifest();
      const published = await readPublished();
      expect(published.pendingDeleted?.map(({ path }) => path).sort()).toEqual([...paths].sort());
      const before = await service.getAccount();
      expect(before.limits).toMatchObject({ monthlySyncLimit: 1, syncsUsedThisMonth: 1 });
      const keyOf = (filePath: string) => original.entries[filePath]!.objectKey;
      const oldObjectSize = h.bucket.objects.get(`u/${h.userId}/${keyOf(eligiblePath)}`)!.size;

      await service.updateConfig({ roots: [scanRoot] });
      await writeFile(changedPath, 'local contents absent from the published manifest');
      storageWrites.length = 0;
      vi.setSystemTime(new Date('2026-04-07T12:00:00Z'));
      await service.signIn(h.identity);
      await expect(service.backup()).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
      expect(storageWrites).toEqual([]);
      expect(h.usage()).toBe(before.usage.bytesUsed);

      vi.setSystemTime(new Date('2026-04-08T12:00:01Z'));
      await expect(service.backup()).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
      const cleanup = { endpoint: '/v1/storage/commit', commit: {
        uploaded: [], deleted: [keyOf(eligiblePath)], deleteBaseVersion: 3,
      } };
      expect(storageWrites).toEqual([cleanup]);
      expect(h.bucket.objects.has(`u/${h.userId}/${keyOf(eligiblePath)}`)).toBe(false);
      for (const filePath of [changedPath, outsidePath]) {
        expect(h.bucket.objects.has(`u/${h.userId}/${keyOf(filePath)}`)).toBe(true);
      }
      for (const { objectKey } of Object.values(published.entries)) {
        expect(h.bucket.objects.has(`u/${h.userId}/${objectKey}`)).toBe(true);
      }
      const after = await service.getAccount();
      expect(after.usage.bytesUsed).toBe(before.usage.bytesUsed - oldObjectSize);
      expect(after.limits.syncsUsedThisMonth).toBe(1);
      expect(h.manifest()).toEqual(manifest);

      const fresh = makeService('fresh-client');
      await fresh.updateConfig({ roots: [scanRoot], include: ['**/*.jpg'] });
      await expect(fresh.backup()).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
      expect(storageWrites).toEqual([cleanup, cleanup]);
      expect(h.usage()).toBe(after.usage.bytesUsed);
      expect(h.manifest()).toEqual(manifest);
      expect((await fresh.getAccount()).limits.syncsUsedThisMonth).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  },
);
