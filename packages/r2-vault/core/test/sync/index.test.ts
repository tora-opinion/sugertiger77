import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  Classification,
  CryptoApi,
  FileEntry,
  LlmClassifyItem,
  Manifest,
  MasterKey,
} from 'r2-vault-contracts';
import { createApiClient, createSyncEngine, VaultApiError, type VaultApiClient } from '../../src/sync/index.js';

const MANIFEST_OBJECT_KEY: typeof import('r2-vault-contracts').MANIFEST_OBJECT_KEY = 'manifest.enc';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'r2-vault-sync-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function fakeCipher(): CryptoApi {
  const prefix = Buffer.from('fake:');
  return {
    generateRecoveryPhrase: () => 'not-used',
    isValidRecoveryPhrase: () => true,
    masterKeyFromPhrase: () => new Uint8Array([1]),
    objectKeyForPath: (_key: MasterKey, filePath: string) => Buffer.from(filePath).toString('base64url'),
    async *encryptStream(_key, plaintext) {
      yield prefix;
      for await (const bytes of plaintext) yield bytes;
    },
    async *decryptStream(_key, ciphertext) {
      let pending = Buffer.alloc(0);
      let checked = false;
      for await (const bytes of ciphertext) {
        if (checked) {
          yield bytes;
          continue;
        }
        pending = Buffer.concat([pending, Buffer.from(bytes)]);
        if (pending.length < prefix.length) continue;
        if (!pending.subarray(0, prefix.length).equals(prefix)) throw new Error('invalid fake ciphertext');
        const rest = pending.subarray(prefix.length);
        if (rest.length > 0) yield rest;
        pending = Buffer.alloc(0);
        checked = true;
      }
      if (!checked) throw new Error('truncated fake ciphertext');
    },
    async encryptJson(_key, value) {
      return Buffer.concat([prefix, Buffer.from(JSON.stringify(value))]);
    },
    async decryptJson<T>(_key: MasterKey, data: Uint8Array) {
      const bytes = Buffer.from(data);
      if (!bytes.subarray(0, prefix.length).equals(prefix)) throw new Error('invalid fake JSON ciphertext');
      return JSON.parse(bytes.subarray(prefix.length).toString('utf8')) as T;
    },
  };
}

function keepClassification(filePath: string, verdict: Classification['verdict'] = 'keep'): Classification {
  return { path: filePath, verdict, reason: 'personal-file', detail: 'test', confidence: 1, sensitive: false };
}

async function candidate(filePath: string, verdict: Classification['verdict'] = 'keep') {
  const info = await stat(filePath);
  const entry: FileEntry = { path: filePath, size: info.size, mtimeMs: info.mtimeMs, isSymlink: false };
  return { entry, classification: keepClassification(filePath, verdict) };
}

async function collectBody(body: BodyInit | null | undefined): Promise<Buffer> {
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body && Symbol.asyncIterator in Object(body)) {
    const chunks: Buffer[] = [];
    for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(bytes));
    return Buffer.concat(chunks);
  }
  throw new Error('Unexpected fake fetch body');
}

