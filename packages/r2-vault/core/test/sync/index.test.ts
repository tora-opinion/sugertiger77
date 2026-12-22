import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MULTIPART_THRESHOLD_BYTES } from 'r2-vault-contracts';
import type {
  Classification,
  CryptoApi,
  DownloadUrlsResponse,
  FileEntry,
  LlmClassifyItem,
  LlmClassifyRequest,
  LlmClassifyResponse,
  Manifest,
  ManifestEntry,
  MasterKey,
  MultipartCompleteRequest,
} from 'r2-vault-contracts';
import {
  createApiClient,
  createFileStateStore,
  createSyncEngine,
  VaultApiError,
  type DownloadUrlMap,
  type ManifestCommitRequest,
  type VaultApiClient,
} from '../../src/sync/index.js';
import { createClassifier } from '../../src/classify/index.js';

import { createMemoryStateStore } from '../../src/sync/state-store.js';

const symlinkLstatPaths = vi.hoisted(() => new Set<string>());
const symlinkLstatAfterCalls = vi.hoisted(() => new Map<string, number>());
const realpathAfterCalls = vi.hoisted(() => new Map<string, { remaining: number; value: string }>());
const beforeRestoreLink = vi.hoisted(() => new Map<string, () => Promise<void>>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      await beforeRestoreLink.get(String(args[1]))?.();
      return actual.link(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const info = await actual.lstat(...args);
      const lstatPath = String(args[0]);
      let reportSymlink = symlinkLstatPaths.has(lstatPath);
      const callsBeforeSymlink = symlinkLstatAfterCalls.get(lstatPath);
      if (callsBeforeSymlink !== undefined) {
        if (callsBeforeSymlink <= 0) reportSymlink = true;
        else symlinkLstatAfterCalls.set(lstatPath, callsBeforeSymlink - 1);
      }
      if (!reportSymlink) return info;
      return new Proxy(info, {
        get(target, property) {
          if (property === 'isSymbolicLink') return () => true;
          return Reflect.get(target, property, target);
        },
      });
    },
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      const realpathPath = String(args[0]);
      const override = realpathAfterCalls.get(realpathPath);
      if (override !== undefined) {
        if (override.remaining <= 0) return override.value;
        override.remaining -= 1;
      }
      return actual.realpath(...args);
    },
  };
});

const MANIFEST_OBJECT_KEY: typeof import('r2-vault-contracts').MANIFEST_OBJECT_KEY = 'manifest.enc';
const isManifestStagingKey = (key: string): boolean => /^manifest-[A-Za-z0-9_-]{16,64}\.enc$/.test(key);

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
    objectKeyForPath: (_key: MasterKey, filePath: string) => createHash('sha256').update(filePath).digest('base64url'),
    ciphertextSize: (plaintextSize: number) => plaintextSize + prefix.byteLength,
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
  commits: Array<{ uploaded: string[]; deleted: string[]; manifest?: ManifestCommitRequest }>;
  downloadRequests: string[][];
  uploadBehavior: { failAt?: number; removeSource?: string };
  uploadRequests: Array<Array<{ objectKey: string; size: number }>>;
  putContentLengths: Array<{ objectKey: string; value: string | null }>;
  multipart: {
    creates: Array<{ objectKey: string; size: number; uploadId: string }>;
    partUrlRequests: Array<{ objectKey: string; uploadId: string; partNumbers: number[] }>;
    completes: Array<{ objectKey: string; uploadId: string; parts: MultipartCompleteRequest['parts'] }>;
    aborts: Array<{ objectKey: string; uploadId: string }>;
    puts: Array<{ objectKey: string; partNumber: number; url: string; authorization: string | null; contentLength: string | null; body: Buffer }>;
    uploads: Map<string, { objectKey: string; parts: Map<number, Buffer> }>;
    onCreate?: (objectKey: string, size: number) => void;
    sizing: { partSize(size: number): number; partCount(size: number): number };
    failures: Map<string, Map<number, Array<number | 'network'>>>;
    missingEtag: Set<string>;
    active: number;
    maxActive: number;
    gate?: Promise<void>;
    abortFailure?: string;
    badCompleteSize?: boolean;
  };
  state: {
    commitFailuresRemaining: number;
    commitCallCount: number;
    failCommitCalls: Set<number>;
    manifestVersion: number;
    deletionEpoch: number;
    manifestConflictsRemaining: number;
    manifestCommitFailuresRemaining: number;
    conflictManifest: Manifest | undefined;
    serverTimeMs: number | undefined;
  };
};

