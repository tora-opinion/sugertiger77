import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { MANIFEST_OBJECT_KEY, MANIFEST_QUOTA_ALLOWANCE_BYTES, MULTIPART_THRESHOLD_BYTES, PLAN_QUOTA_BYTES } from 'r2-vault-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { registerUser } from '../auth/helpers.js';
import { handleStorage } from '../../src/storage/index.js';
import { bearer, executionContext, makeStorageEnv } from './helpers.js';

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
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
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
  const { userId, token } = await registerUser(env, 'sqlite-manifest@example.test');
  const request = (req: Request) => handleStorage(req, env, executionContext());
  const post = async (path: string, body: unknown) => (await request(new Request(`https://api.example.test/v1/storage/${path}`, {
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
  return { sqlite, d1, bucket, userId, post, commit, upload, manifest, syncUsage, usage };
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
  expect((await commit(firstKey, 1)).status).toBe(403);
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