function restoredPath(destDir: string, sourcePath: string): string {
  const portable = sourcePath.replace(/\\/g, '/').replace(/^([A-Za-z]):\//, '$1/').replace(/^\/+/, '');
  return path.join(destDir, ...portable.split('/'));
}

type FakeStorage = {
  objects: Map<string, Buffer>;
  api: VaultApiClient;
  fetch: typeof fetch;
  commits: Array<{ uploaded: string[]; deleted: string[] }>;
  failUploadKeys: Set<string>;
  uploadRequests: Array<Array<{ objectKey: string; size: number }>>;
  putContentLengths: Array<{ objectKey: string; value: string | null }>;
  state: { commitFailuresRemaining: number };
  deleteSourceForKey?: Map<string, string>;
};

function makeFakeStorage(crypto: CryptoApi): FakeStorage {
  const objects = new Map<string, Buffer>();
  const commits: Array<{ uploaded: string[]; deleted: string[] }> = [];
  const failUploadKeys = new Set<string>();
  const uploadRequests: Array<Array<{ objectKey: string; size: number }>> = [];
  const putContentLengths: Array<{ objectKey: string; value: string | null }> = [];
  const state = { commitFailuresRemaining: 0 };
  const deleteSourceForKey = new Map<string, string>();
  const api: VaultApiClient = {
    async uploadUrls(requested) {
      uploadRequests.push(requested.map(({ objectKey, size }) => ({ objectKey, size })));
      return new Map(requested.map(({ objectKey }) => [objectKey, `fake-upload://${objectKey}`]));
    },
    async downloadUrls(keys) {
      return new Map(keys.filter((key) => objects.has(key)).map((key) => [key, `fake-download://${key}`]));
    },
    async commit(uploaded, deleted) {
      commits.push({ uploaded: [...uploaded], deleted: [...deleted] });
      if (state.commitFailuresRemaining > 0) {
        state.commitFailuresRemaining -= 1;
        throw new Error('temporary commit failure');
      }
    },
    async classify(req) {
      return { results: req.items.map((item) => ({ path: item.path, verdict: 'keep' as const, confidence: 1 })) };
    },
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('fake-upload://')) {
      const objectKey = url.slice('fake-upload://'.length);
      putContentLengths.push({ objectKey, value: new Headers(init?.headers).get('content-length') });
      const sourcePath = deleteSourceForKey.get(objectKey);
      if (sourcePath) await rm(sourcePath, { force: true });
      if (failUploadKeys.has(objectKey)) return new Response('failed', { status: 503 });
      const body = await collectBody(init?.body);
      objects.set(objectKey, body);
      return new Response(null, { status: 200 });
    }
    if (url.startsWith('fake-download://')) {
      const objectKey = url.slice('fake-download://'.length);
      const body = objects.get(objectKey);
      return body ? new Response(body as unknown as BodyInit, { status: 200 }) : new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected fake URL: ${url}`);
  };
  return { objects, api, fetch, commits, failUploadKeys, uploadRequests, putContentLengths, state, deleteSourceForKey };
}

function engine(storage: FakeStorage, crypto = fakeCipher(), extra: Partial<Parameters<typeof createSyncEngine>[0]> = {}) {
  return createSyncEngine({
    api: storage.api,
    crypto,
    key: new Uint8Array([1]),
    fetch: storage.fetch,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    ...extra,
  });
}

describe('createApiClient', () => {
  it('batches upload and download URL requests at 500 and merges the maps', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown>; authorization: string | null; method: string | undefined }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ url, body, authorization: new Headers(init?.headers).get('authorization'), method: init?.method });
      const keys = Array.isArray(body.objects)
        ? body.objects.map((object) => (object as { objectKey: string }).objectKey)
        : body.objectKeys as string[];
      return jsonResponse({ urls: keys.map((objectKey) => ({ objectKey, url: `signed://${objectKey}`, expiresAt: '2030-01-01T00:00:00.000Z' })) });
    };
    const client = createApiClient({ baseUrl: 'https://vault.example///', token: 'fake-token', homeDir: '/home/test', fetch, sleep: async () => undefined });
    const objects = Array.from({ length: 1002 }, (_, index) => ({ objectKey: `object-${index}`, size: index }));
    const uploaded = await client.uploadUrls(objects);
    const downloaded = await client.downloadUrls(objects.map(({ objectKey }) => objectKey));

    expect(uploaded.size).toBe(1002);
    expect(downloaded.size).toBe(1002);
    expect(seen.map(({ body }) => Array.isArray(body.objects) ? body.objects.length : (body.objectKeys as string[]).length)).toEqual([500, 500, 2, 500, 500, 2]);
    expect(seen.every(({ url }) => !url.includes('example///'))).toBe(true);
    expect(seen.map(({ url }) => new URL(url).pathname)).toEqual([
      '/v1/storage/upload-urls', '/v1/storage/upload-urls', '/v1/storage/upload-urls',
      '/v1/storage/download-urls', '/v1/storage/download-urls', '/v1/storage/download-urls',
    ]);
    expect(seen.every(({ authorization, method }) => authorization === 'Bearer fake-token' && method === 'POST')).toBe(true);
  });

  it('retries 429, 5xx, and network failures with backoff, but not inactive or quota errors', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const retryingFetch: typeof globalThis.fetch = async () => {
      attempt += 1;
      if (attempt === 1) return jsonResponse({ error: { code: 'rate_limited', message: 'slow down' } }, 429);
      if (attempt === 2) return jsonResponse({ error: { code: 'internal', message: 'temporary' } }, 503);
      if (attempt === 3) throw new Error('temporary network failure');
      return jsonResponse({ urls: [] });
    };
    const retrying = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch: retryingFetch, sleep: async (ms) => { sleeps.push(ms); } });
    await retrying.downloadUrls(['one']);
    expect(attempt).toBe(4);
    expect(sleeps).toEqual([100, 200, 400]);

    for (const code of ['subscription_inactive', 'quota_exceeded'] as const) {
      let calls = 0;
      const failingFetch: typeof globalThis.fetch = async () => {
        calls += 1;
        return jsonResponse({ error: { code, message: 'blocked' } }, 403);
      };
      const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch: failingFetch, sleep: async () => { throw new Error('must not sleep'); } });
      await expect(client.downloadUrls(['one'])).rejects.toMatchObject({ name: 'VaultApiError', code, status: 403 });
      expect(calls).toBe(1);
    }

    const typedFetch: typeof globalThis.fetch = async () => jsonResponse({ error: { code: 'quota_exceeded', message: 'over limit' } }, 402);
    const typedClient = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch: typedFetch });
    await expect(typedClient.downloadUrls(['x'])).rejects.toBeInstanceOf(VaultApiError);
    await expect(typedClient.downloadUrls(['x'])).rejects.toMatchObject({ code: 'quota_exceeded', status: 402, message: 'over limit' });
  });

  it('splits classify requests, sends only contract fields, and round-trips home-relative paths', async () => {
    const outgoing: Array<{ items: unknown[] }> = [];
    const classifyCalls: Array<{ url: string; authorization: string | null; method: string | undefined }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const parsed = JSON.parse(String(init?.body)) as { items: unknown[] };
      outgoing.push(parsed);
      classifyCalls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization'), method: init?.method });
      const items = parsed.items as LlmClassifyItem[];
      return jsonResponse({ results: items.map(({ path: itemPath }) => ({ path: itemPath, verdict: 'keep', confidence: 0.9 })) });
    };
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: 'C:\\Users\\test', fetch });
    const items: LlmClassifyItem[] = Array.from({ length: 205 }, (_, index) => ({
      path: `C:\\Users\\test\\Documents\\${index}.txt`,
      ext: '.txt',
      size: index,
      parentDir: 'C:\\Users\\test\\Documents',
    }));
    const response = await client.classify({ items });

    expect(outgoing.map(({ items: part }) => part.length)).toEqual([100, 100, 5]);
    for (const request of outgoing) {
      for (const rawItem of request.items) {
        expect(Object.keys(rawItem as object).sort()).toEqual(['ext', 'parentDir', 'path', 'size']);
        const item = rawItem as LlmClassifyItem;
        expect(item.path.startsWith('~\\')).toBe(true);
        expect(item.parentDir).toBe('~\\Documents');
      }
    }
    expect(response.results).toHaveLength(205);
    expect(response.results[0]?.path).toBe(items[0]?.path);
    expect(classifyCalls.every(({ url, authorization, method }) => new URL(url).pathname === '/v1/llm/classify'
      && authorization === 'Bearer fake'
      && method === 'POST')).toBe(true);

    let posixRequest: { items: LlmClassifyItem[] } | undefined;
    const posixClient = createApiClient({
      baseUrl: 'https://vault.example',
      token: 'fake',
      homeDir: '/home/test',
      fetch: async (_input, init) => {
        posixRequest = JSON.parse(String(init?.body)) as { items: LlmClassifyItem[] };
        return jsonResponse({ results: posixRequest.items.map((item) => ({ path: item.path, verdict: 'keep', confidence: 1 })) });
      },
    });
    const posixPath = '/home/test/Documents/a.txt';
    const posixResponse = await posixClient.classify({ items: [{ path: posixPath, ext: '.txt', size: 1, parentDir: '/home/test/Documents' }] });
    expect(posixRequest?.items[0]).toEqual({ path: '~/Documents/a.txt', ext: '.txt', size: 1, parentDir: '~/Documents' });
    expect(posixResponse.results[0]?.path).toBe(posixPath);
  });
});