function makeFakeStorage(crypto: CryptoApi): FakeStorage {
  const objects = new Map<string, Buffer>();
  const commits: Array<{ uploaded: string[]; deleted: string[]; manifest?: ManifestCommitRequest }> = [];
  const downloadRequests: string[][] = [];
  const uploadBehavior: FakeStorage['uploadBehavior'] = {};
  let dataPutCount = 0;
  const uploadRequests: Array<Array<{ objectKey: string; size: number }>> = [];
  const putContentLengths: Array<{ objectKey: string; value: string | null }> = [];
  const adoptions = new Map<number, string>();
  const multipart: FakeStorage['multipart'] = {
    creates: [],
    partUrlRequests: [],
    completes: [],
    aborts: [],
    puts: [],
    uploads: new Map(),
    sizing: { partSize: (size) => Math.max(1, size), partCount: () => 1 },
    failures: new Map(),
    missingEtag: new Set(),
    active: 0,
    maxActive: 0,
  };
  const state: FakeStorage['state'] = {
    commitFailuresRemaining: 0,
    commitCallCount: 0,
    failCommitCalls: new Set<number>(),
    manifestVersion: 0,
    deletionEpoch: 0,
    manifestConflictsRemaining: 0,
    manifestCommitFailuresRemaining: 0,
    conflictManifest: undefined,
    serverTimeMs: undefined,
  };
  const api: VaultApiClient = {
    async uploadUrls(requested) {
      uploadRequests.push(requested.map(({ objectKey, size }) => ({ objectKey, size })));
      return new Map(requested.map(({ objectKey }) => [objectKey, `fake-upload://${objectKey}`]));
    },
    async downloadUrls(keys) {
      downloadRequests.push([...keys]);
      return Object.assign(
        new Map(keys.filter((key) => objects.has(key)).map((key) => [key, `fake-download://${key}`])),
        { manifestVersion: state.manifestVersion, manifestDeletionEpoch: state.deletionEpoch, serverTimeMs: state.serverTimeMs ?? Date.UTC(2026, 0, 1) },
      );
    },
    async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      state.commitCallCount += 1;
      commits.push({ uploaded: [...uploaded], deleted: [...deleted], ...(manifest ? { manifest: { ...manifest } } : {}) });
      if (state.commitFailuresRemaining > 0) {
        state.commitFailuresRemaining -= 1;
        throw new Error('temporary commit failure');
      }
      if (state.failCommitCalls.delete(state.commitCallCount)) throw new Error('temporary commit failure');
      if (manifest) {
        if (uploaded.some((key) => key === MANIFEST_OBJECT_KEY || isManifestStagingKey(key))) {
          throw new Error('manifest key must not be in uploaded');
        }
        if (adoptions.get(manifest.baseVersion + 1) === manifest.stagingKey) {
          return { usage: { bytesUsed: 0, quotaBytes: 1 }, manifest: { status: 'applied', version: manifest.baseVersion + 1 } };
        }
        const staged = objects.get(manifest.stagingKey);
        if (!staged) throw new VaultApiError('invalid_request', 'staging manifest is missing', 400);
        if (state.manifestCommitFailuresRemaining > 0) {
          state.manifestCommitFailuresRemaining -= 1;
          throw new Error('temporary manifest commit failure');
        }
        if ((manifest.deletionEpoch ?? 0) !== state.deletionEpoch) {
          objects.delete(manifest.stagingKey);
          throw new VaultApiError('invalid_request', 'objects were deleted since publication began', 409);
        }
        if (state.manifestConflictsRemaining > 0 || manifest.baseVersion !== state.manifestVersion) {
          if (state.manifestConflictsRemaining > 0) state.manifestConflictsRemaining -= 1;
          objects.delete(manifest.stagingKey);
          if (state.conflictManifest) {
            const replacement = await crypto.encryptJson(new Uint8Array([1]), state.conflictManifest);
            objects.set(MANIFEST_OBJECT_KEY, Buffer.from(replacement));
            state.manifestVersion += 1;
            state.conflictManifest = undefined;
          }
          return { usage: { bytesUsed: 0, quotaBytes: 1 }, manifest: { status: 'conflict', version: state.manifestVersion } };
        }
        objects.set(MANIFEST_OBJECT_KEY, Buffer.from(staged));
        objects.delete(manifest.stagingKey);
        state.manifestVersion += 1;
        adoptions.set(state.manifestVersion, manifest.stagingKey);
        return { usage: { bytesUsed: 0, quotaBytes: 1 }, manifest: { status: 'applied', version: state.manifestVersion } };
      }
      if (deleteBaseVersion === undefined && deleted.some((key) =>
        /^[A-Za-z0-9_-]{43}$/.test(key) || isManifestStagingKey(key))) {
        throw new VaultApiError('invalid_request', 'version object deletion requires a manifest version', 409);
      }
      if (deleteBaseVersion !== undefined && deleteBaseVersion !== state.manifestVersion) {
        throw new VaultApiError('invalid_request', 'storage state changed during commit', 409);
      }
      if (deleteBaseVersion !== undefined && deleted.some((key) => objects.has(key))) state.deletionEpoch += 1;
      for (const key of deleted) objects.delete(key);
      return { usage: { bytesUsed: 0, quotaBytes: 1 } };
    },
    async multipartCreate(objectKey, size) {
      const uploadId = `fake-upload-${multipart.creates.length + 1}`;
      multipart.creates.push({ objectKey, size, uploadId });
      multipart.onCreate?.(objectKey, size);
      multipart.uploads.set(uploadId, { objectKey, parts: new Map() });
      return {
        uploadId,
        partSize: multipart.sizing.partSize(size),
        partCount: multipart.sizing.partCount(size),
      };
    },
    async multipartPartUrls(objectKey, uploadId, partNumbers) {
      multipart.partUrlRequests.push({ objectKey, uploadId, partNumbers: [...partNumbers] });
      return new Map(partNumbers.map((partNumber) => [
        partNumber,
        `fake-part://${uploadId}/${partNumber}/${multipart.partUrlRequests.length}`,
      ]));
    },
    async multipartComplete(objectKey, uploadId, parts) {
      multipart.completes.push({ objectKey, uploadId, parts: parts.map((part) => ({ ...part })) });
      const upload = multipart.uploads.get(uploadId);
      if (!upload) throw new Error('unknown fake upload id');
      const body = Buffer.concat(parts.map(({ partNumber }) => upload.parts.get(partNumber) ?? Buffer.alloc(0)));
      if (objects.has(objectKey)) throw new Error('Fake storage detected an object overwrite');
      objects.set(objectKey, body);
      return { size: multipart.badCompleteSize ? body.byteLength + 1 : body.byteLength };
    },
    async multipartAbort(objectKey, uploadId) {
      multipart.aborts.push({ objectKey, uploadId });
      if (multipart.abortFailure) throw new Error(multipart.abortFailure);
      multipart.uploads.delete(uploadId);
    },
    async classify(_req: LlmClassifyRequest): Promise<LlmClassifyResponse> {
      return { results: [] };
    },
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('fake-upload://')) {
      const objectKey = url.slice('fake-upload://'.length);
      putContentLengths.push({ objectKey, value: new Headers(init?.headers).get('content-length') });
      if (!isManifestStagingKey(objectKey)) {
        dataPutCount += 1;
        if (uploadBehavior.removeSource) await rm(uploadBehavior.removeSource, { force: true });
        if (dataPutCount === uploadBehavior.failAt) return new Response('failed', { status: 503 });
      }
      const body = await collectBody(init?.body);
      if (objects.has(objectKey)) throw new Error('Fake storage detected an object overwrite');
      objects.set(objectKey, body);
      return new Response(null, { status: 200 });
    }
    if (url.startsWith('fake-part://')) {
      const [, uploadId, partText, version] = /^fake-part:\/\/([^/]+)\/(\d+)\/(\d+)$/.exec(url) ?? [];
      const partNumber = Number(partText);
      const upload = uploadId ? multipart.uploads.get(uploadId) : undefined;
      if (!upload) return new Response('unknown upload', { status: 404 });
      multipart.active += 1;
      multipart.maxActive = Math.max(multipart.maxActive, multipart.active);
      try {
        if (multipart.gate) await multipart.gate;
        const body = await collectBody(init?.body);
        multipart.puts.push({
          objectKey: upload.objectKey,
          partNumber,
          url,
          authorization: new Headers(init?.headers).get('authorization'),
          contentLength: new Headers(init?.headers).get('content-length'),
          body,
        });
        const failures = multipart.failures.get(upload.objectKey)?.get(partNumber);
        const failure = failures?.shift();
        if (failure === 'network') throw new Error('temporary part network failure');
        if (typeof failure === 'number') return new Response('temporary part failure', { status: failure });
        upload.parts.set(partNumber, body);
        if (multipart.missingEtag.has(upload.objectKey)) return new Response(null, { status: 200 });
        return new Response(null, { status: 200, headers: { etag: `etag-${partNumber}-${version}` } });
      } finally {
        multipart.active -= 1;
      }
    }
    if (url.startsWith('fake-download://')) {
      const objectKey = url.slice('fake-download://'.length);
      const body = objects.get(objectKey);
      return body ? new Response(body as unknown as BodyInit, { status: 200 }) : new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected fake URL: ${url}`);
  };
  return { objects, api, fetch, commits, downloadRequests, uploadBehavior, uploadRequests, putContentLengths, multipart, state };
}

function engine(storage: FakeStorage, crypto = fakeCipher(), extra: Partial<Parameters<typeof createSyncEngine>[0]> = {}) {
  return createSyncEngine({
    api: storage.api,
    crypto,
    key: new Uint8Array([1]),
    fetch: storage.fetch,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    monotonicNow: () => 0,
    ...extra,
  });
}

async function seedManifest(storage: FakeStorage, crypto: CryptoApi, manifest: Manifest): Promise<void> {
  storage.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await crypto.encryptJson(new Uint8Array([1]), manifest)));
  storage.state.manifestVersion = 1;
}

function tinyMultipartSizing(partSize: number) {
  const sizing = {
    partSize: (_size: number) => partSize,
    partCount: (size: number) => Math.ceil(size / partSize),
  };
  return sizing;
}

describe('createApiClient', () => {
  it.each([true, false])('reads download snapshot metadata with optional fields present: %s', async (withMetadata) => {
    const serverTime = '2026-01-01T00:00:03.000Z';
    const dateHeader = 'Thu, 01 Jan 2026 00:00:01 GMT';
    const reply: DownloadUrlsResponse = {
      urls: [], manifestVersion: 3, ...(withMetadata ? { manifestDeletionEpoch: 0, serverTime } : {}),
    };
    const client = createApiClient({
      baseUrl: 'https://vault.example', token: 'fake-token', homeDir: '/home/test',
      fetch: async () => Response.json(reply, { headers: { date: dateHeader } }),
    });

    const download = await client.downloadUrls([MANIFEST_OBJECT_KEY]);
    expect(download.manifestVersion).toBe(3);
    expect(download.manifestDeletionEpoch).toBe(withMetadata ? 0 : undefined);
    expect(download.serverTimeMs).toBe(Date.parse(withMetadata ? serverTime : dateHeader));
  });

  it('batches upload and download URL requests at 500 and merges the maps', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown>; authorization: string | null; method: string | undefined }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ url, body, authorization: new Headers(init?.headers).get('authorization'), method: init?.method });
      const keys = Array.isArray(body.objects)
        ? body.objects.map((object) => (object as { objectKey: string }).objectKey)
        : body.objectKeys as string[];
      return jsonResponse({
        urls: keys.map((objectKey) => ({ objectKey, url: `signed://${objectKey}`, expiresAt: '2030-01-01T00:00:00.000Z' })),
        ...(!Array.isArray(body.objects) ? { manifestVersion: 3 } : {}),
      });
    };
    const client = createApiClient({ baseUrl: 'https://vault.example///', token: 'fake-token', homeDir: '/home/test', fetch, sleep: async () => undefined });
    const objects = Array.from({ length: 1002 }, (_, index) => ({ objectKey: `object-${index}`, size: index }));
    const uploaded = await client.uploadUrls(objects);
    const downloaded = await client.downloadUrls(objects.map(({ objectKey }) => objectKey));

    expect(uploaded.size).toBe(1002);
    expect(downloaded.size).toBe(1002);
    expect(downloaded.manifestVersion).toBe(3);
    expect(seen.map(({ body }) => Array.isArray(body.objects) ? body.objects.length : (body.objectKeys as string[]).length)).toEqual([500, 500, 2, 500, 500, 2]);
    expect(seen.every(({ url }) => !url.includes('example///'))).toBe(true);
    expect(seen.map(({ url }) => new URL(url).pathname)).toEqual([
      '/v1/storage/upload-urls', '/v1/storage/upload-urls', '/v1/storage/upload-urls',
      '/v1/storage/download-urls', '/v1/storage/download-urls', '/v1/storage/download-urls',
    ]);
    expect(seen.every(({ authorization, method }) => authorization === 'Bearer fake-token' && method === 'POST')).toBe(true);
  });

  it('chunks multipart part URL requests at 500 and uses authenticated contract endpoints', async () => {
    const seen: Array<{ path: string; body: Record<string, unknown>; authorization: string | null }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seen.push({ path, body, authorization: new Headers(init?.headers).get('authorization') });
      if (path.endsWith('/create')) return jsonResponse({ uploadId: 'u1', partSize: 64 * 1024 * 1024, partCount: 1 });
      if (path.endsWith('/part-urls')) {
        const partNumbers = body.partNumbers as number[];
        return jsonResponse({ urls: partNumbers.map((partNumber) => ({ partNumber, url: `signed://${partNumber}`, expiresAt: '2030-01-01T00:00:00.000Z' })) });
      }
      if (path.endsWith('/complete')) return jsonResponse({ size: 4001 });
      if (path.endsWith('/abort')) return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    };
    const client = createApiClient({ baseUrl: 'https://vault.example/', token: 'multipart-token', homeDir: '/home/test', fetch });
    const created = await client.multipartCreate('object-key', 4001);
    const partNumbers = Array.from({ length: 1001 }, (_, index) => index + 1);
    const urls = await client.multipartPartUrls('object-key', created.uploadId, partNumbers);
    const complete = await client.multipartComplete('object-key', created.uploadId, [
      { partNumber: 1, etag: 'etag-1' },
      { partNumber: 2, etag: 'etag-2' },
    ]);
    await client.multipartAbort('object-key', created.uploadId);

    expect(urls.size).toBe(1001);
    expect(urls.get(1001)).toBe('signed://1001');
    expect(complete.size).toBe(4001);
    expect(seen.map(({ path }) => path)).toEqual([
      '/v1/storage/multipart/create',
      '/v1/storage/multipart/part-urls',
      '/v1/storage/multipart/part-urls',
      '/v1/storage/multipart/part-urls',
      '/v1/storage/multipart/complete',
      '/v1/storage/multipart/abort',
    ]);
    expect(seen.slice(1, 4).map(({ body }) => (body.partNumbers as number[]).length)).toEqual([500, 500, 1]);
    expect(seen.every(({ authorization }) => authorization === 'Bearer multipart-token')).toBe(true);
  });

  it('retries 429, 5xx, and network failures with backoff, but not inactive or quota errors', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const retryingFetch: typeof globalThis.fetch = async () => {
      attempt += 1;
      if (attempt === 1) return jsonResponse({ error: { code: 'rate_limited', message: 'slow down' } }, 429);
      if (attempt === 2) return jsonResponse({ error: { code: 'internal', message: 'temporary' } }, 503);
      if (attempt === 3) throw new Error('temporary network failure');
      return jsonResponse({ urls: [], manifestVersion: 0 });
    };
    const retrying = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch: retryingFetch, sleep: async (ms) => { sleeps.push(ms); } });
    await retrying.downloadUrls(['one']);
    expect(attempt).toBe(4);
    expect(sleeps).toEqual([100, 200, 400]);

    for (const code of ['subscription_inactive', 'quota_exceeded', 'upload_limit_exceeded'] as const) {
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

  it.each([403, 503])('preserves plan errors without retrying on HTTP %i', async (status) => {
    const syncLimitError = { code: 'sync_limit_exceeded', message: 'Monthly sync limit reached' };
    const planError = { code: 'plan_not_allowed', message: 'Plan does not allow AI classification' };
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const error = String(input).endsWith('/v1/llm/classify') ? planError : syncLimitError;
      return jsonResponse({ error }, status);
    });
    const sleep = vi.fn(async () => {});
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch, sleep });

    const expectedSyncError = { name: 'VaultApiError', status, ...syncLimitError };
    await expect(client.uploadUrls([{ objectKey: 'one', size: 1 }])).rejects.toMatchObject(expectedSyncError);
    await expect(client.multipartCreate('one', MULTIPART_THRESHOLD_BYTES + 1)).rejects.toMatchObject(expectedSyncError);
    await expect(client.commit(['one'], [])).rejects.toMatchObject(expectedSyncError);
    await expect(client.classify({ items: [{ ext: '.txt', size: 1, parentDir: '~/Documents' }] }))
      .rejects.toMatchObject({ name: 'VaultApiError', status, ...planError });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('reads partial commit rejections from a 413 response', async () => {
    const fetch: typeof globalThis.fetch = async () => jsonResponse({
      error: { code: 'quota_exceeded', message: 'storage quota exceeded' },
      rejectedObjectKeys: ['too-large'],
      usage: { bytesUsed: 10, quotaBytes: 10 },
    }, 413);
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch });
    await expect(client.commit(['accepted', 'too-large'], [])).resolves.toMatchObject({
      rejectedObjectKeys: ['too-large'],
      usage: { bytesUsed: 10, quotaBytes: 10 },
    });
  });

  it('does not retry an upload cap from multipart create even when the HTTP status is retryable', async () => {
    const uploadOps = { used: 97, limit: 100, resetsAt: '2026-02-01T00:00:00.000Z' };
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      jsonResponse({ error: { code: 'upload_limit_exceeded', message: 'monthly limit' }, limitScope: 'data', uploadOps }, 503));
    const sleep = vi.fn(async () => {});
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch, sleep });
    await expect(client.multipartCreate('data-file', MULTIPART_THRESHOLD_BYTES + 1))
      .rejects.toMatchObject({ code: 'upload_limit_exceeded', limitScope: 'data', uploadOps });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('splits classify requests, omits filenames, and returns index-based results', async () => {
    const outgoing: Array<{ items: unknown[] }> = [];
    const classifyCalls: Array<{ url: string; authorization: string | null; method: string | undefined }> = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const parsed = JSON.parse(String(init?.body)) as { items: unknown[] };
      outgoing.push(parsed);
      classifyCalls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization'), method: init?.method });
      const items = parsed.items as LlmClassifyItem[];
      return jsonResponse({ results: items.map((_, index) => ({ index, verdict: 'keep', confidence: 0.9 })) });
    };
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: 'C:\\Users\\test', platform: 'win32', fetch });
    const items: LlmClassifyItem[] = Array.from({ length: 205 }, (_, index) => ({
      ext: '.txt',
      size: index,
      parentDir: 'C:\\Users\\test\\Documents',
    }));
    const response = await client.classify({ items });

    expect(outgoing.map(({ items: part }) => part.length)).toEqual([100, 100, 5]);
    for (const request of outgoing) {
      for (const rawItem of request.items) {
        expect(Object.keys(rawItem as object).sort()).toEqual(['ext', 'parentDir', 'size']);
        const item = rawItem as LlmClassifyItem;
        expect(item.parentDir).toBe('~/Documents');
      }
    }
    expect(response.results).toHaveLength(205);
    expect(response.results[0]?.index).toBe(0);
    expect(response.results[204]?.index).toBe(204);
    expect(classifyCalls.every(({ url, authorization, method }) => new URL(url).pathname === '/v1/llm/classify'
      && authorization === 'Bearer fake'
      && method === 'POST')).toBe(true);

    const outgoingJson: string[] = [];
    const secureClient = createApiClient({
      baseUrl: 'https://vault.example',
      token: 'fake',
      homeDir: 'C:\\Users\\Alice',
      platform: 'win32',
      fetch: async (_input, init) => {
        const json = String(init?.body);
        outgoingJson.push(json);
        const request = JSON.parse(json) as { items: LlmClassifyItem[] };
        return jsonResponse({ results: request.items.map((_, index) => ({ index, verdict: 'keep', confidence: 1 })) });
      },
    });
    const sensitiveNames = [
      'C:\\Users\\Alice\\Documents\\病院',
      'D:\\Users\\Bob\\x',
      '/Users/alice/Library/Notes',
      '/home/alice/Documents',
      'E:\\Games\\IndieGame',
    ];
    const leakedBasenames = ['診断書.pdf', 'y.sav', 'mac-secret.txt', 'linux-secret.bin', 'slot1.sav'];
    const secureItems = sensitiveNames.map((parentDir, index) => ({
      ext: ['.pdf', '.sav', '.txt', '.bin', '.sav'][index] ?? '',
      size: index + 1,
      parentDir,
      path: `${parentDir}\\${leakedBasenames[index]}`,
    })) as Array<LlmClassifyItem & { path: string }>;
    const secureResponse = await secureClient.classify({ items: secureItems });
    const serialized = outgoingJson.join('\n');
    for (const value of ['Alice', 'Bob', 'alice', ...leakedBasenames]) expect(serialized).not.toContain(value);
    expect(serialized).toContain('IndieGame');
    expect(JSON.parse(outgoingJson[0] ?? '{}')).toEqual({
      items: [
        { ext: '.pdf', size: 1, parentDir: '~/Documents/病院' },
        { ext: '.sav', size: 2, parentDir: 'Users/~/x' },
        { ext: '.txt', size: 3, parentDir: 'Users/~/Library/Notes' },
        { ext: '.bin', size: 4, parentDir: 'home/~/Documents' },
        { ext: '.sav', size: 5, parentDir: 'Games/IndieGame' },
      ],
    });
    expect(secureResponse.results.map(({ index }) => index)).toEqual([0, 1, 2, 3, 4]);
  });

  it.each([
    { platform: 'darwin', expected: 'nas/CustomerShare/Alice/Project' },
    { platform: 'win32', expected: '~/Project' },
  ] as const)('projects double-slash paths using the API client platform ($platform)', async ({ platform, expected }) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => jsonResponse({ results: [{ index: 0, verdict: 'keep', confidence: 1 }] }));
    const client = createApiClient({
      baseUrl: 'https://vault.example', token: 'fake', homeDir: '/Users/bob', platform, fetch,
    });
    await client.classify({ items: [{ ext: '.txt', size: 1, parentDir: '//nas/CustomerShare/Alice/Project' }] });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      items: [{ ext: '.txt', size: 1, parentDir: expected }],
    });
  });

  it('splits 100 long classify items by total text length and preserves response indices', async () => {
    const lengths: number[] = [];
    const client = createApiClient({
      baseUrl: 'https://vault.invalid', token: 'test-token', homeDir: '/Users/example',
      fetch: async (_input, init) => {
        const { items } = JSON.parse(String(init?.body)) as { items: LlmClassifyItem[] };
        lengths.push(items.length);
        expect(items.reduce((sum, { ext, parentDir }) => sum + ext.length + parentDir.length, 0)).toBeLessThanOrEqual(60_000);
        for (const item of items) {
          expect(item.parentDir).toHaveLength(1024);
          expect(item.parentDir.endsWith('tail')).toBe(true);
        }
        return jsonResponse({ results: items.map((_, index) => ({ index, verdict: 'keep', confidence: 1 })) });
      },
    });
    const { results } = await client.classify({ items: Array.from({ length: 100 }, (_, size) => ({
      ext: '.txt', size, parentDir: `/Users/example/${'a'.repeat(1200)}tail`,
    })) });
    expect(lengths).toEqual([58, 42]);
    expect(results.map(({ index }) => index)).toEqual(Array.from({ length: 100 }, (_, index) => index));
  });

  it('splits a budget-rejected classify batch and uses the smaller batch results', async () => {
    const requestSizes: number[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { items } = JSON.parse(String(init?.body)) as LlmClassifyRequest;
      requestSizes.push(items.length);
      if (items.length > 2) {
        return jsonResponse({ error: { code: 'llm_budget_exceeded', message: 'LLM budget exceeded' } }, 429);
      }
      return jsonResponse({ results: items.map((_, index) => ({ index, verdict: 'keep', confidence: 0.9 })) });
    };
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch });
    const response = await client.classify({
      items: Array.from({ length: 4 }, (_, index) => ({ ext: '.mystery', size: index + 1, parentDir: '/home/test/unknown' })),
    });

    expect(requestSizes).toEqual([4, 2, 2]);
    expect(response.results.map(({ index }) => index)).toEqual([0, 1, 2, 3]);
    expect(response.results.every(({ verdict }) => verdict === 'keep')).toBe(true);
  });

  it('stops starting split classify requests at the shared deadline and returns partial results', async () => {
    const requestSizes: number[] = [];
    let clock = 0;
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { items } = JSON.parse(String(init?.body)) as LlmClassifyRequest;
      requestSizes.push(items.length);
      clock += 16_000; // 各リクエストに 16 秒かかる
      if (items.length > 2) {
        return jsonResponse({ error: { code: 'llm_budget_exceeded', message: 'LLM budget exceeded' } }, 429);
      }
      return jsonResponse({ results: items.map((_, index) => ({ index, verdict: 'keep', confidence: 0.9 })) });
    };
    const client = createApiClient({
      baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch, nowMs: () => clock,
    });
    const response = await client.classify({
      items: Array.from({ length: 4 }, (_, index) => ({ ext: '.mystery', size: index + 1, parentDir: '/home/test/unknown' })),
    });

    // 4件→拒否(16s)→前半2件(32s)で締め切り(25s)を過ぎたので、後半2件は問い合わせない
    expect(requestSizes).toEqual([4, 2]);
    expect(response.results.map(({ index }) => index)).toEqual([0, 1]);
  });

  it('stops classify requests after a one-item budget rejection', async () => {
    const requestSizes: number[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { items } = JSON.parse(String(init?.body)) as LlmClassifyRequest;
      requestSizes.push(items.length);
      return jsonResponse({ error: { code: 'llm_budget_exceeded', message: 'LLM budget exceeded' } }, 429);
    };
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch });
    const items = Array.from({ length: 3 }, (_, index) => ({ ext: '.mystery', size: index + 1, parentDir: '/home/test/unknown' }));

    await expect(client.classify({ items })).resolves.toEqual({ results: [] });
    expect(requestSizes).toEqual([3, 2, 1]);

    await expect(client.classify({ items: items.slice(0, 1) })).resolves.toEqual({ results: [] });
    expect(requestSizes).toEqual([3, 2, 1]);
  });

  it('caps classify split requests when only singleton requests fit the budget', async () => {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      calls += 1;
      const { items } = JSON.parse(String(init?.body)) as LlmClassifyRequest;
      if (items.length > 1) {
        return jsonResponse({ error: { code: 'llm_budget_exceeded', message: 'LLM budget exceeded' } }, 429);
      }
      return jsonResponse({ results: [{ index: 0, verdict: 'keep', confidence: 0.9 }] });
    };
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch });
    const response = await client.classify({
      items: Array.from({ length: 100 }, (_, index) => ({ ext: '.mystery', size: index + 1, parentDir: '/home/test/unknown' })),
    });

    expect(calls).toBe(64);
    expect(response.results.length).toBeLessThan(100);
  });

  it('reviews and therefore preserves a file whose singleton classify request is budget-rejected', async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { items } = JSON.parse(String(init?.body)) as LlmClassifyRequest;
      if (items.length !== 2) {
        return jsonResponse({ error: { code: 'llm_budget_exceeded', message: 'LLM budget exceeded' } }, 429);
      }
      return jsonResponse({ results: items.map((_, index) => ({ index, verdict: 'keep', confidence: 0.9 })) });
    };
    const llm = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/Users/me', fetch });
    const results = await createClassifier({ platform: 'darwin', homeDir: '/Users/me', llm }).classify([
      { path: '/Volumes/data/a/first.mystery', size: 7, mtimeMs: 1, isSymlink: false },
      { path: '/Volumes/data/b/second.mystery', size: 7, mtimeMs: 1, isSymlink: false },
      { path: '/Volumes/data/c/third.mystery', size: 7, mtimeMs: 1, isSymlink: false },
    ]);

    expect(results.map(({ verdict, reason }) => [verdict, reason])).toEqual([
      ['keep', 'llm'],
      ['keep', 'llm'],
      ['review', 'low-confidence'],
    ]);
  });

  it('does not split or retry a plan_not_allowed classify response', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => jsonResponse(
      { error: { code: 'plan_not_allowed', message: 'Plan does not allow AI classification' } },
      403,
    ));
    const client = createApiClient({ baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test', fetch });

    await expect(client.classify({
      items: Array.from({ length: 4 }, (_, index) => ({ ext: '.mystery', size: index + 1, parentDir: '/home/test/unknown' })),
    })).rejects.toMatchObject({ code: 'plan_not_allowed' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)) as LlmClassifyRequest).items).toHaveLength(4);
  });

  it('rejects malformed and unrelated missing keys in a commit response', async () => {
    for (const missingObjectKeys of ['missing', [42], ['unexpected-key']]) {
      const client = createApiClient({
        baseUrl: 'https://vault.invalid', token: 'test-token', homeDir: '/Users/example',
        fetch: async () => jsonResponse({ usage: { bytesUsed: 0, quotaBytes: 1 }, missingObjectKeys }),
      });
      await expect(client.commit(['missing'], [])).rejects.toMatchObject({ code: 'internal' });
    }
  });

  it('sends a manifest commit separately from uploaded data and validates its version result', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const client = createApiClient({
      baseUrl: 'https://vault.example', token: 'fake', homeDir: '/home/test',
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(request);
        return jsonResponse({ usage: { bytesUsed: 10, quotaBytes: 100 }, manifest: { status: 'applied', version: 4 } });
      },
    });
    const result = await client.commit(['opaque-file-key'], [], { stagingKey: 'manifest-abcdefghijklmnopqrstuvwx.enc', baseVersion: 3 });

    expect(requests[0]).toEqual({
      uploaded: ['opaque-file-key'],
      deleted: [],
      manifest: { stagingKey: 'manifest-abcdefghijklmnopqrstuvwx.enc', baseVersion: 3 },
    });
    expect(result).toMatchObject({ manifest: { status: 'applied', version: 4 } });
    await expect(client.commit(['manifest.enc'], [])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(client.commit([], ['manifest-abcdefghijklmnop.enc'])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(client.commit([], ['manifest-abcdefghijklmnop.enc'], undefined, 3)).resolves.toMatchObject({
      manifest: { status: 'applied', version: 4 },
    });
    expect(requests[1]).toEqual({ uploaded: [], deleted: ['manifest-abcdefghijklmnop.enc'], deleteBaseVersion: 3 });

    for (const length of [16, 64]) {
      await expect(client.commit([], [], { stagingKey: `manifest-${'a'.repeat(length)}.enc`, baseVersion: 0 })).resolves.toMatchObject({
        manifest: { status: 'applied', version: 4 },
      });
    }
    for (const length of [15, 65]) {
      await expect(client.commit([], [], { stagingKey: `manifest-${'a'.repeat(length)}.enc`, baseVersion: 0 }))
        .rejects.toMatchObject({ code: 'invalid_request' });
    }
  });

  it('sanitizes invalid extensions and truncates long classify paths before sending', async () => {
    const outgoing: Array<{ items: unknown[] }> = [];
    const client = createApiClient({
      baseUrl: 'https://vault.example',
      token: 'fake',
      homeDir: 'C:\\Users\\Alice',
      fetch: async (_input, init) => {
        outgoing.push(JSON.parse(String(init?.body)) as { items: unknown[] });
        return jsonResponse({ results: [{ index: 0, verdict: 'keep', confidence: 0.9 }] });
      },
    });
    const longParent = `C:\\Users\\Alice\\${'leading'.repeat(150)}\\kept\\tail`;
    await client.classify({ items: [
      { ext: '.PDF', size: 1, parentDir: longParent, path: 'private-file-name.PDF' },
      { ext: '.longextensionname123', size: 2, parentDir: 'D:\\Users\\Bob\\x' },
      { ext: '.病院', size: 3, parentDir: '/home/erin/.config' },
    ] as Array<LlmClassifyItem & { path: string }> });

    const items = outgoing.flatMap(({ items: part }) => part) as LlmClassifyItem[];
    expect(items.map(({ ext }) => ext)).toEqual(['.pdf', '', '']);
    expect(items[0]?.parentDir.length).toBeLessThanOrEqual(1024);
    expect(items[0]?.parentDir.startsWith('~/')).toBe(true);
    expect(items[0]?.parentDir.endsWith('/kept/tail')).toBe(true);
    expect(items[1]?.parentDir).toBe('Users/~/x');
    expect(items[2]?.parentDir).toBe('home/~/.config');
    expect(JSON.stringify(outgoing)).not.toContain('private-file-name');
    expect(JSON.stringify(outgoing)).not.toContain('Bob');
    expect(JSON.stringify(outgoing)).not.toMatch(/[A-Za-z]:/);
    for (const rawItem of items) expect(Object.keys(rawItem).sort()).toEqual(['ext', 'parentDir', 'size']);

    await expect(client.classify({ items: [{ ext: '.txt', size: Number.MAX_SAFE_INTEGER + 1, parentDir: 'folder' }] }))
      .rejects.toMatchObject({ code: 'invalid_request' });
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

  it('rejects a not_found manifest download-url response', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'no-manifest.txt');
    await writeFile(filePath, 'first sync');
    const storage = makeFakeStorage(fakeCipher());
    storage.api.downloadUrls = async (objectKeys) => {
      if (objectKeys.includes(MANIFEST_OBJECT_KEY)) throw new VaultApiError('not_found', 'manifest does not exist', 404);
      return new Map() as DownloadUrlMap;
    };
    await expect(engine(storage).plan([await candidate(filePath)])).rejects.toMatchObject({ code: 'not_found' });
    expect(storage.commits).toEqual([]);
  });

  it('uploads encrypted file bytes and an encrypted manifest on the first run', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'first.txt');
    await writeFile(filePath, 'first contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const result = await engine(storage, crypto).run([await candidate(filePath)]);
    const objectKey = result.manifest.entries[filePath]!.objectKey;
    const request = storage.uploadRequests.flat().find(({ objectKey: key }) => key === objectKey);
    const put = storage.putContentLengths.find(({ objectKey: key }) => key === objectKey);

    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[filePath]?.objectKey).toBe(objectKey);
    expect(storage.objects.get(objectKey)?.subarray(0, 5).toString()).toBe('fake:');
    expect(storage.objects.get(MANIFEST_OBJECT_KEY)?.subarray(0, 5).toString()).toBe('fake:');
    expect(request?.size).toBe(Buffer.byteLength('first contents') + Buffer.byteLength('fake:'));
    expect(put?.value).toBe(String(Buffer.byteLength('first contents') + Buffer.byteLength('fake:')));
    expect(storage.commits[0]?.uploaded).toContain(objectKey);
    expect(storage.commits[1]?.manifest?.stagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{24}\.enc$/);
    expect(storage.commits[1]?.manifest?.baseVersion).toBe(0);
    expect(storage.commits.every(({ uploaded }) => uploaded.every((key) => key !== MANIFEST_OBJECT_KEY && !isManifestStagingKey(key)))).toBe(true);
  });

  it('reports an exhausted manifest upload budget and publishes the committed data later', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'manifest-cap.txt');
    await writeFile(filePath, 'local fixture');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const stateStore = createMemoryStateStore();
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith('fake-upload://') && isManifestStagingKey(url.slice('fake-upload://'.length))) {
        return Promise.resolve(jsonResponse({ error: { code: 'upload_limit_exceeded', message: 'monthly limit' } }, 403));
      }
      return storage.fetch(input, init);
    };
    await expect(engine(storage, crypto, { fetch, stateStore }).run([await candidate(filePath)]))
      .rejects.toMatchObject({ code: 'upload_limit_exceeded', status: 403 });
    expect(storage.commits.some(({ manifest }) => manifest !== undefined)).toBe(false);
    // Committed data is journaled with its content, so the limit does not discard it.
    const [committed] = storage.commits[0]?.uploaded ?? [];
    expect(committed).toBeDefined();
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(storage.objects.has(committed!)).toBe(true);

    await rm(filePath);
    const later = await engine(storage, crypto, { stateStore }).run([]);
    expect(later.manifest.entries[filePath]?.objectKey).toBe(committed);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
  });

  it('uses single PUT at the threshold and multipart one byte above it', async () => {
    const dir = await makeTempDir();
    const atThreshold = path.join(dir, 'threshold.txt');
    const aboveThreshold = path.join(dir, 'above-threshold.txt');
    await writeFile(atThreshold, 'abc');
    await writeFile(aboveThreshold, 'abcd');
    const baseCrypto = fakeCipher();
    let encryptCalls = 0;
    const crypto: CryptoApi = {
      ...baseCrypto,
      async *encryptStream(key, plaintext) {
        encryptCalls += 1;
        yield* baseCrypto.encryptStream(key, plaintext);
      },
    };
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    const sync = engine(storage, crypto, { multipartThresholdBytes: 8, multipartSizing: storage.multipart.sizing });
    const result = await sync.run([await candidate(atThreshold), await candidate(aboveThreshold)]);
    const thresholdKey = result.manifest.entries[atThreshold]!.objectKey;
    const aboveKey = result.manifest.entries[aboveThreshold]!.objectKey;

    expect(result.uploaded).toBe(2);
    expect(storage.uploadRequests.flat().find(({ objectKey }) => objectKey === thresholdKey)?.size).toBe(8);
    expect(storage.multipart.creates.map(({ objectKey, size }) => ({ objectKey, size }))).toEqual([{ objectKey: aboveKey, size: 9 }]);
    expect(encryptCalls).toBe(2);
  });

  it('splits exact and partial boundaries, completes ordered ETags, and restores multipart bytes', async () => {
    const dir = await makeTempDir();
    const exact = path.join(dir, 'boundary.txt');
    const partial = path.join(dir, 'boundary-plus-one.txt');
    const restored = path.join(dir, 'restored');
    await writeFile(exact, 'abc');
    await writeFile(partial, 'abcd');
    const baseCrypto = fakeCipher();
    let encryptCalls = 0;
    const crypto: CryptoApi = {
      ...baseCrypto,
      async *encryptStream(key, plaintext) {
        encryptCalls += 1;
        yield* baseCrypto.encryptStream(key, plaintext);
      },
    };
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    const sync = engine(storage, crypto, { multipartThresholdBytes: 7, multipartSizing: storage.multipart.sizing });
    const result = await sync.run([await candidate(exact), await candidate(partial)]);
    const exactKey = result.manifest.entries[exact]!.objectKey;
    const partialKey = result.manifest.entries[partial]!.objectKey;

    expect(result.uploaded).toBe(2);
    expect(encryptCalls).toBe(2);
    expect(storage.objects.get(exactKey)).toEqual(Buffer.from('fake:abc'));
    expect(storage.objects.get(partialKey)).toEqual(Buffer.from('fake:abcd'));
    expect(storage.multipart.puts.filter(({ objectKey }) => objectKey === exactKey).map(({ contentLength }) => contentLength)).toEqual(['4', '4']);
    expect(storage.multipart.puts.filter(({ objectKey }) => objectKey === partialKey).map(({ contentLength }) => contentLength)).toEqual(['4', '4', '1']);
    expect(storage.multipart.puts.every(({ authorization }) => authorization === null)).toBe(true);
    expect(storage.multipart.puts.every(({ contentLength, body }) => contentLength === String(body.byteLength))).toBe(true);
    const complete = storage.multipart.completes.find(({ objectKey }) => objectKey === partialKey);
    expect(complete?.parts.map(({ partNumber }) => partNumber)).toEqual([1, 2, 3]);
    expect(complete?.parts.every(({ etag }) => etag.length > 0)).toBe(true);

    const restoreResult = await sync.restore(restored);
    expect(restoreResult.restored).toBe(2);
    expect(await readFile(restoredPath(restored, partial), 'utf8')).toBe('abcd');
  });

  it('supports a one-part multipart upload using injected tiny sizing', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'one-part.txt');
    await writeFile(filePath, '');
    const baseCrypto = fakeCipher();
    let storage: FakeStorage | undefined;
    const crypto: CryptoApi = {
      ...baseCrypto,
      async *encryptStream(key, plaintext) {
        if (!storage || storage.multipart.creates.length === 0) throw new Error('multipart create must precede encryption');
        yield* baseCrypto.encryptStream(key, plaintext);
      },
    };
    storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(8);
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 1,
      multipartSizing: storage.multipart.sizing,
    }).run([await candidate(filePath)]);
    const key = result.manifest.entries[filePath]!.objectKey;

    expect(result.uploaded).toBe(1);
    expect(storage.multipart.puts.filter(({ objectKey }) => objectKey === key).map(({ body }) => body.byteLength)).toEqual([5]);
    expect(storage.multipart.completes.find(({ objectKey }) => objectKey === key)?.parts).toHaveLength(1);
  });

  it('retries a temporary part failure with the same retained buffer', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'part-retry.txt');
    await writeFile(filePath, 'retry');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    storage.multipart.onCreate = (key) => { storage.multipart.failures.set(key, new Map([[1, [503]]])); };
    const sleeps: number[] = [];
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
      multipartSleep: async (milliseconds) => { sleeps.push(milliseconds); },
    }).run([await candidate(filePath)]);
    const key = storage.multipart.creates[0]!.objectKey;
    const firstPartPuts = storage.multipart.puts.filter(({ objectKey, partNumber }) => objectKey === key && partNumber === 1);

    expect(result.failed).toEqual([]);
    expect(firstPartPuts).toHaveLength(2);
    expect(firstPartPuts[0]?.body).toEqual(firstPartPuts[1]?.body);
    expect(sleeps).toEqual([100]);
    expect(storage.multipart.aborts).toEqual([]);
  });

  it('retries rate-limited and network part failures with retained buffers', async () => {
    const dir = await makeTempDir();
    const rateLimitedPath = path.join(dir, 'rate-limited.txt');
    const networkPath = path.join(dir, 'network-failure.txt');
    await writeFile(rateLimitedPath, 'rate');
    await writeFile(networkPath, 'network');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    storage.multipart.onCreate = (key, size) => {
      storage.multipart.failures.set(key, new Map([[1, [size === crypto.ciphertextSize(4) ? 429 : 'network']]]));
    };
    const sleeps: number[] = [];
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
      multipartSleep: async (milliseconds) => { sleeps.push(milliseconds); },
    }).run([await candidate(rateLimitedPath), await candidate(networkPath)]);

    expect(result.failed).toEqual([]);
    expect(storage.multipart.creates).toHaveLength(2);
    for (const key of storage.multipart.creates.map(({ objectKey }) => objectKey)) {
      const firstPartPuts = storage.multipart.puts.filter(({ objectKey, partNumber }) => objectKey === key && partNumber === 1);
      expect(firstPartPuts).toHaveLength(2);
      expect(firstPartPuts[0]?.body).toEqual(firstPartPuts[1]?.body);
    }
    expect(sleeps).toEqual([100, 100]);
    expect(storage.multipart.aborts).toEqual([]);
  });

  it('refreshes a forbidden part URL and retries that part', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'refresh-url.txt');
    await writeFile(filePath, 'refresh');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    storage.multipart.onCreate = (key) => { storage.multipart.failures.set(key, new Map([[1, [403]]])); };
    const sleeps: number[] = [];
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
      multipartSleep: async (milliseconds) => { sleeps.push(milliseconds); },
    }).run([await candidate(filePath)]);
    const key = storage.multipart.creates[0]!.objectKey;
    const partOnePuts = storage.multipart.puts.filter(({ objectKey, partNumber }) => objectKey === key && partNumber === 1);
    const requests = storage.multipart.partUrlRequests.filter(({ objectKey }) => objectKey === key);

    expect(result.failed).toEqual([]);
    expect(requests.map(({ partNumbers }) => partNumbers)).toEqual([[1, 2, 3], [1]]);
    expect(partOnePuts).toHaveLength(2);
    expect(partOnePuts[0]?.url).not.toBe(partOnePuts[1]?.url);
    expect(partOnePuts[0]?.body).toEqual(partOnePuts[1]?.body);
    expect(sleeps).toEqual([100]);
  });

  it.each([undefined, 'manifest'] as const)('defers a multipart file at the upload cap without refreshing its URL (scope: %s)', async (limitScope) => {
    const dir = await makeTempDir();
    const first = path.join(dir, 'a-multipart.txt');
    const later = path.join(dir, 'b-multipart.txt');
    await writeFile(first, 'first fixture');
    await writeFile(later, 'later fixture');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    const rejected = vi.fn(async () =>
      jsonResponse({ error: { code: 'upload_limit_exceeded', message: 'monthly limit' }, limitScope }, 403));
    const fetch: typeof globalThis.fetch = (input, init) => String(input).startsWith('fake-part://')
      ? rejected() : storage.fetch(input, init);
    const sleep = vi.fn(async () => {});
    const result = await engine(storage, crypto, {
      fetch, concurrency: 2, multipartThresholdBytes: 0,
      multipartConcurrency: 1, multipartSizing: storage.multipart.sizing, multipartSleep: sleep,
    }).run([await candidate(first), await candidate(later)]);
    expect(result.uploaded).toBe(0);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toContainEqual({
      code: 'upload_limit_exceeded', deferredFiles: 2, ...(limitScope ? { limitScope } : {}),
    });
    expect(storage.multipart.creates).toHaveLength(1);
    expect(storage.multipart.partUrlRequests).toHaveLength(1);
    expect(storage.multipart.aborts).toHaveLength(1);
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('continues with a smaller file when only a multipart file exceeds the remaining upload operations', async () => {
    const dir = await makeTempDir();
    const largePath = path.join(dir, 'large-file.txt');
    const smallPath = path.join(dir, 'small-file.txt');
    await writeFile(largePath, '12345678901234567890');
    await writeFile(smallPath, 'x');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    const largeCipherSize = crypto.ciphertextSize(20);
    let createAttempts = 0;
    const api: VaultApiClient = {
      ...storage.api,
      async multipartCreate(objectKey, size) {
        createAttempts += 1;
        if (size === largeCipherSize) {
          throw new VaultApiError('upload_limit_exceeded', 'monthly limit', 403, 'data', {
            used: 97,
            limit: 100,
            resetsAt: '2026-02-01T00:00:00.000Z',
          });
        }
        return storage.api.multipartCreate(objectKey, size);
      },
    };
    const result = await engine(storage, crypto, {
      api,
      concurrency: 1,
      multipartThresholdBytes: 10,
      multipartSizing: storage.multipart.sizing,
    }).run([await candidate(largePath), await candidate(smallPath)]);

    expect(result.uploaded).toBe(1);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toContainEqual({ code: 'upload_limit_exceeded', deferredFiles: 1, limitScope: 'data' });
    expect(createAttempts).toBe(1);
    expect(storage.uploadRequests.flat().some(({ size }) => size === crypto.ciphertextSize(1))).toBe(true);
    const published = await crypto.decryptJson<Manifest>(new Uint8Array([1]), storage.objects.get(MANIFEST_OBJECT_KEY)!);
    expect(published.entries[smallPath]).toBeDefined();
    expect(published.entries[largePath]).toBeUndefined();
  });

  it('ends with a manifest-scope warning when data uploads were deferred and maintenance publication hits the manifest cap', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'deferred-by-data-cap.txt');
    await writeFile(filePath, 'local fixture');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    // A v1 manifest still needs its one-time format publication.
    await seedManifest(storage, crypto, { version: 1, generatedAt: '2025-12-01T00:00:00.000Z', retentionDays: 0, entries: {} });
    const scopes: string[] = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = String(input);
      if (!url.startsWith('fake-upload://')) return storage.fetch(input, init);
      const limitScope = isManifestStagingKey(url.slice('fake-upload://'.length)) ? 'manifest' : 'data';
      scopes.push(limitScope);
      return Promise.resolve(jsonResponse({ error: { code: 'upload_limit_exceeded', message: 'monthly limit' }, limitScope }, 403));
    };
    const result = await engine(storage, crypto, { fetch }).run([await candidate(filePath)]);

    expect(scopes).toEqual(['data', 'manifest']);
    expect(result.uploaded).toBe(0);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toContainEqual({ code: 'upload_limit_exceeded', deferredFiles: 1, limitScope: 'manifest' });
    expect(storage.commits.some(({ manifest }) => manifest !== undefined)).toBe(false);
    expect(storage.state.manifestVersion).toBe(1);
  });

  it('aborts permanent part failures, excludes that file, and continues with another file', async () => {
    const dir = await makeTempDir();
    const failingPath = path.join(dir, 'permanent-failure.txt');
    const succeedingPath = path.join(dir, 'other-file.txt');
    await writeFile(failingPath, 'failure');
    await writeFile(succeedingPath, 'succeeds');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    storage.multipart.onCreate = (key, size) => {
      if (size === crypto.ciphertextSize(7)) storage.multipart.failures.set(key, new Map([[1, [400]]]));
    };
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
      multipartSleep: async () => undefined,
    }).run([await candidate(failingPath), await candidate(succeedingPath)]);

    const failingKey = storage.multipart.creates.find(({ size }) => size === crypto.ciphertextSize(7))!.objectKey;
    const succeedingKey = result.manifest.entries[succeedingPath]!.objectKey;
    expect(result.failed.some(({ path: failed }) => failed === failingPath)).toBe(true);
    expect(result.manifest.entries[failingPath]).toBeUndefined();
    expect(result.manifest.entries[succeedingPath]).toBeDefined();
    expect(storage.multipart.puts.filter(({ objectKey }) => objectKey === failingKey)).toHaveLength(1);
    expect(storage.multipart.aborts.some(({ objectKey }) => objectKey === failingKey)).toBe(true);
    expect(storage.multipart.completes.some(({ objectKey }) => objectKey === failingKey)).toBe(false);
    expect(storage.objects.has(succeedingKey)).toBe(true);
  });

  it('exhausts three part retries with backoff before aborting', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'retry-exhaustion.txt');
    await writeFile(filePath, 'unstable');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    storage.multipart.onCreate = (key) => { storage.multipart.failures.set(key, new Map([[1, [503, 503, 503, 503]]])); };
    const sleeps: number[] = [];
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
      multipartSleep: async (milliseconds) => { sleeps.push(milliseconds); },
    }).run([await candidate(filePath)]);
    const key = storage.multipart.creates[0]!.objectKey;
    const partOnePuts = storage.multipart.puts.filter(({ objectKey, partNumber }) => objectKey === key && partNumber === 1);

    expect(partOnePuts).toHaveLength(4);
    expect(sleeps).toEqual([100, 200, 400]);
    expect(result.failed.some(({ path: failed }) => failed === filePath)).toBe(true);
    expect(storage.multipart.aborts.some(({ objectKey }) => objectKey === key)).toBe(true);
    expect(storage.multipart.completes.some(({ objectKey }) => objectKey === key)).toBe(false);
    expect(result.manifest.entries[filePath]).toBeUndefined();
  });

  it('aborts without complete when ciphertext is shorter than ciphertextSize', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'truncated-ciphertext.txt');
    await writeFile(filePath, 'truncate');
    const baseCrypto = fakeCipher();
    const prefix = Buffer.from('fake:');
    const crypto: CryptoApi = {
      ...baseCrypto,
      async *encryptStream(_key, plaintext) {
        yield prefix;
        let pending: Uint8Array | undefined;
        for await (const bytes of plaintext) {
          if (pending) yield pending;
          pending = bytes;
        }
        if (pending && pending.byteLength > 1) yield pending.subarray(0, pending.byteLength - 1);
      },
    };
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
    }).run([await candidate(filePath)]);

    expect(result.failed.find(({ path: failed }) => failed === filePath)?.error).toContain('Source or ciphertext size changed');
    expect(storage.multipart.aborts).toHaveLength(1);
    expect(storage.multipart.completes).toEqual([]);
    expect(result.manifest.entries[filePath]).toBeUndefined();
  });

  it('aborts a bad complete response without manifesting the stored object', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'bad-complete.txt');
    await writeFile(filePath, 'complete');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    storage.multipart.badCompleteSize = true;
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
    }).run([await candidate(filePath)]);
    const key = storage.multipart.creates[0]!.objectKey;

    expect(result.failed.find(({ path: failed }) => failed === filePath)?.error).toContain('complete response size');
    expect(storage.multipart.completes).toHaveLength(1);
    expect(storage.multipart.aborts).toHaveLength(1);
    expect(result.manifest.entries[filePath]).toBeUndefined();
    expect(storage.commits.some(({ uploaded }) => uploaded.includes(key))).toBe(false);
  });

  it('aborts on missing ETag and reports abort errors when cleanup also fails', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'missing-etag.txt');
    await writeFile(filePath, 'etag');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    storage.multipart.onCreate = (key) => { storage.multipart.missingEtag.add(key); };
    storage.multipart.abortFailure = 'abort unavailable';
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
    }).run([await candidate(filePath)]);

    expect(result.failed.find(({ path: failed }) => failed === filePath)?.error).toContain('missing ETag');
    expect(result.failed.find(({ path: failed }) => failed === filePath)?.error).toContain('abort unavailable');
    expect(storage.multipart.aborts).toHaveLength(1);
    expect(result.manifest.entries[filePath]).toBeUndefined();
  });

  it('aborts when create sizing differs from the configured multipart sizing', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'bad-create-size.txt');
    await writeFile(filePath, 'create');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    const create = storage.api.multipartCreate.bind(storage.api);
    storage.api.multipartCreate = async (objectKey, size) => {
      const response = await create(objectKey, size);
      return { ...response, partSize: response.partSize + 1 };
    };
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
    }).run([await candidate(filePath)]);

    expect(result.failed.find(({ path: failed }) => failed === filePath)?.error).toContain('part sizing');
    expect(storage.multipart.aborts).toHaveLength(1);
    expect(storage.multipart.completes).toEqual([]);
  });

  it('aborts when encrypted output contains bytes beyond the declared ciphertext size', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'extra-ciphertext.txt');
    await writeFile(filePath, 'extra');
    const baseCrypto = fakeCipher();
    const crypto: CryptoApi = {
      ...baseCrypto,
      async *encryptStream(key, plaintext) {
        yield* baseCrypto.encryptStream(key, plaintext);
        yield Buffer.from('!');
      },
    };
    const storage = makeFakeStorage(crypto);
    storage.multipart.sizing = tinyMultipartSizing(4);
    const result = await engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartSizing: storage.multipart.sizing,
    }).run([await candidate(filePath)]);

    expect(result.failed.find(({ path: failed }) => failed === filePath)?.error).toContain('exceeds the expected size');
    expect(storage.multipart.aborts).toHaveLength(1);
    expect(storage.multipart.completes).toEqual([]);
    expect(result.manifest.entries[filePath]).toBeUndefined();
  });

  it('bounds multipart concurrency and stops reading ciphertext while all part slots are occupied', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'backpressure.txt');
    await writeFile(filePath, '0123456789abcdef0123456789abcdef');
    const baseCrypto = fakeCipher();
    let yieldedBytes = 0;
    let encryptCalls = 0;
    const crypto: CryptoApi = {
      ...baseCrypto,
      async *encryptStream(_key, plaintext) {
        encryptCalls += 1;
        const prefix = Buffer.from('fake:');
        yieldedBytes += prefix.byteLength;
        yield prefix;
        for await (const bytes of plaintext) {
          for (const byte of bytes) {
            yieldedBytes += 1;
            yield Uint8Array.of(byte);
          }
        }
      },
    };
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const storage = makeFakeStorage(crypto);
    storage.multipart.gate = gate;
    storage.multipart.sizing = tinyMultipartSizing(4);
    const sync = engine(storage, crypto, {
      multipartThresholdBytes: 0,
      multipartConcurrency: 3,
      multipartSizing: storage.multipart.sizing,
    });
    const running = sync.run([await candidate(filePath)]);
    try {
      for (let attempt = 0; attempt < 1000 && storage.multipart.active < 3; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      expect(storage.multipart.active).toBe(3);
      expect(storage.multipart.maxActive).toBe(3);
      expect(yieldedBytes).toBe(12);
      expect(encryptCalls).toBe(1);
    } finally {
      releaseGate?.();
    }
    const result = await running;
    expect(result.failed).toEqual([]);
    expect(storage.multipart.maxActive).toBeLessThanOrEqual(3);
  });

  it('does not manifest an upload when actual ciphertext length differs from preflight', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'changing-encryption-length.txt');
    await writeFile(filePath, 'content');
    const baseCrypto = fakeCipher();
    let streamCalls = 0;
    const crypto: CryptoApi = {
      ...baseCrypto,
      ciphertextSize: (size) => baseCrypto.ciphertextSize(size) + 1,
      async *encryptStream(_key, plaintext) {
        streamCalls += 1;
        yield Buffer.from('fake:');
        for await (const bytes of plaintext) yield bytes;
      },
    };
    const storage = makeFakeStorage(crypto);
    const result = await engine(storage, crypto).run([await candidate(filePath)]);
    const objectKey = storage.uploadRequests[0]![0]!.objectKey;

    expect(streamCalls).toBe(1);
    expect(result.failed.some(({ path: failedPath }) => failedPath === filePath)).toBe(true);
    expect(result.manifest.entries[filePath]).toBeUndefined();
    expect(Object.keys(result.manifest.entries)).toEqual([]);
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(storage.commits.flatMap(({ uploaded }) => uploaded)).not.toContain(objectKey);
    expect(storage.uploadRequests.flat().find(({ objectKey: key }) => key === objectKey)?.size)
      .toBe(Buffer.byteLength('content') + Buffer.byteLength('fake:') + 1);
    expect(storage.putContentLengths.find(({ objectKey: key }) => key === objectKey)?.value)
      .toBe(String(Buffer.byteLength('content') + Buffer.byteLength('fake:') + 1));
  });

  it('does not upload unchanged files on the second run', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'same.txt');
    await writeFile(filePath, 'same');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    const first = await sync.run([await candidate(filePath)]);
    const objectKey = first.manifest.entries[filePath]!.objectKey;
    const count = storage.commits.length;
    const result = await sync.run([await candidate(filePath)]);

    expect(result.uploaded).toBe(0);
    expect(result.failed).toEqual([]);
    expect(storage.commits).toHaveLength(count);
    expect(storage.objects.has(objectKey)).toBe(true);
  });

  it('rechecks a history-only rescue after another device expires the old version', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'history-only.txt');
    await writeFile(filePath, 'local');
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await utimes(filePath, fixedTime, fixedTime);
    const info = await stat(filePath);
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const historicalKey = 'A'.repeat(43);
    const currentKey = 'B'.repeat(43);
    const localSha256 = createHash('sha256').update('local').digest('hex');
    const currentSha256 = createHash('sha256').update('other').digest('hex');
    const baseManifest: Manifest = {
      version: 1,
      generatedAt: fixedTime.toISOString(),
      entries: {
        [filePath]: {
          path: filePath,
          objectKey: currentKey,
          size: info.size,
          mtimeMs: info.mtimeMs,
          sha256: currentSha256,
          uploadedAt: '2025-12-30T00:00:00.000Z',
          versions: [{
            objectKey: historicalKey,
            size: info.size,
            mtimeMs: info.mtimeMs,
            sha256: localSha256,
            uploadedAt: '2025-12-29T00:00:00.000Z',
            supersededAt: fixedTime.toISOString(),
          }],
        },
      },
    };
    const stateStore = createFileStateStore(dir, 'history-rescue');
    await stateStore.save({
      version: 1,
      knownPaths: [],
      updatedAt: fixedTime.toISOString(),
      unpublishedUploads: [[historicalKey, {
        path: filePath,
        sha256: localSha256,
        size: info.size,
        mtimeMs: info.mtimeMs,
        createdAt: '2025-12-29T00:00:00.000Z',
      }]],
    });
    await seedManifest(storage, crypto, baseManifest);
    const sync = engine(storage, crypto, { stateStore });

    await sync.run([], undefined, { scope: { scannedRoots: [path.join(dir, 'elsewhere')], unreadable: [] } });
    expect(await stateStore.load()).toMatchObject({ knownPaths: [filePath], verifyPaths: [filePath] });

    const expiredManifest = {
      ...baseManifest,
      generatedAt: '2026-01-02T00:00:00.000Z',
      entries: { [filePath]: { ...baseManifest.entries[filePath]!, versions: undefined } },
    };
    storage.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await crypto.encryptJson(new Uint8Array([1]), expiredManifest)));
    storage.state.manifestVersion += 1;

    const restartedStateStore = createFileStateStore(dir, 'history-rescue');
    const result = await engine(storage, crypto, { stateStore: restartedStateStore }).run([await candidate(filePath)]);

    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[filePath]?.sha256).toBe(localSha256);
    expect(await restartedStateStore.load()).not.toHaveProperty('verifyPaths');
  });

  it('leaves a PUT uncommitted when the source changes before post-upload verification', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'source-changed-after-put.txt');
    await writeFile(filePath, 'original contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto, { async fetch(input, init) {
      const response = await storage.fetch(input, init);
      if (String(input).startsWith('fake-upload://') && !isManifestStagingKey(String(input).slice('fake-upload://'.length))) {
        await writeFile(filePath, 'longer replacement contents');
      }
      return response;
    } });

    const result = await sync.run([await candidate(filePath)]);
    const key = storage.uploadRequests[0]![0]!.objectKey;
    expect(storage.objects.has(key)).toBe(true);
    expect(result.manifest.entries[filePath]).toBeUndefined();
    expect(result.failed).toEqual([{ path: filePath, error: expect.stringMatching(/Source file/) }]);
    expect(storage.commits.flatMap(({ uploaded, deleted }) => [...uploaded, ...deleted])).not.toContain(key);
  });

  it('reuploads when file contents change', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'change.txt');
    await writeFile(filePath, 'before');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    const first = await sync.run([await candidate(filePath)]);
    await writeFile(filePath, 'after, longer');
    const result = await sync.run([await candidate(filePath)]);

    expect(result.uploaded).toBe(1);
    const key = result.manifest.entries[filePath]!.objectKey;
    expect(key).not.toBe(first.manifest.entries[filePath]!.objectKey);
    expect(storage.commits.some(({ uploaded }) => uploaded.includes(key))).toBe(true);
    // Zero retention now keeps the superseded version for 24h (see pruneExpiredVersions), so the
    // old object is not flushed in the same run. Locate the manifest commit by content rather than
    // assuming a fixed position relative to the end of the commit log.
    const manifestCommit = [...storage.commits].reverse().find((commit) => commit.manifest);
    expect(manifestCommit?.manifest?.stagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
  });

  it('updates only manifest mtime when contents are unchanged', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'mtime.txt');
    await writeFile(filePath, 'stable contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    const first = await sync.run([await candidate(filePath)]);
    const objectKey = first.manifest.entries[filePath]!.objectKey;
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

  it('rejects a candidate marked as a symlink before requesting upload URLs', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'marked-link.txt');
    await writeFile(filePath, 'not read');
    const file = await candidate(filePath);
    file.entry.isSymlink = true;
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);

    const result = await engine(storage, crypto).run([file]);

    expect(result.failed.find(({ path: failedPath }) => failedPath === filePath)?.error).toContain('symlink');
    expect(storage.uploadRequests).toEqual([]);
    expect(storage.objects.size).toBe(0);
  });

  it('rejects a path that lstat reports as a symlink', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'replaced-link.txt');
    await writeFile(filePath, 'not uploaded');
    const file = await candidate(filePath);
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    symlinkLstatPaths.add(filePath);
    try {
      const result = await engine(storage, crypto).run([file]);
      expect(result.failed.find(({ path: failedPath }) => failedPath === filePath)?.error).toContain('regular file');
      expect(storage.uploadRequests.flat().every(({ objectKey }) => isManifestStagingKey(objectKey))).toBe(true);
    } finally {
      symlinkLstatPaths.delete(filePath);
    }
  });

  it('rejects a source whose size no longer matches its scan entry', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'scan-size.txt');
    await writeFile(filePath, 'scan snapshot');
    const file = await candidate(filePath);
    file.entry.size += 1;
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);

    const result = await engine(storage, crypto).run([file]);

    expect(result.failed.find(({ path: failedPath }) => failedPath === filePath)?.error).toContain('scan snapshot');
    expect(storage.uploadRequests.flat().every(({ objectKey }) => isManifestStagingKey(objectKey))).toBe(true);
  });

  it('marks missing entries, deletes after grace, and clears missingSince on reappearance', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'missing.txt');
    await writeFile(filePath, 'exists');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const sync = engine(storage, crypto, { now: () => currentTime, graceDays: 30 });
    const first = await sync.run([await candidate(filePath)]);

    const skipped = await candidate(filePath, 'skip');
    skipped.classification.reason = 'user-rule';
    const missing = await sync.run([skipped]);
    expect(missing.manifest.entries[filePath]?.missingSince).toBe(currentTime.toISOString());
    expect((await sync.plan([])).find((item) => item.path === filePath)?.action).toBe('mark-missing');

    const reappeared = await sync.run([await candidate(filePath)]);
    expect(reappeared.manifest.entries[filePath]?.missingSince).toBeUndefined();
    expect(reappeared.manifest.entries[filePath]?.objectKey).not.toBe(first.manifest.entries[filePath]?.objectKey);

    await sync.run([]);
    currentTime = new Date('2026-02-02T00:00:00.000Z');
    storage.state.serverTimeMs = currentTime.getTime();
    expect((await sync.plan([])).find((item) => item.path === filePath)?.action).toBe('delete-expired');
    const deleted = await sync.run([]);
    expect(deleted.manifest.entries[filePath]).toBeUndefined();
    const key = reappeared.manifest.entries[filePath]!.objectKey;
    expect(deleted.manifest.pendingDeleted).toContainEqual(expect.objectContaining({ key, path: filePath }));
    expect(storage.objects.has(key)).toBe(true);
    currentTime = new Date('2026-02-09T00:00:00.000Z');
    storage.state.serverTimeMs = currentTime.getTime();
    await sync.run([], undefined, { scope: { scannedRoots: [dir], unreadable: [] } });
    expect(storage.commits.at(-1)?.deleted).toContain(reappeared.manifest.entries[filePath]!.objectKey);
  });

  it('keeps out-of-scope and unreadable Windows paths while processing missing paths inside scanned roots', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const scannedPath = 'C:\\data\\gone.txt';
    const unreadablePath = 'C:\\data\\locked\\gone.txt';
    const outsidePath = 'C:\\data2\\gone.txt';
    const createdAt = '2025-10-01T00:00:00.000Z';
    const oldMissingSince = '2025-11-01T00:00:00.000Z';
    const makeEntry = (filePath: string, objectKey: string, missingSince?: string): ManifestEntry => ({
      path: filePath,
      objectKey,
      size: 10,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: createdAt,
      ...(missingSince === undefined ? {} : { missingSince }),
    });
    const outside = makeEntry(outsidePath, 'outside-current', oldMissingSince);
    outside.versions = [{
      objectKey: 'outside-old-version',
      size: 9,
      mtimeMs: 0,
      sha256: '1'.repeat(64),
      uploadedAt: createdAt,
      supersededAt: oldMissingSince,
    }];
    const unreadable = makeEntry(unreadablePath, 'locked-current', oldMissingSince);
    const manifest: Manifest = {
      version: 1,
      generatedAt: createdAt,
      retentionDays: 0,
      entries: {
        [scannedPath]: makeEntry(scannedPath, 'scanned-current'),
        [unreadablePath]: unreadable,
        [outsidePath]: outside,
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      retentionDays: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [scannedPath, unreadablePath, outsidePath],
        updatedAt: '2025-10-01T00:00:00.000Z',
      }),
    });
    const scope = { scannedRoots: ['c:/DATA/'], unreadable: ['C:\\data\\LOCKED\\'] };

    expect(await sync.plan([], { scope })).toEqual([{ path: scannedPath, action: 'mark-missing', size: 10 }]);
    const result = await sync.run([], undefined, { scope });

    expect(result.manifest.entries[scannedPath]?.missingSince).toBe('2026-01-01T00:00:00.000Z');
    expect(result.manifest.entries[unreadablePath]?.missingSince).toBe(oldMissingSince);
    expect(result.manifest.entries[outsidePath]?.missingSince).toBe(oldMissingSince);
    expect(result.manifest.entries[outsidePath]?.versions).toEqual(outside.versions);
    expect(storage.commits.at(-1)?.deleted).not.toContain('outside-old-version');
  });

  it.each([
    {
      label: 'Windows roots do not claim POSIX manifest paths',
      scannedRoot: 'C:\\',
      inScopePath: 'C:\\Users\\aki\\same-format.txt',
      foreignNewPath: '/Users/aki/photo.jpg',
      foreignExpiredPath: '/Users/aki/expired.jpg',
    },
    {
      label: 'POSIX roots do not claim Windows manifest paths',
      scannedRoot: '/',
      inScopePath: '/Users/aki/same-format.txt',
      foreignNewPath: 'C:\\Users\\a\\photo.jpg',
      foreignExpiredPath: 'C:\\Users\\a\\expired.jpg',
    },
  ])('protects foreign path formats from $label', async ({ scannedRoot, inScopePath, foreignNewPath, foreignExpiredPath }) => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const oldMissingSince = '2025-11-01T00:00:00.000Z';
    const makeEntry = (filePath: string, objectKey: string, missingSince?: string): ManifestEntry => ({
      path: filePath,
      objectKey,
      size: 10,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: generatedAt,
      ...(missingSince === undefined ? {} : { missingSince }),
    });
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [inScopePath]: makeEntry(inScopePath, 'same-format'),
        [foreignNewPath]: makeEntry(foreignNewPath, 'foreign-new'),
        [foreignExpiredPath]: makeEntry(foreignExpiredPath, 'foreign-expired', oldMissingSince),
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      retentionDays: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [inScopePath, foreignNewPath, foreignExpiredPath],
        updatedAt: generatedAt,
      }),
    });
    const scope = { scannedRoots: [scannedRoot], unreadable: [] };

    expect(await sync.plan([], { scope })).toEqual([{ path: inScopePath, action: 'mark-missing', size: 10 }]);
    const result = await sync.run([], undefined, { scope });

    expect(result.manifest.entries[inScopePath]?.missingSince).toBe('2026-01-01T00:00:00.000Z');
    expect(result.manifest.entries[foreignNewPath]?.missingSince).toBeUndefined();
    expect(result.manifest.entries[foreignExpiredPath]?.missingSince).toBe(oldMissingSince);
    expect(result.manifest.entries[foreignExpiredPath]).toBeDefined();
    expect(storage.commits.flatMap(({ deleted }) => deleted)).not.toContain('foreign-expired');
  });

  it('respects UNC server and share boundaries while matching paths in the scanned share', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const oldMissingSince = '2025-11-01T00:00:00.000Z';
    const insidePath = '\\\\srv\\a\\gone.txt';
    const neighboringSharePath = '\\\\srv\\ab\\gone.txt';
    const makeEntry = (filePath: string, objectKey: string, missingSince?: string): ManifestEntry => ({
      path: filePath,
      objectKey,
      size: 10,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: generatedAt,
      ...(missingSince === undefined ? {} : { missingSince }),
    });
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [insidePath]: makeEntry(insidePath, 'inside-share'),
        [neighboringSharePath]: makeEntry(neighboringSharePath, 'neighboring-share', oldMissingSince),
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [insidePath, neighboringSharePath],
        updatedAt: generatedAt,
      }),
    });

    expect(await sync.plan([], { scope: { scannedRoots: ['\\\\srv\\a'], unreadable: [] } }))
      .toEqual([{ path: insidePath, action: 'mark-missing', size: 10 }]);
    const result = await sync.run([], undefined, { scope: { scannedRoots: ['\\\\srv\\a'], unreadable: [] } });
    expect(result.manifest.entries[neighboringSharePath]?.missingSince).toBe(oldMissingSince);
    expect(result.manifest.entries[neighboringSharePath]).toBeDefined();
    expect(storage.commits.flatMap(({ deleted }) => deleted)).not.toContain('neighboring-share');
  });

  it('matches unreadable paths without case or Unicode normalization differences and keeps segment boundaries', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const casePath = '/vault/Folder/gone.txt';
    const unicodePath = '/vault/Caf\u00e9/gone.txt';
    const boundaryPath = '/vault/data2/gone.txt';
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const missingSince = '2025-11-01T00:00:00.000Z';
    const makeEntry = (filePath: string, objectKey: string): ManifestEntry => ({
      path: filePath,
      objectKey,
      size: 10,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: generatedAt,
      missingSince,
    });
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [casePath]: makeEntry(casePath, 'case-current'),
        [unicodePath]: makeEntry(unicodePath, 'unicode-current'),
        [boundaryPath]: makeEntry(boundaryPath, 'boundary-current'),
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      retentionDays: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [casePath, unicodePath, boundaryPath],
        updatedAt: generatedAt,
      }),
    });

    const items = await sync.plan([], {
      scope: {
        scannedRoots: ['/vault'],
        unreadable: ['/VAULT/fOLDER', '/vault/cafe\u0301', '/vault/data'],
      },
    });

    expect(items).toEqual([{ path: boundaryPath, action: 'delete-expired', size: 10 }]);
  });

  it('does not treat an NFD Windows directory as scanned when only its NFC form was scanned', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const root = 'C:\\資料\\\u30AC';
    const nfdPath = 'C:\\資料\\カ\u3099\\old.txt';
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const oldMissingSince = '2025-11-01T00:00:00.000Z';
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [nfdPath]: {
          path: nfdPath,
          objectKey: 'nfd-old-file',
          size: 10,
          mtimeMs: 1,
          sha256: '0'.repeat(64),
          uploadedAt: generatedAt,
          missingSince: oldMissingSince,
        },
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      retentionDays: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [nfdPath],
        updatedAt: generatedAt,
      }),
    });
    const scope = { scannedRoots: [root], unreadable: [] };

    expect(await sync.plan([], { scope })).toEqual([]);
    const result = await sync.run([], undefined, { scope });
    expect(result.manifest.entries[nfdPath]).toEqual(manifest.entries[nfdPath]);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).not.toContain('nfd-old-file');
  });

  it('protects NFC and NFD Windows paths under unreadable roots in either Unicode form', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const nfcPath = 'C:\\資料\\\u30AC\\one.txt';
    const nfdPath = 'C:\\資料\\カ\u3099\\two.txt';
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const missingSince = '2025-11-01T00:00:00.000Z';
    const makeEntry = (filePath: string, objectKey: string): ManifestEntry => ({
      path: filePath,
      objectKey,
      size: 10,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: generatedAt,
      missingSince,
    });
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [nfcPath]: makeEntry(nfcPath, 'nfc-locked'),
        [nfdPath]: makeEntry(nfdPath, 'nfd-locked'),
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      retentionDays: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [nfcPath, nfdPath],
        updatedAt: generatedAt,
      }),
    });

    expect(await sync.plan([], {
      scope: {
        scannedRoots: ['C:\\資料'],
        unreadable: ['C:\\資料\\カ\u3099', 'C:\\資料\\\u30AC'],
      },
    })).toEqual([]);
  });

  it('does not normalize UNC server or share names when matching scanned roots', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const nfcServerRoot = '\\\\\u30AC\\share';
    const nfdServerPath = '\\\\カ\u3099\\share\\old-server.txt';
    const nfcShareRoot = '\\\\nas\\\u30AC';
    const nfdSharePath = '\\\\nas\\カ\u3099\\old-share.txt';
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const oldMissingSince = '2025-11-01T00:00:00.000Z';
    const makeEntry = (filePath: string, objectKey: string): ManifestEntry => ({
      path: filePath,
      objectKey,
      size: 10,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: generatedAt,
      missingSince: oldMissingSince,
    });
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [nfdServerPath]: makeEntry(nfdServerPath, 'nfd-unc-server'),
        [nfdSharePath]: makeEntry(nfdSharePath, 'nfd-unc-share'),
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      retentionDays: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [nfdServerPath, nfdSharePath],
        updatedAt: generatedAt,
      }),
    });

    const result = await sync.run([], undefined, {
      scope: { scannedRoots: [nfcServerRoot, nfcShareRoot], unreadable: [] },
    });

    expect(result.manifest.entries[nfdServerPath]).toEqual(manifest.entries[nfdServerPath]);
    expect(result.manifest.entries[nfdSharePath]).toEqual(manifest.entries[nfdSharePath]);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).not.toEqual(expect.arrayContaining(['nfd-unc-server', 'nfd-unc-share']));
  });

  it('normalizes UNC server and share names when protecting unreadable paths', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const nfdServerRoot = '\\\\カ\u3099\\share';
    const nfcServerPath = '\\\\\u30AC\\share\\server.txt';
    const nfdShareRoot = '\\\\nas\\カ\u3099';
    const nfcSharePath = '\\\\nas\\\u30AC\\share.txt';
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const missingSince = '2025-11-01T00:00:00.000Z';
    const makeEntry = (filePath: string, objectKey: string): ManifestEntry => ({
      path: filePath,
      objectKey,
      size: 10,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: generatedAt,
      missingSince,
    });
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [nfcServerPath]: makeEntry(nfcServerPath, 'nfc-unc-server-locked'),
        [nfcSharePath]: makeEntry(nfcSharePath, 'nfc-unc-share-locked'),
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      graceDays: 30,
      retentionDays: 0,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({
        version: 1,
        knownPaths: [nfcServerPath, nfcSharePath],
        updatedAt: generatedAt,
      }),
    });

    expect(await sync.plan([], {
      scope: {
        scannedRoots: [nfdServerRoot, nfdShareRoot],
        unreadable: ['\\\\\u30AC\\share', '\\\\nas\\\u30AC'],
      },
    })).toEqual([]);
  });

  it('treats double-slash roots as POSIX paths when the manifest path is POSIX', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const root = '//a/b';
    const filePath = '//a/b/gone.txt';
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [filePath]: {
          path: filePath,
          objectKey: 'posix-double-slash',
          size: 10,
          mtimeMs: 1,
          sha256: '0'.repeat(64),
          uploadedAt: generatedAt,
        },
      },
    };
    await seedManifest(storage, crypto, manifest);
    const sync = engine(storage, crypto, {
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      stateStore: createMemoryStateStore({ version: 1, knownPaths: [filePath], updatedAt: generatedAt }),
    });

    expect(await sync.plan([], { scope: { scannedRoots: [root], unreadable: [] } }))
      .toEqual([{ path: filePath, action: 'mark-missing', size: 10 }]);
  });

  it('keeps successful uploads in the manifest and resumes failed files on the next run', async () => {
    const dir = await makeTempDir();
    const one = path.join(dir, 'one.txt');
    const two = path.join(dir, 'two.txt');
    await writeFile(one, 'one');
    await writeFile(two, 'two');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.uploadBehavior.failAt = 2;
    const sync = engine(storage, crypto, { concurrency: 1 });
    const candidates = [await candidate(one), await candidate(two)];
    const first = await sync.run(candidates);

    expect(first.manifest.entries[one]).toBeDefined();
    expect(first.manifest.entries[two]).toBeUndefined();
    expect(first.failed.map(({ path: failedPath }) => failedPath)).toContain(two);
    const second = await sync.run(candidates);
    expect(second.manifest.entries[two]).toBeDefined();
    expect(second.uploaded).toBe(1);
  });

  it('keeps only accepted replacements and retries missing and rejected files on the next run', async () => {
    const dir = await makeTempDir();
    const files = ['missing.txt', 'rejected.txt', 'accepted.txt'].map((name) => path.join(dir, name));
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const stateStore = createMemoryStateStore();
    for (const file of files) await writeFile(file, 'original');
    const sync = engine(storage, crypto, { retentionDays: 7, stateStore });
    const initial = await sync.run(await Promise.all(files.map((file) => candidate(file))));
    for (const file of files) await writeFile(file, 'changed contents');
    const scan = await Promise.all(files.map((file) => candidate(file)));
    const commit = storage.api.commit;
    let reject = true;
    storage.api.commit = async (uploaded, deleted, manifest, deleteBaseVersion) => {
      const result = await commit(uploaded, deleted, manifest, deleteBaseVersion);
      if (!reject || uploaded.length === 0) return result;
      reject = false;
      const [missing, rejected] = storage.uploadRequests.at(-1)!.map(({ objectKey }) => objectKey);
      storage.objects.delete(missing!);
      storage.objects.delete(rejected!);
      return { ...result, missingObjectKeys: [missing!], rejectedObjectKeys: [rejected!] };
    };
    const partial = await sync.run(scan);
    expect(partial.uploaded).toBe(1);
    expect(partial.failed).toEqual([
      { path: files[0], error: 'Uploaded object is missing on the server' },
      { path: files[1], error: 'Uploaded object was rejected by the server' },
    ]);
    for (const file of files.slice(0, 2)) expect(partial.manifest.entries[file]).toEqual(initial.manifest.entries[file]);
    expect(partial.manifest.entries[files[2]!]!.objectKey).not.toBe(initial.manifest.entries[files[2]!]!.objectKey);
    expect((await stateStore.load()).knownPaths).toEqual([files[2]]);
    expect((await engine(storage, crypto, { stateStore }).run(scan)).uploaded).toBe(2);
  });

  it('aborts a second sync before touching remote storage when the state lock is held', async () => {
    const dir = await makeTempDir();
    const stateStore = createFileStateStore(dir, 'test-scope');
    const storage = makeFakeStorage(fakeCipher());
    const release = await stateStore.acquireLock!();
    try {
      await expect(engine(storage, fakeCipher(), { stateStore }).run([])).rejects.toThrow('locked');
      expect(storage.downloadRequests).toEqual([]);
    } finally {
      await release();
    }
    expect((await engine(storage, fakeCipher(), { stateStore }).run([])).failed).toEqual([]);
  });

  it('reports state recovery and saves the new state on the file-backed sync path', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'sync.json');
    await writeFile(filePath, '{');
    const stateStore = createFileStateStore(filePath);
    const storage = makeFakeStorage(fakeCipher());
    const result = await engine(storage, fakeCipher(), { stateStore }).run([]);
    expect(result.warnings).toEqual(['state-recovered-invalid-json']);
    expect(await readdir(dir)).toEqual(['sync.json', expect.stringMatching(/^sync\.json\.corrupt-/)]);
    expect(await stateStore.load()).not.toHaveProperty('recovered');
  });

  it('recovers next sync when manifest PUT succeeded but its commit failed', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'manifest-save-fails.txt');
    await writeFile(filePath, 'already in r2');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.state.manifestCommitFailuresRemaining = 1;
    const sync = engine(storage, crypto);
    const candidates = [await candidate(filePath)];
    const first = await sync.run(candidates);
    const objectKey = storage.uploadRequests[0]![0]!.objectKey;

    expect(first.manifest.entries[filePath]).toBeUndefined();
    expect(first.failed.some(({ path: failedPath, error }) => failedPath === MANIFEST_OBJECT_KEY && error.includes('Manifest save failed'))).toBe(true);
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(storage.objects.has(MANIFEST_OBJECT_KEY)).toBe(false);
    const firstStageKey = storage.commits[1]?.manifest?.stagingKey;
    expect(firstStageKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
    expect(storage.objects.has(firstStageKey ?? '')).toBe(true);
    expect(storage.commits[0]?.uploaded).toEqual([objectKey]);
    expect(storage.commits[1]?.uploaded).toEqual([]);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);

    const second = await sync.run(candidates);
    expect(second.manifest.entries[filePath]).toBeDefined();
    expect(second.manifest.entries[filePath]!.objectKey).toBe(objectKey);
    expect(storage.commits.filter(({ uploaded }) => uploaded.length)).toHaveLength(1);
    expect(storage.commits.at(-1)?.uploaded).toEqual([]);
    expect(storage.commits.at(-1)?.manifest?.stagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
    expect(storage.commits.at(-1)?.manifest?.stagingKey).toBe(firstStageKey);
    expect(storage.downloadRequests.some((keys) => keys.includes(MANIFEST_OBJECT_KEY))).toBe(true);
    expect(storage.objects.has(objectKey)).toBe(true);

    const third = await sync.run(candidates);
    expect(third.failed).toEqual([]);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(third.manifest.entries[filePath]!.objectKey).toBe(objectKey);
    expect(storage.objects.has(objectKey)).toBe(true);
  });

  describe('initial manifest recovery', () => {
    async function interruptFirstBackup(applied = false) {
      const dir = await makeTempDir();
      const a = path.join(dir, 'A', 'a.txt');
      const b = path.join(dir, 'B', 'b.txt');
      await mkdir(path.dirname(a));
      await mkdir(path.dirname(b));
      await writeFile(a, 'first');
      const fixedTime = new Date('2026-01-01T00:00:00Z');
      await utimes(a, fixedTime, fixedTime);
      await writeFile(b, 'second');
      const options = (file: string) => ({ scope: { scannedRoots: [path.dirname(file)], unreadable: [] } });
      const crypto = fakeCipher();
      const storage = makeFakeStorage(crypto);
      const stateStore = createFileStateStore(dir, 'account');
      const commit = storage.api.commit;
      let original!: ManifestCommitRequest;
      storage.api.commit = async (uploaded, deleted, manifest, deleteBaseVersion) => {
        if (!manifest) return commit(uploaded, deleted, manifest, deleteBaseVersion);
        original = manifest;
        if (applied) await commit(uploaded, deleted, manifest);
        throw new Error('Connection lost');
      };
      const first = await engine(storage, crypto, { stateStore, retentionDays: 7 }).run([await candidate(a)], undefined, options(a));
      expect(first.failed).toEqual([{ path: MANIFEST_OBJECT_KEY, error: expect.stringContaining('Connection lost') }]);
      const key = storage.commits[0]!.uploaded[0]!;
      expect((await stateStore.load()).unpublishedUploads).toEqual([[key, {
        path: a, sha256: createHash('sha256').update('first').digest('hex'),
        size: 5, mtimeMs: fixedTime.getTime(), createdAt: fixedTime.toISOString(),
      }]]);
      storage.api.commit = commit;
      const restart = (retentionDays: 0 | 7 = 7) => engine(storage, crypto, {
        stateStore: createFileStateStore(dir, 'account'), retentionDays,
      });
      return { a, b, storage, key, original, options, stateStore, restart };
    }

    it.each([true, false])('reuses the same plan in a different scan order only if all files were staged (complete: %s)', async (complete) => {
      const dir = await makeTempDir();
      const files = [path.join(dir, 'a.txt'), path.join(dir, 'b.txt')];
      for (const file of files) await writeFile(file, file);
      const scan = await Promise.all(files.map((file) => candidate(file)));
      const storage = makeFakeStorage(fakeCipher());
      storage.state.manifestCommitFailuresRemaining = 1;
      if (!complete) storage.uploadBehavior.failAt = 2;
      const restart = () => engine(storage, fakeCipher(), { stateStore: createFileStateStore(dir, 'account'), concurrency: 1 });
      const first = await restart().run(scan, undefined, { scope: { scannedRoots: files, unreadable: [] } });
      expect(first.failed.map(({ path }) => path)).toEqual(complete ? [MANIFEST_OBJECT_KEY] : [files[1], MANIFEST_OBJECT_KEY]);
      const stage = storage.commits.at(-1)!.manifest!;
      expect(stage).toStrictEqual({ stagingKey: expect.any(String), baseVersion: 0, deletionEpoch: 0 });
      const puts = storage.putContentLengths.length;
      const result = await restart().run([...scan].reverse(), undefined, { scope: { scannedRoots: [...files].reverse(), unreadable: [] } });
      expect(result).toMatchObject({ uploaded: 2, failed: [] });
      expect(Object.keys(result.manifest.entries).sort()).toEqual(files);
      expect(storage.state.manifestVersion).toBe(1);
      if (complete) {
        expect(storage.commits.at(-1)!.manifest).toStrictEqual(stage);
        expect(storage.putContentLengths).toHaveLength(puts);
      } else {
        expect(storage.commits.at(-1)!.manifest!.stagingKey).not.toBe(stage.stagingKey);
        expect(storage.state.deletionEpoch).toBe(1);
      }
    });

    it('rebuilds an unpublished version 1 manifest after upgrading even when the scan matches', async () => {
      const { a, storage, key, original, options, stateStore, restart } = await interruptFirstBackup();
      const local = await candidate(a);
      const scope = options(a).scope;
      const staged = await fakeCipher().decryptJson<Manifest>(new Uint8Array([1]), storage.objects.get(original.stagingKey)!);
      const legacyFingerprint = createHash('sha256');
      legacyFingerprint.update(JSON.stringify([7, scope.scannedRoots, scope.unreadable]));
      legacyFingerprint.update(JSON.stringify([a, local.entry.size, local.entry.mtimeMs, staged.entries[a].sha256]));
      const legacy = await fakeCipher().encryptJson(new Uint8Array([1]), { ...staged, version: 1 });
      storage.objects.set(original.stagingKey, Buffer.from(legacy));
      await stateStore.save({
        ...await stateStore.load(),
        pendingManifest: { ...original, planFingerprint: legacyFingerprint.digest('hex') },
      });

      const result = await restart().run([local], undefined, options(a));
      expect(result).toMatchObject({ failed: [], uploaded: 1, manifest: { version: 4 } });
      expect(result.manifest.entries[a].sha256).toBe(staged.entries[a].sha256);
      expect(storage.commits.at(-1)?.manifest?.stagingKey).not.toBe(original.stagingKey);
      expect(storage.objects.has(original.stagingKey)).toBe(false);
      expect(result.manifest.entries[a].objectKey).toBe(key);
      expect(storage.objects.has(key)).toBe(true);
    });

    it.each([true, false])('recovers committed A alongside B after a root change (fence: %s)', async (fenced) => {
      const { a, b, storage, key, original, options, stateStore, restart } = await interruptFirstBackup();
      if (!fenced) {
        const download = storage.api.downloadUrls;
        storage.api.downloadUrls = async (keys) => {
          const result = await download(keys);
          delete result.manifestDeletionEpoch;
          return result;
        };
      }
      const result = await restart().run([await candidate(b, 'review')], undefined, options(b));
      expect(result.failed).toEqual([]);
      expect(Object.keys(result.manifest.entries).sort()).toEqual([a, b]);
      expect(result.manifest.entries[a].objectKey).toBe(key);
      expect(storage.state.manifestVersion).toBe(1);
      expect(storage.commits.some(({ manifest }) => manifest?.stagingKey === original.stagingKey)).toBe(false);
      expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual(fenced ? [original.stagingKey] : []);
      expect(storage.objects.has(key)).toBe(true);
      expect(storage.objects.has(original.stagingKey)).toBe(!fenced);
      expect((await stateStore.load()).unpublishedUploads).toEqual(fenced ? undefined : [[original.stagingKey, null]]);
      if (fenced) {
        expect(storage.state.deletionEpoch).toBe(1);
        // The fenced cleanup already released and deleted the abandoned staging
        // object, so a later attempt to publish it no longer fails on a deletion-epoch
        // mismatch (409) - it fails immediately because the staged object is gone (400).
        // Either way the stale manifest can never be adopted.
        await expect(storage.api.commit([], [], original)).rejects.toMatchObject({ status: 400 });
      }
    });

    it('settles an applied A before planning B and preserves the journal if the lookup fails', async () => {
      const { a, b, storage, key, original, options, stateStore, restart } = await interruptFirstBackup(true);
      const journal = await stateStore.load();
      const commit = storage.api.commit;
      const current = [await candidate(b)];
      storage.api.commit = async () => { throw new Error('Receipt unavailable'); };
      await expect(restart().run(current, undefined, options(b))).rejects.toThrow('Receipt unavailable');
      expect(await stateStore.load()).toEqual(journal);
      expect(storage.objects.has(key)).toBe(true);

      storage.api.commit = commit;
      const result = await restart().run(current, undefined, options(b));
      expect(storage.commits[2]?.manifest).toStrictEqual(original);
      expect(result).toMatchObject({ uploaded: 2, failed: [] });
      expect(result.manifest.entries[a]?.objectKey).toBe(key);
      expect(result.manifest.entries[a]?.missingSince).toBeUndefined();
      expect(result.manifest.entries[b]).toBeDefined();
      expect(storage.state.manifestVersion).toBe(2);
      expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
      expect(storage.objects.has(key)).toBe(true);
      expect((await stateStore.load()).knownPaths).toEqual([a, b]);
    });

    it('protects A if its delayed publication wins the race with fenced cleanup', async () => {
      const { a, b, storage, key, original, options, restart } = await interruptFirstBackup();
      const commit = storage.api.commit;
      storage.api.commit = async (uploaded, deleted, manifest, deleteBaseVersion) => {
        if (deleted.includes(original.stagingKey)) await commit([], [], original);
        return commit(uploaded, deleted, manifest, deleteBaseVersion);
      };
      const result = await restart().run([await candidate(b)], undefined, options(b));
      expect(result.failed).toEqual([]);
      expect(result.warnings).toEqual(['pending-delete-failed:1']);
      expect(result.manifest.entries[a]?.objectKey).toBe(key);
      expect(result.manifest.entries[b]).toBeDefined();
      expect(storage.objects.has(key)).toBe(true);
    });

    it('preserves both files when stage cleanup fails and the replacement publication loses its reply', async () => {
      const { a, b, key, original, storage, options, restart, stateStore } = await interruptFirstBackup();
      const commit = storage.api.commit;
      storage.api.commit = async (uploaded, deleted, manifest, deleteBaseVersion) => {
        if (deleted.length) throw new Error('Cleanup offline');
        const result = await commit(uploaded, deleted, manifest, deleteBaseVersion);
        if (manifest) throw new Error('Response lost');
        return result;
      };
      const scan = [await candidate(b)];
      const interrupted = await restart().run(scan, undefined, options(b));
      expect(interrupted.failed).toEqual([
        { path: MANIFEST_OBJECT_KEY, error: expect.stringContaining('Manifest save failed') },
      ]);
      expect(interrupted.warnings).toEqual(['pending-delete-failed:1']);
      expect(storage.objects.has(key)).toBe(true);
      storage.api.commit = commit;
      const result = await restart().run(scan, undefined, options(b));
      expect(result).toMatchObject({ uploaded: 2, failed: [] });
      expect(result.manifest.entries[a].objectKey).toBe(key);
      expect(storage.objects.has(key)).toBe(true);
      expect(storage.objects.has(original.stagingKey)).toBe(false);
      expect((await stateStore.load()).unpublishedUploads).toBeUndefined();
      expect(storage.objects.has(result.manifest.entries[b]!.objectKey)).toBe(true);
      expect(storage.state.manifestVersion).toBe(1);
    });

    it.each(['legacy journal', 'changed root', 'changed retention'])(
      'rebuilds the stage for the same file with a %s', async (scenario) => {
        const { a, key, storage, original, stateStore, options, restart } = await interruptFirstBackup();
        if (scenario === 'legacy journal') {
          await stateStore.save({ ...await stateStore.load(), pendingManifest: original });
        }
        const scope = options(a).scope;
        if (scenario === 'changed root') scope.scannedRoots = [path.dirname(path.dirname(a))];
        const retention = scenario === 'changed retention' ? 0 : 7;
        const result = await restart(retention).run([await candidate(a)], undefined, { scope });
        expect(result.failed).toEqual([]);
        expect(result.manifest.retentionDays).toBe(retention);
        expect(result.manifest.entries[a]!.objectKey).toBe(key);
        expect(storage.objects.has(key)).toBe(true);
        expect(storage.commits.some(({ manifest }) => manifest?.stagingKey === original.stagingKey)).toBe(false);
      },
    );

    it.each([true, false])('backs up changed content with identical size and mtime (already applied: %s)', async (applied) => {
      const { a, storage, key, options, restart } = await interruptFirstBackup(applied);
      const previous = await stat(a);
      await writeFile(a, 'other');
      await utimes(a, previous.atime, previous.mtime);
      expect(await stat(a)).toMatchObject({ size: previous.size, mtimeMs: previous.mtimeMs });
      const result = await restart().run([await candidate(a)], undefined, options(a));
      expect(result.failed).toEqual([]);
      expect(result.manifest.entries[a]?.sha256).toBe(createHash('sha256').update('other').digest('hex'));
      expect(storage.state.manifestVersion).toBe(applied ? 2 : 1);
      expect(storage.objects.has(key)).toBe(true);
      expect(result.manifest.entries[a]?.versions?.[0]?.objectKey).toBe(key);
    });

    it('publishes already committed data when the selected source becomes unreadable', async () => {
      const { a, key, storage, options, restart } = await interruptFirstBackup();
      const stale = await candidate(a);
      await rm(a);
      const result = await restart().run([stale], undefined, options(a));
      expect(result.failed).toEqual([{ path: a, error: expect.any(String) }]);
      expect(result.manifest.entries[a].objectKey).toBe(key);
      expect(result.uploaded).toBe(1);
      expect(storage.state.manifestVersion).toBe(1);
    });
  });

  it('preserves unpublished data when the server does not advertise deletion fencing', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const key = 'K'.repeat(43);
    storage.objects.set(key, Buffer.from('unpublished fixture'));
    const stateStore = createMemoryStateStore({
      version: 1, knownPaths: [], updatedAt: new Date().toISOString(), unpublishedUploads: [[key, null]],
    });
    const downloadUrls = storage.api.downloadUrls;
    storage.api.downloadUrls = async (keys) => {
      const snapshot = await downloadUrls(keys);
      delete snapshot.manifestDeletionEpoch;
      return snapshot;
    };

    await engine(storage, crypto, { stateStore }).cleanupPendingUploads();
    expect(storage.commits).toEqual([]);
    expect(storage.objects.has(key)).toBe(true);
    expect((await stateStore.load()).unpublishedUploads).toEqual([[key, null]]);
  });

  it.each([
    { applied: true, readFails: false },
    { applied: true, readFails: true },
    { applied: false, readFails: false },
    { applied: false, readFails: true },
  ])('checks remote references after a lost manifest reply (applied=$applied, readFails=$readFails)', async ({ applied, readFails }) => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'lost-manifest-response.txt');
    await writeFile(filePath, 'manifest response lost');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const commit = storage.api.commit;
    const downloadUrls = storage.api.downloadUrls;
    let loseReply = true;
    let failDownload = false;
    storage.api.commit = async (uploaded, deleted, manifest, deleteBaseVersion) => {
      if (manifest && loseReply) {
        loseReply = false;
        if (applied) await commit(uploaded, deleted, manifest, deleteBaseVersion);
        failDownload = readFails;
        throw new Error('Manifest reply lost');
      }
      return commit(uploaded, deleted, manifest, deleteBaseVersion);
    };
    storage.api.downloadUrls = async (keys) => {
      if (failDownload) {
        failDownload = false;
        throw new Error('Remote read unavailable');
      }
      return downloadUrls(keys);
    };
    const sync = engine(storage, crypto);
    const candidates = [await candidate(filePath)];
    const first = await sync.run(candidates);
    const key = storage.uploadRequests[0]![0]!.objectKey;
    expect(first.failed).toEqual([
      { path: MANIFEST_OBJECT_KEY, error: expect.stringContaining('Manifest reply lost') },
    ]);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(storage.objects.has(key)).toBe(true);

    if (!applied) expect(storage.state.manifestVersion).toBe(0);
    if (readFails) await expect(sync.run(candidates)).rejects.toThrow('Remote read unavailable');
    const retried = await sync.run(candidates);
    expect(retried.failed).toEqual([]);
    expect(retried.uploaded).toBe(1);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(storage.objects.has(key)).toBe(true);
    expect(storage.state.manifestVersion).toBe(1);

    const afterAdvance = await sync.run(candidates);
    expect(afterAdvance.failed).toEqual([]);
    expect(afterAdvance.manifest.entries[filePath]?.objectKey).toBe(key);
    expect(storage.commits.filter(({ uploaded }) => uploaded.length)).toHaveLength(1);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(storage.objects.has(key)).toBe(true);
  });

  it('preserves a key when a retried CAS applies after the response was lost', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'late-manifest-commit.txt');
    await writeFile(filePath, 'published after the response is lost');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.state.manifestConflictsRemaining = 1;
    storage.state.conflictManifest = { version: 1, generatedAt: new Date().toISOString(), entries: {}, retentionDays: 0 };
    const commit = storage.api.commit;
    let applyLostCommit: (() => ReturnType<typeof commit>) | undefined;
    storage.api.commit = async (uploaded, deleted, manifest, deleteBaseVersion) => {
      if (manifest?.baseVersion === 1 && !applyLostCommit) {
        applyLostCommit = () => commit(uploaded, deleted, manifest, deleteBaseVersion);
        throw new Error('Manifest reply lost');
      }
      return commit(uploaded, deleted, manifest, deleteBaseVersion);
    };
    const sync = engine(storage, crypto);
    const candidates = [await candidate(filePath)];
    const first = await sync.run(candidates);
    const key = storage.uploadRequests[0]![0]!.objectKey;
    expect(first.failed[0]?.error).toContain('Manifest reply lost');
    expect(storage.state.manifestVersion).toBe(1);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);

    expect((await applyLostCommit?.())?.manifest?.status).toBe('applied');
    const retried = await sync.run(candidates);
    expect(retried.failed).toEqual([]);
    expect(retried.uploaded).toBe(1);
    expect(retried.manifest.entries[filePath]?.objectKey).toBe(key);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(storage.objects.has(key)).toBe(true);
  });

  it('merges concurrent additions after one client loses the manifest version race', async () => {
    const dir = await makeTempDir();
    const fileA = path.join(dir, 'device-a.txt');
    const fileB = path.join(dir, 'device-b.txt');
    await writeFile(fileA, 'from A');
    await writeFile(fileB, 'from B');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    let readCount = 0;
    let releaseReads: (() => void) | undefined;
    const readBarrier = new Promise<void>((resolve) => { releaseReads = resolve; });
    let releaseACommit: (() => void) | undefined;
    const aCommitted = new Promise<void>((resolve) => { releaseACommit = resolve; });
    const concurrentApi = (device: 'A' | 'B'): VaultApiClient => ({
      ...storage.api,
      async downloadUrls(keys) {
        const snapshot = await storage.api.downloadUrls(keys);
        if (keys.includes(MANIFEST_OBJECT_KEY)) {
          readCount += 1;
          if (readCount === 2) releaseReads?.();
          await readBarrier;
        }
        return snapshot;
      },
      async commit(uploaded, deleted, manifest, deleteBaseVersion) {
        if (device === 'B' && manifest) await aCommitted;
        const result = await storage.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
        if (device === 'A' && manifest) releaseACommit?.();
        return result;
      },
    });
    const syncA = engine({ ...storage, api: concurrentApi('A') }, crypto);
    const syncB = engine({ ...storage, api: concurrentApi('B') }, crypto);

    const [resultA, resultB] = await Promise.all([
      syncA.run([await candidate(fileA)]),
      syncB.run([await candidate(fileB)]),
    ]);

    expect(resultA.failed).toEqual([]);
    expect(resultB.failed).toEqual([]);
    const latest = await crypto.decryptJson<Manifest>(new Uint8Array([1]), new Uint8Array(storage.objects.get(MANIFEST_OBJECT_KEY)!));
    expect(latest.entries[fileA]).toBeDefined();
    expect(latest.entries[fileB]).toBeDefined();
    expect(storage.state.manifestVersion).toBe(2);
    const manifestRequests = storage.commits.filter(({ manifest }) => manifest !== undefined);
    expect(manifestRequests).toHaveLength(3);
    expect(new Set(manifestRequests.map(({ manifest }) => manifest?.stagingKey)).size).toBe(3);
    expect(manifestRequests.map(({ manifest }) => manifest?.baseVersion)).toEqual([0, 0, 1]);
    expect(storage.commits.every(({ uploaded }) => uploaded.every((key) => key !== MANIFEST_OBJECT_KEY && !isManifestStagingKey(key)))).toBe(true);
  });

  it('stops after five manifest conflicts and uses a fresh staging key for every attempt', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'conflict-limit.txt');
    await writeFile(filePath, 'recover data when manifest conflicts');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.state.manifestConflictsRemaining = 5;

    const result = await engine(storage, crypto).run([await candidate(filePath)]);
    const manifestRequests = storage.commits.filter(({ manifest }) => manifest !== undefined);
    const stagingKeys = manifestRequests.map(({ manifest }) => manifest?.stagingKey);

    expect(result.failed.some(({ path: failedPath, error }) => failedPath === MANIFEST_OBJECT_KEY && error.includes('conflicted 5 times'))).toBe(true);
    const unpublishedKey = storage.uploadRequests[0]![0]!.objectKey;
    expect(storage.objects.has(unpublishedKey)).toBe(true);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(manifestRequests).toHaveLength(5);
    expect(new Set(stagingKeys).size).toBe(5);
    expect(stagingKeys.every((key) => typeof key === 'string' && /^manifest-[A-Za-z0-9_-]{16,64}\.enc$/.test(key))).toBe(true);
    expect([...storage.objects.keys()].some(isManifestStagingKey)).toBe(false);
  });

  it('reapplies only local missing and delete changes onto a newer remote manifest', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const expiredPath = '/saved/expired.sav';
    const missingPath = '/saved/missing.sav';
    const remoteOnlyPath = '/saved/remote-only.sav';
    const entry = (filePath: string, missingSince?: string): Manifest['entries'][string] => ({
      path: filePath,
      objectKey: crypto.objectKeyForPath(new Uint8Array([1]), filePath),
      size: 1,
      mtimeMs: 1,
      sha256: '0'.repeat(64),
      uploadedAt: '2025-01-01T00:00:00.000Z',
      ...(missingSince ? { missingSince } : {}),
    });
    const baseManifest: Manifest = {
      version: 1,
      generatedAt: '2025-12-01T00:00:00.000Z',
      entries: {
        [expiredPath]: entry(expiredPath, '2025-10-01T00:00:00.000Z'),
        [missingPath]: entry(missingPath),
      },
    };
    storage.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await crypto.encryptJson(new Uint8Array([1]), baseManifest)));
    storage.state.manifestVersion = 1;
    storage.state.manifestConflictsRemaining = 1;
    storage.state.conflictManifest = {
      ...baseManifest,
      generatedAt: '2025-12-02T00:00:00.000Z',
      entries: { ...baseManifest.entries, [remoteOnlyPath]: entry(remoteOnlyPath) },
    };

    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const sync = engine(storage, crypto, {
      stateStore: createMemoryStateStore({ version: 1, knownPaths: Object.keys(baseManifest.entries), updatedAt: '2025-01-01T00:00:00.000Z' }),
      now: () => currentTime,
      graceDays: 30,
    });
    const result = await sync.run([]);

    expect(result.failed).toEqual([]);
    expect(result.manifest.entries[expiredPath]).toBeUndefined();
    expect(result.manifest.entries[missingPath]?.missingSince).toBe('2026-01-01T00:00:00.000Z');
    expect(result.manifest.entries[remoteOnlyPath]).toBeDefined();
    expect(result.manifest.pendingDeleted).toEqual([
      expect.objectContaining({ key: baseManifest.entries[expiredPath].objectKey, path: expiredPath }),
    ]);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    currentTime = new Date('2026-01-08T00:00:00.000Z');
    storage.state.serverTimeMs = currentTime.getTime();
    await sync.run([], undefined, { scope: { scannedRoots: ['/saved'], unreadable: [] } });
    expect(storage.commits.at(-1)?.deleted).toContain(baseManifest.entries[expiredPath]?.objectKey);
    expect(storage.commits.filter(({ manifest }) => manifest !== undefined).map(({ manifest }) => manifest?.baseVersion)).toEqual([1, 2]);
  });

  it('confirms a data commit on the next run and publishes the existing object', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'commit-retry.txt');
    await writeFile(filePath, 'saved before commit');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.state.commitFailuresRemaining = 1;
    const sync = engine(storage, crypto);
    const candidates = [await candidate(filePath)];
    const first = await sync.run(candidates);
    const objectKey = storage.uploadRequests[0]![0]!.objectKey;

    expect(first.manifest.entries[filePath]).toBeUndefined();
    expect(first.failed).toEqual([
      { path: filePath, error: expect.stringContaining('Commit failed') },
    ]);
    expect(first.warnings).toBeUndefined();
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);

    storage.state.commitFailuresRemaining = 1;
    expect(await sync.run(candidates)).toMatchObject({
      uploaded: 0, failed: [{ path: filePath, error: 'Previous upload could not be confirmed' }],
    });
    expect(storage.putContentLengths).toHaveLength(1);
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);

    const beforeRetry = storage.commits.length;
    const second = await sync.run(candidates);

    expect(second.uploaded).toBe(1);
    expect(second.failed).toEqual([]);
    expect(second.manifest.entries[filePath]).toBeDefined();
    expect(second.manifest.entries[filePath]!.objectKey).toBe(objectKey);
    expect(storage.commits[beforeRetry]?.uploaded).toEqual([objectKey]);
    expect(storage.commits.filter(({ uploaded }) => uploaded.includes(objectKey))).toHaveLength(3);
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(storage.putContentLengths).toHaveLength(2);
    await sync.run(candidates);
    expect(storage.commits.at(-1)?.uploaded ?? []).not.toContain(objectKey);
  });

  it('batches 1,200 uploads into commits of 500, 500, and 200 with the manifest last', async () => {
    const dir = await makeTempDir();
    const candidates = [];
    for (let index = 0; index < 1200; index += 1) {
      const filePath = path.join(dir, `small-${index}.txt`);
      await writeFile(filePath, 'x');
      candidates.push(await candidate(filePath));
    }
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);

    const result = await engine(storage, crypto, { concurrency: 25 }).run(candidates);

    expect(result.failed).toEqual([]);
    expect(storage.commits.map(({ uploaded }) => uploaded.length)).toEqual([500, 500, 200, 0]);
    expect(storage.commits.at(-1)?.manifest?.stagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
    expect(storage.commits.every(({ uploaded }) => uploaded.every((key) => key !== MANIFEST_OBJECT_KEY && !isManifestStagingKey(key)))).toBe(true);
    expect(storage.commits.every(({ uploaded, deleted }) => uploaded.length <= 500 && deleted.length <= 500)).toBe(true);

    const uploadedKeys = storage.commits.flatMap(({ uploaded }) => uploaded);
    const deletedKeys = storage.commits.flatMap(({ deleted }) => deleted);
    const expectedUploadKeys = candidates.map(({ entry }) => result.manifest.entries[entry.path]!.objectKey);
    expect(uploadedKeys).toHaveLength(expectedUploadKeys.length);
    expect(new Set(uploadedKeys).size).toBe(expectedUploadKeys.length);
    expect([...uploadedKeys].sort()).toEqual([...expectedUploadKeys].sort());
    expect(uploadedKeys.some((key) => deletedKeys.includes(key))).toBe(false);
  }, 60_000); // 実ファイルを1,200個作るため、既定の5秒では遅いマシンで足りない

  it('commits completed data before a slow peer upload finishes and stages the manifest last', async () => {
    const dir = await makeTempDir();
    const first = path.join(dir, 'timer-first.txt');
    const second = path.join(dir, 'timer-second.txt');
    await writeFile(first, 'data');
    await writeFile(second, 'more data');
    const scan = await Promise.all([candidate(first), candidate(second)]);
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let fastProgress!: () => void;
    const fastStarted = new Promise<void>((resolve) => { fastProgress = resolve; });
    let dataCommitted!: () => void;
    const firstCommit = new Promise<void>((resolve) => { dataCommitted = resolve; });
    const commit = storage.api.commit;
    storage.api.commit = async (...args) => {
      const result = await commit(...args);
      if (args[0].length > 0) dataCommitted();
      return result;
    };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const keys = storage.uploadRequests[0]?.map(({ objectKey }) => objectKey) ?? [];
      if (String(input).endsWith(`//${keys[1]}`)) await slowGate;
      const result = await storage.fetch(input, init);
      if (String(input).endsWith(`//${keys[0]}`)) fastProgress();
      return result;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const running = engine(storage, crypto, { fetch }).run(scan);
    try {
      await fastStarted;
      // Flush filesystem validation before advancing the upload commit timer.
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(60_000);
      await firstCommit;
      expect(storage.commits.map(({ uploaded, manifest }) => [uploaded.length, Boolean(manifest)])).toEqual([[1, false]]);
    } finally {
      releaseSlow();
      vi.useRealTimers();
      await running;
    }
    expect(storage.commits.map(({ uploaded, manifest }) => [uploaded.length, Boolean(manifest)]))
      .toEqual([[1, false], [1, false], [0, true]]);
  });

  it('batches mixed uploads and expired deletes without duplicates or key overlap', async () => {
    const dir = await makeTempDir();
    const candidates = await Promise.all(Array.from({ length: 501 }, async (_, index) => {
      const filePath = path.join(dir, `mixed-upload-${index}.txt`);
      await writeFile(filePath, 'x');
      return candidate(filePath);
    }));
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const entries: Record<string, Manifest['entries'][string]> = {};
    for (let index = 0; index < 501; index += 1) {
      const filePath = `/expired/${index}.txt`;
      entries[filePath] = {
        path: filePath,
        objectKey: crypto.objectKeyForPath(new Uint8Array([1]), filePath),
        size: 1,
        mtimeMs: 0,
        sha256: '0'.repeat(64),
        uploadedAt: '2025-01-01T00:00:00.000Z',
        missingSince: '2025-10-01T00:00:00.000Z',
      };
    }
    const manifest: Manifest = { version: 1, generatedAt: '2025-01-01T00:00:00.000Z', entries };
    storage.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await crypto.encryptJson(new Uint8Array([1]), manifest)));

    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const sync = engine(storage, crypto, {
      stateStore: createMemoryStateStore({ version: 1, knownPaths: Object.keys(entries), updatedAt: '2025-01-01T00:00:00.000Z' }),
      concurrency: 25,
      now: () => currentTime,
      graceDays: 30,
    });
    const result = await sync.run(candidates);

    expect(result.failed).toEqual([]);
    expect(result.manifest.pendingDeleted).toHaveLength(501);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    currentTime = new Date('2026-01-08T00:00:00.000Z');
    storage.state.serverTimeMs = currentTime.getTime();
    expect((await sync.run(candidates, undefined, { scope: { scannedRoots: [dir, '/expired'], unreadable: [] } })).failed).toEqual([]);
    expect(storage.commits.map(({ uploaded, manifest, deleted }) => [uploaded.length, Boolean(manifest), deleted.length])).toEqual([
      [500, false, 0], [1, false, 0], [0, true, 0], [0, false, 500], [0, false, 1],
    ]);
    expect(storage.commits.every(({ uploaded, deleted }) => uploaded.length <= 500 && deleted.length <= 500)).toBe(true);
    expect(storage.commits[2]?.manifest?.stagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
    expect(storage.commits.every(({ uploaded }) => uploaded.every((key) => key !== MANIFEST_OBJECT_KEY && !isManifestStagingKey(key)))).toBe(true);
    expect(storage.commits.every(({ uploaded, deleted }) => uploaded.every((key) => !deleted.includes(key)))).toBe(true);

    const uploadedKeys = storage.commits.flatMap(({ uploaded }) => uploaded);
    const deletedKeys = storage.commits.flatMap(({ deleted }) => deleted);
    const expectedUploadKeys = candidates.map(({ entry }) => result.manifest.entries[entry.path]!.objectKey);
    const expectedDeleteKeys = Object.values(entries).map(({ objectKey }) => objectKey);
    expect(uploadedKeys).toHaveLength(expectedUploadKeys.length);
    expect(new Set(uploadedKeys).size).toBe(expectedUploadKeys.length);
    expect([...uploadedKeys].sort()).toEqual([...expectedUploadKeys].sort());
    expect(deletedKeys).toHaveLength(expectedDeleteKeys.length);
    expect(new Set(deletedKeys).size).toBe(expectedDeleteKeys.length);
    expect([...deletedKeys].sort()).toEqual([...expectedDeleteKeys].sort());
    expect(uploadedKeys.some((key) => deletedKeys.includes(key))).toBe(false);
  });

  it('publishes successful batches and confirms the other batch on retry without uploading it again', async () => {
    const dir = await makeTempDir();
    const candidates = [];
    for (let index = 0; index < 1000; index += 1) {
      const filePath = path.join(dir, `retry-${index}.txt`);
      await writeFile(filePath, 'x');
      candidates.push(await candidate(filePath));
    }
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    storage.state.failCommitCalls.add(2);
    const sync = engine(storage, crypto, { concurrency: 25 });

    const first = await sync.run(candidates);
    const successfulKeys = storage.commits[0]?.uploaded ?? [];
    const failedKeys = storage.commits[1]?.uploaded ?? [];
    const publishedKeys = Object.values(first.manifest.entries).map(({ objectKey }) => objectKey);
    expect(new Set(publishedKeys)).toEqual(new Set(successfulKeys));
    expect(first.failed).toHaveLength(failedKeys.length);
    expect(first.failed.every(({ path, error }) => !first.manifest.entries[path] && error.includes('Commit failed'))).toBe(true);
    expect(storage.commits[2]?.manifest).toBeDefined();
    expect(storage.commits).toHaveLength(3);
    expect(failedKeys.every((key) => storage.objects.has(key))).toBe(true);
    const writes = storage.putContentLengths.length;

    const beforeRetry = storage.commits.length;
    const second = await sync.run(candidates);

    expect(second.failed).toEqual([]);
    expect(second.uploaded).toBe(failedKeys.length);
    expect(Object.keys(second.manifest.entries)).toHaveLength(candidates.length);
    expect(storage.commits.at(-1)?.manifest?.stagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
    const retriedKeys = storage.commits.slice(beforeRetry).flatMap(({ uploaded }) => uploaded);
    expect(retriedKeys).toEqual(failedKeys);
    expect(storage.putContentLengths).toHaveLength(writes + 1);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(successfulKeys.length).toBeGreaterThan(0);
    expect(storage.commits.every(({ uploaded, deleted }) => uploaded.length <= 500 && deleted.length <= 500)).toBe(true);
  }, 15_000);

  it('splits more than 500 deletes after committing the manifest', async () => {
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const entries: Record<string, Manifest['entries'][string]> = {};
    for (let index = 0; index < 1001; index += 1) {
      const filePath = `/deleted/${index}.txt`;
      entries[filePath] = {
        path: filePath,
        objectKey: crypto.objectKeyForPath(new Uint8Array([1]), filePath),
        size: 1,
        mtimeMs: 0,
        sha256: '0'.repeat(64),
        uploadedAt: '2025-01-01T00:00:00.000Z',
        missingSince: '2025-10-01T00:00:00.000Z',
      };
    }
    const manifest: Manifest = { version: 1, generatedAt: '2025-01-01T00:00:00.000Z', entries };
    storage.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await crypto.encryptJson(new Uint8Array([1]), manifest)));

    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const sync = engine(storage, crypto, {
      now: () => currentTime,
      stateStore: createMemoryStateStore({ version: 1, knownPaths: Object.keys(entries), updatedAt: '2025-01-01T00:00:00.000Z' }),
    });
    const result = await sync.run([]);

    expect(result.failed).toEqual([]);
    expect(result.manifest.pendingDeleted).toHaveLength(1001);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    currentTime = new Date('2026-01-08T00:00:00.000Z');
    storage.state.serverTimeMs = currentTime.getTime();
    expect((await sync.run([], undefined, { scope: { scannedRoots: ['/deleted'], unreadable: [] } })).failed).toEqual([]);
    expect(storage.commits.map(({ deleted }) => deleted.length)).toEqual([0, 500, 500, 1]);
    expect(storage.commits.at(-1)?.uploaded).toEqual([]);
    expect(storage.commits[0]?.manifest?.stagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
    expect(storage.commits.every(({ uploaded }) => uploaded.every((key) => key !== MANIFEST_OBJECT_KEY && !isManifestStagingKey(key)))).toBe(true);
    expect(storage.commits.every(({ uploaded, deleted }) => uploaded.length <= 500 && deleted.length <= 500)).toBe(true);
  });

  it('retries a pending delete after publishing a fresh upload for the same path', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'commit-state.txt');
    await writeFile(filePath, 'state transitions');
    const storage = makeFakeStorage(fakeCipher());
    let currentTime = new Date('2026-01-01T00:00:00.000Z');
    const sync = engine(storage, fakeCipher(), { graceDays: 0, now: () => currentTime });

    const first = await sync.run([await candidate(filePath)]);
    const oldKey = first.manifest.entries[filePath]!.objectKey;
    await sync.run([]);
    const pending = await sync.run([]);
    expect(pending.manifest.entries[filePath]).toBeUndefined();
    expect(pending.failed).toEqual([]);
    expect(storage.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    currentTime = new Date('2026-01-08T00:00:00.000Z');
    storage.state.serverTimeMs = currentTime.getTime();
    storage.state.failCommitCalls.add(storage.state.commitCallCount + 1);
    expect(await sync.run([], undefined, { scope: { scannedRoots: [dir], unreadable: [] } })).toMatchObject({ failed: [], warnings: ['pending-delete-failed:1'] });
    expect(storage.objects.has(oldKey)).toBe(true);

    const beforeRetry = storage.commits.length;
    const recovered = await sync.run([await candidate(filePath)], undefined, { scope: { scannedRoots: [dir], unreadable: [] } });
    const newKey = recovered.manifest.entries[filePath]!.objectKey;
    expect(newKey).not.toBe(oldKey);
    expect(storage.objects.has(newKey)).toBe(true);
    expect(storage.objects.has(oldKey)).toBe(false);
    expect(storage.commits.slice(beforeRetry).map(({ uploaded, deleted, manifest }) => [uploaded, deleted, Boolean(manifest)])).toEqual([
      [[newKey], [], false], [[], [], true], [[], [oldKey], false],
    ]);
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
    expect(storage.downloadRequests.some((keys) => keys.includes(MANIFEST_OBJECT_KEY))).toBe(true);
  });

  it('rejects a restore parent that lstat reports as a symlink without creating files', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'restore-symlink-parent.txt');
    const dest = path.join(dir, 'restore-symlink-parent-output');
    await writeFile(source, 'must not be restored');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    await engine(storage, crypto).run([await candidate(source)]);
    await mkdir(dest, { recursive: true });
    const outputPath = restoredPath(await realpath(dest), source);
    const parentDir = path.dirname(outputPath);
    symlinkLstatPaths.add(parentDir);
    try {
      const result = await engine(storage, crypto).restore(dest);

      expect(result.restored).toBe(0);
      expect(result.errors?.[0]?.path).toBe(source);
      expect(result.errors?.[0]?.error).toContain('Restore parent is not a regular directory');
      expect(await readFile(outputPath, 'utf8').catch(() => undefined)).toBeUndefined();
      const files = await readdir(dest, { recursive: true });
      expect(files.some((name) => String(name).endsWith('.tmp'))).toBe(false);
    } finally {
      symlinkLstatPaths.delete(parentDir);
    }
  });

  it('skips an existing output before requesting its download and preserves its contents', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'existing.txt');
    const dest = path.join(dir, 'existing-output');
    const outputPath = restoredPath(dest, source);
    await writeFile(source, 'vault contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    await sync.run([await candidate(source)]);
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, 'local edits');
    storage.downloadRequests.length = 0;

    expect(await sync.restore(dest)).toEqual({ restored: 0, skipped: [{ path: source, reason: 'conflict' }] });
    expect(storage.downloadRequests).toEqual([[MANIFEST_OBJECT_KEY]]);
    expect(await readFile(outputPath, 'utf8')).toBe('local edits');
  });

  it.each(['concurrent writer', 'unsupported hard link'] as const)('publishes safely when hard links fail: %s', async (mode) => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'publish.txt');
    const dest = path.join(dir, 'publish-output');
    await writeFile(source, 'verified vault contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    await sync.run([await candidate(source)]);
    await mkdir(dest, { recursive: true });
    const outputPath = restoredPath(await realpath(dest), source);
    beforeRestoreLink.set(outputPath, async () => {
      if (mode === 'unsupported hard link') {
        throw Object.assign(new Error('Hard links are unsupported'), { code: 'ENOTSUP' });
      }
      await writeFile(outputPath, 'concurrent contents', { flag: 'wx' });
    });
    try {
      const result = await sync.restore(dest);
      if (mode === 'concurrent writer') {
        expect(result).toEqual({ restored: 0, skipped: [{ path: source, reason: 'conflict' }] });
        expect(await readFile(outputPath, 'utf8')).toBe('concurrent contents');
        expect(await readdir(path.dirname(outputPath))).toEqual([path.basename(outputPath)]);
      } else {
        // exFAT/FAT32-style filesystems: fall back to an exclusive copy of the verified temp file.
        expect(result).toEqual({ restored: 1 });
        expect(await readFile(outputPath, 'utf8')).toBe('verified vault contents');
        expect(await readdir(path.dirname(outputPath))).toEqual([path.basename(outputPath)]);
      }
    } finally {
      beforeRestoreLink.delete(outputPath);
    }
  });

  it('rejects a restore parent swapped to a symlink before publication', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'restore-late-symlink-parent.txt');
    const dest = path.join(dir, 'restore-late-symlink-parent-output');
    await writeFile(source, 'must not be published');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    await engine(storage, crypto).run([await candidate(source)]);
    await mkdir(dest, { recursive: true });
    const outputPath = restoredPath(await realpath(dest), source);
    const parentDir = path.dirname(outputPath);
    symlinkLstatAfterCalls.set(parentDir, 2);
    try {
      const result = await engine(storage, crypto).restore(dest);

      expect(result.restored).toBe(0);
      expect(result.errors?.[0]?.path).toBe(source);
      expect(result.errors?.[0]?.error).toContain('Restore parent is not a regular directory');
      expect(await readFile(outputPath, 'utf8').catch(() => undefined)).toBeUndefined();
      const files = await readdir(dest, { recursive: true });
      expect(files.some((name) => String(name).endsWith('.tmp'))).toBe(false);
    } finally {
      symlinkLstatAfterCalls.delete(parentDir);
    }
  });

  it('rejects a restore parent whose final realpath escapes before publication', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'restore-late-realpath-parent.txt');
    const dest = path.join(dir, 'restore-late-realpath-parent-output');
    await writeFile(source, 'must not be published');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    await engine(storage, crypto).run([await candidate(source)]);
    await mkdir(dest, { recursive: true });
    const destRoot = await realpath(dest);
    const outputPath = restoredPath(destRoot, source);
    const parentDir = path.dirname(outputPath);
    realpathAfterCalls.set(parentDir, { remaining: 2, value: path.dirname(destRoot) });
    try {
      const result = await engine(storage, crypto).restore(dest);

      expect(result.restored).toBe(0);
      expect(result.errors?.[0]?.path).toBe(source);
      expect(result.errors?.[0]?.error).toContain('Restore directory resolves outside destination');
      expect(await readFile(outputPath, 'utf8').catch(() => undefined)).toBeUndefined();
      const files = await readdir(dest, { recursive: true });
      expect(files.some((name) => String(name).endsWith('.tmp'))).toBe(false);
    } finally {
      realpathAfterCalls.delete(parentDir);
    }
  });

  it('rejects restored plaintext that does not match manifest size or sha256', async () => {
    const dir = await makeTempDir();
    const source = path.join(dir, 'integrity.txt');
    const dest = path.join(dir, 'integrity-restore');
    await writeFile(source, 'expected contents');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const sync = engine(storage, crypto);
    const first = await sync.run([await candidate(source)]);
    const objectKey = first.manifest.entries[source]!.objectKey;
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

  it('preflights case aliases and POSIX backslash names without overwriting files', async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, 'collision');
    const crypto = fakeCipher();
    const storage = makeFakeStorage(crypto);
    const contents = [
      ['/work/a\\b.txt', 'literal backslash'],
      ['/work/a/b.txt', 'nested path'],
      ['C:\\work\\lower.txt', 'lower case'],
      ['C:\\work\\Lower.txt', 'lexicographic winner'],
    ];
    const entries: Manifest['entries'] = {};
    for (const [source, value] of contents) {
      const objectKey = crypto.objectKeyForPath(new Uint8Array([1]), source!);
      entries[source!] = {
        path: source!, objectKey, size: Buffer.byteLength(value!), mtimeMs: 0,
        sha256: createHash('sha256').update(value!).digest('hex'), uploadedAt: '2026-01-01T00:00:00.000Z',
      };
      storage.objects.set(objectKey, Buffer.from(`fake:${value}`));
    }
    storage.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await crypto.encryptJson(new Uint8Array([1]), {
      version: 1, generatedAt: '2026-01-01T00:00:00.000Z', entries,
    })));
    const result = await engine(storage, crypto).restore(dest);
    expect(await readFile(path.join(dest, 'work', 'a', 'b.txt'), 'utf8')).toBe('nested path');
    expect(await readFile(path.join(dest, 'C', 'work', 'Lower.txt'), 'utf8')).toBe('lexicographic winner');
    if (process.platform === 'win32') {
      expect(result).toEqual({ restored: 2, skipped: [
        { path: '/work/a\\b.txt', reason: 'unsafe-name' },
        { path: 'C:\\work\\lower.txt', reason: 'conflict' },
      ] });
    } else {
      expect(await readFile(path.join(dest, 'work', 'a\\b.txt'), 'utf8')).toBe('literal backslash');
      expect(result.restored).toBe(process.platform === 'darwin' ? 3 : 4);
    }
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
    storage.uploadBehavior.removeSource = filePath;
    const result = await engine(storage, crypto).run([await candidate(filePath)]);

    expect(result.failed.some(({ path: failedPath }) => failedPath === filePath)).toBe(true);
    expect(result.manifest.entries[filePath]).toBeUndefined();
    expect(result.uploaded).toBe(0);
  });
});