describe('createSyncEngine', () => {
  it('keeps plan() a dry run with no object or manifest writes and no commit', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'planned.txt');
    await writeFile(filePath, 'plan only');
    const storage = makeFakeStorage(fakeCipher());
    const plan = await engine(storage).plan([await candidate(filePath)]);

    expect(plan).toEqual([{ path: filePath, action: 'upload', size: Buffer.byteLength('plan only') }]);
    expect(storage.objects.size).toBe(0);
    expect(storage.uploadRequests).toEqual([]);
    expect(storage.putContentLengths).toEqual([]);
    expect(storage.commits).toEqual([]);
  });

  it('treats a not_found manifest download-url response as an empty manifest', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'no-manifest.txt');
    await writeFile(filePath, 'first sync');
    const storage = makeFakeStorage(fakeCipher());
    storage.api.downloadUrls = async (objectKeys) => {
      if (objectKeys.includes(MANIFEST_OBJECT_KEY)) throw new VaultApiError('not_found', 'manifest does not exist', 404);
      return new Map();
    };
    const plan = await engine(storage).plan([await candidate(filePath)]);

    expect(plan).toEqual([{ path: filePath, action: 'upload', size: Buffer.byteLength('first sync') }]);
  });

  it('uploads encrypted file bytes and an encrypted manifest on the first run', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'first.txt');
    await writeFile(filePath, 'first contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const result = await engine(storage, crypto).run([await candidate(filePath)]);
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);
    const request = storage.uploadRequests.flat().find(({ objectKey: key }) => key === objectKey);
    const put = storage.putContentLengths.find(({ objectKey: key }) => key === objectKey);

    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[filePath]?.objectKey).toBe(objectKey);
    expect(storage.objects.get(objectKey)?.subarray(0, 5).toString()).toBe('fake:');
    expect(storage.objects.get(MANIFEST_OBJECT_KEY)?.subarray(0, 5).toString()).toBe('fake:');
    expect(request?.size).toBe(Buffer.byteLength('first contents') + Buffer.byteLength('fake:'));
    expect(put?.value).toBe(String(Buffer.byteLength('first contents') + Buffer.byteLength('fake:')));
    expect(storage.commits[0]?.uploaded).toContain(objectKey);
    expect(storage.commits[0]?.uploaded).toContain(MANIFEST_OBJECT_KEY);
  });

  it('does not manifest an upload when actual ciphertext length differs from preflight', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'changing-encryption-length.txt');
    await writeFile(filePath, 'content');
    const baseCrypto = fakeCipher();
    let streamCalls = 0;
    const crypto: CryptoApi = {
      ...baseCrypto,
      async *encryptStream(_key, plaintext) {
        streamCalls += 1;
        yield Buffer.from(streamCalls === 1 ? 'fake:' : 'fake:!');
        for await (const bytes of plaintext) yield bytes;
      },
    };
    const storage = makeFakeStorage(crypto);
    const result = await engine(storage, crypto).run([await candidate(filePath)]);
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);

    expect(streamCalls).toBe(2);
    expect(result.failed.some(({ path: failedPath }) => failedPath === filePath)).toBe(true);
    expect(result.manifest.entries[filePath]).toBeUndefined();
    expect(storage.objects.has(MANIFEST_OBJECT_KEY)).toBe(false);
    expect(storage.commits.at(-1)?.uploaded).toContain(objectKey);
    expect(storage.uploadRequests.flat().find(({ objectKey: key }) => key === objectKey)?.size)
      .toBe(Buffer.byteLength('content') + Buffer.byteLength('fake:'));
    expect(storage.putContentLengths.find(({ objectKey: key }) => key === objectKey)?.value)
      .toBe(String(Buffer.byteLength('content') + Buffer.byteLength('fake:')));
  });

  it('does not upload unchanged files on the second run', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'same.txt');
    await writeFile(filePath, 'same');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    await sync.run([await candidate(filePath)]);
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);
    const count = storage.commits.length;
    const result = await sync.run([await candidate(filePath)]);

    expect(result.uploaded).toBe(0);
    expect(result.failed).toEqual([]);
    expect(storage.commits).toHaveLength(count);
    expect(storage.objects.has(objectKey)).toBe(true);
  });

  it('reuploads when file contents change', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'change.txt');
    await writeFile(filePath, 'before');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    await sync.run([await candidate(filePath)]);
    await writeFile(filePath, 'after, longer');
    const result = await sync.run([await candidate(filePath)]);

    expect(result.uploaded).toBe(1);
    expect(storage.commits.at(-1)?.uploaded).toContain(crypto.objectKeyForPath(new Uint8Array([1]), filePath));
    expect(storage.commits.at(-1)?.uploaded).toContain(MANIFEST_OBJECT_KEY);
  });

  it('updates only manifest mtime when contents are unchanged', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'mtime.txt');
    await writeFile(filePath, 'stable contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    const first = await sync.run([await candidate(filePath)]);
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);
    const originalCiphertext = storage.objects.get(objectKey);
    const firstMtime = first.manifest.entries[filePath]?.mtimeMs ?? 0;
    const newer = new Date(firstMtime + 5000);
    await utimes(filePath, newer, newer);
    const changedCandidate = await candidate(filePath);
    const second = await sync.run([changedCandidate]);

    expect(second.uploaded).toBe(0);
    expect(second.manifest.entries[filePath]?.mtimeMs).toBe(changedCandidate.entry.mtimeMs);
    expect(storage.objects.get(objectKey)).toEqual(originalCiphertext);
  });

  it('marks missing entries, deletes after grace, and clears missingSince on reappearance', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'missing.txt');
    await writeFile(filePath, 'exists');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const sync = engine(storage, crypto, { now: () => currentTime, graceDays: 30 });
    await sync.run([await candidate(filePath)]);

    const skipped = await candidate(filePath, 'skip');
    const missing = await sync.run([skipped]);
    expect(missing.manifest.entries[filePath]?.missingSince).toBe(currentTime.toISOString());
    expect((await sync.plan([])).find((item) => item.path === filePath)?.action).toBe('mark-missing');

    const reappeared = await sync.run([await candidate(filePath)]);
    expect(reappeared.manifest.entries[filePath]?.missingSince).toBeUndefined();

    await sync.run([]);
    currentTime = new Date('2026-02-02T00:00:00.000Z');
    expect((await sync.plan([])).find((item) => item.path === filePath)?.action).toBe('delete-expired');
    const deleted = await sync.run([]);
    expect(deleted.manifest.entries[filePath]).toBeUndefined();
    expect(storage.commits.at(-1)?.deleted).toContain(crypto.objectKeyForPath(new Uint8Array([1]), filePath));
  });

  it('keeps successful uploads in the manifest and resumes failed files on the next run', async () => {
    const dir = await makeTempDir();
    const one = path.join(dir, 'one.txt');
    const two = path.join(dir, 'two.txt');
    await writeFile(one, 'one');
    await writeFile(two, 'two');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const keyTwo = crypto.objectKeyForPath(new Uint8Array([1]), two);
    storage.failUploadKeys.add(keyTwo);
    const sync = engine(storage, crypto, { concurrency: 1 });
    const candidates = [await candidate(one), await candidate(two)];
    const first = await sync.run(candidates);

    expect(first.manifest.entries[one]).toBeDefined();
    expect(first.manifest.entries[two]).toBeUndefined();
    expect(first.failed.map(({ path: failedPath }) => failedPath)).toContain(two);
    storage.failUploadKeys.delete(keyTwo);
    const second = await sync.run(candidates);
    expect(second.manifest.entries[two]).toBeDefined();
    expect(second.uploaded).toBe(1);
  });

  it('commits physically uploaded data even when saving the manifest fails', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'manifest-save-fails.txt');
    await writeFile(filePath, 'already in r2');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);
    storage.failUploadKeys.add(MANIFEST_OBJECT_KEY);
    const sync = engine(storage, crypto);
    const candidates = [await candidate(filePath)];
    const first = await sync.run(candidates);

    expect(first.manifest.entries[filePath]).toBeUndefined();
    expect(first.failed.some(({ path: failedPath, error }) => failedPath === filePath && error.includes('Manifest save failed'))).toBe(true);
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(storage.objects.has(MANIFEST_OBJECT_KEY)).toBe(false);
    expect(storage.commits.at(-1)?.uploaded).toContain(objectKey);
    expect(storage.commits.at(-1)?.uploaded).not.toContain(MANIFEST_OBJECT_KEY);

    storage.failUploadKeys.delete(MANIFEST_OBJECT_KEY);
    const second = await sync.run(candidates);
    expect(second.manifest.entries[filePath]).toBeDefined();
    expect(storage.commits.at(-1)?.uploaded).toContain(objectKey);
    expect(storage.commits.at(-1)?.uploaded).toContain(MANIFEST_OBJECT_KEY);
  });

  it('retries a failed commit on the next run in the same engine instance', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'commit-retry.txt');
    await writeFile(filePath, 'saved before commit');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.state.commitFailuresRemaining = 1;
    const sync = engine(storage, crypto);
    const candidates = [await candidate(filePath)];
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);
    const first = await sync.run(candidates);

    expect(first.manifest.entries[filePath]).toBeDefined();
    expect(first.failed.some(({ path: failedPath }) => failedPath === objectKey)).toBe(true);
    expect(storage.objects.has(objectKey)).toBe(true);
    const second = await sync.run(candidates);

    expect(second.uploaded).toBe(0);
    expect(second.failed).toEqual([]);
    expect(storage.commits).toHaveLength(2);
    expect(storage.commits[1]?.uploaded).toContain(objectKey);
    expect(storage.commits[1]?.deleted).toEqual([]);
    await sync.run(candidates);
    expect(storage.commits).toHaveLength(2);
  });

  it('lets a later delete or reupload replace the pending commit state for the same key', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'commit-state.txt');
    await writeFile(filePath, 'state transitions');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.state.commitFailuresRemaining = 3;
    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const sync = engine(storage, crypto, { now: () => currentTime, graceDays: 30 });
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);

    await sync.run([await candidate(filePath)]); // pending uploaded after failed commit
    await sync.run([]); // mark missing; upload remains pending after another failure
    currentTime = new Date('2026-02-02T00:00:00.000Z');
    await sync.run([]); // delete wins over the pending upload
    expect(storage.commits[2]?.deleted).toContain(objectKey);
    expect(storage.commits[2]?.uploaded).not.toContain(objectKey);

    await sync.run([await candidate(filePath)]); // reupload wins over the pending delete
    expect(storage.commits[3]?.uploaded).toContain(objectKey);
    expect(storage.commits[3]?.deleted).not.toContain(objectKey);
  });

  it('restores the original file contents', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'restore.txt');
    const dest = path.join(dir, 'restored');
    await writeFile(source, 'round-trip contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    await sync.run([await candidate(source)]);

    const result = await sync.restore(dest);
    expect(result.restored).toBe(1);
    expect(await readFile(restoredPath(dest, source), 'utf8')).toBe('round-trip contents');
  });

  it('rejects restored plaintext that does not match manifest size or sha256', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'integrity.txt');
    const dest = path.join(dir, 'integrity-restore');
    await writeFile(source, 'expected contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    await sync.run([await candidate(source)]);
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), source);
    storage.objects.set(objectKey, Buffer.concat([Buffer.from('fake:'), Buffer.from('different content')]));

    const result = await sync.restore(dest);
    expect(result.restored).toBe(0);
    expect(result.errors?.[0]?.path).toBe(source);
    expect(result.errors?.[0]?.error).toContain('manifest metadata');
    expect(await readFile(restoredPath(dest, source), 'utf8').catch(() => undefined)).toBeUndefined();
    const files = await readdir(dest, { recursive: true });
    expect(files.some((name) => String(name).endsWith('.tmp'))).toBe(false);
  });

  it('rejects traversal paths and keeps absolute paths under destDir', async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, 'safe');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const traversalKey = crypto.objectKeyForPath(new Uint8Array([1]), '../outside.txt');
    const absoluteKey = crypto.objectKeyForPath(new Uint8Array([1]), '/Users/test/absolute.txt');
    const manifest: Manifest = {
      version: 1,
      generatedAt: '2026-01-01T00:00:00.000Z',
      entries: {
        '../outside.txt': { path: '../outside.txt', objectKey: traversalKey, size: 0, mtimeMs: 0, sha256: '0'.repeat(64), uploadedAt: '2026-01-01T00:00:00.000Z' },
        '/Users/test/absolute.txt': { path: '/Users/test/absolute.txt', objectKey: absoluteKey, size: 0, mtimeMs: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', uploadedAt: '2026-01-01T00:00:00.000Z' },
      },
    };
    storage.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await crypto.encryptJson(new Uint8Array([1]), manifest)));
    storage.objects.set(absoluteKey, Buffer.from('fake:'));
    const result = await engine(storage, crypto).restore(dest);

    expect(result.restored).toBe(1);
    expect(result.errors?.some(({ path: failedPath }) => failedPath === '../outside.txt')).toBe(true);
    expect(await readFile(path.join(dest, 'Users', 'test', 'absolute.txt'), 'utf8')).toBe('');
    expect(await readFile(path.join(dir, 'outside.txt')).catch(() => undefined)).toBeUndefined();
  });

  it('cleans temporary restore output and reports decryption failures', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'bad.txt');
    const dest = path.join(dir, 'restore-fail');
    await writeFile(source, 'encrypted normally');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    await engine(storage, crypto).run([await candidate(source)]);
    const brokenCrypto: CryptoApi = {
      ...crypto,
      async *decryptStream() { throw new Error('fake decryption failed'); },
    };

    const result = await engine(storage, brokenCrypto).restore(dest);
    expect(result.restored).toBe(0);
    expect(result.errors?.[0]?.path).toBe(source);
    expect(await readFile(restoredPath(dest, source), 'utf8').catch(() => undefined)).toBeUndefined();
    const files = await readdir(dest, { recursive: true });
    expect(files.some((name) => String(name).endsWith('.tmp'))).toBe(false);
  });

  it('reports source disappearance during streaming without crashing the run', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'vanish.txt');
    await writeFile(filePath, 'will disappear');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), filePath);
    storage.deleteSourceForKey?.set(objectKey, filePath);
    const result = await engine(storage, crypto).run([await candidate(filePath)]);

    expect(result.failed.some(({ path: failedPath }) => failedPath === filePath)).toBe(true);
    expect(result.manifest.entries[filePath]).toBeUndefined();
    expect(result.uploaded).toBe(0);
  });
});
