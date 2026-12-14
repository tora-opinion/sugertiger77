import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { multipartPartCount, multipartPartSize, type Manifest, type MeResponse } from 'r2-vault-contracts';
import { DiskDestinationError, scan as coreScan, vaultCrypto } from 'r2-vault-core';
import { diskErrorToService } from '../src/disk-settings.js';
import type { SecretStore } from '../src/key-store.js';
import { allowsDevelopmentApiUrl, createVaultService, type VaultServiceDeps } from '../src/service.js';
import { VaultServiceError, type VaultConfig } from '../src/types.js';

const renameFailure = vi.hoisted(() => ({ target: '' }));
const fsTestControls = vi.hoisted(() => ({ lstatDirectories: new Set<string>() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      if (fsTestControls.lstatDirectories.has(String(args[0]))) {
        return { isDirectory: () => true, isFile: () => false } as Awaited<ReturnType<typeof actual.lstat>>;
      }
      return actual.lstat(...args);
    },
    async rename(oldPath: Parameters<typeof actual.rename>[0], newPath: Parameters<typeof actual.rename>[1]) {
      if (renameFailure.target !== '' && String(newPath) === renameFailure.target) {
        renameFailure.target = '';
        throw Object.assign(new Error('simulated atomic replacement failure'), { code: 'EIO' });
      }
      return actual.rename(oldPath, newPath);
    },
  };
});

const supportedPlatform = process.platform === 'win32' || process.platform === 'darwin';
const tempDirs: string[] = [];
const FAKE_TOKEN = 'fake-token-sentinel-not-a-real-credential';
const FAKE_USER_ID = 'fake-user-123';
const FAKE_EMAIL = 'vault-test@example.invalid';
const FAKE_PASSWORD = 'fake-password-sentinel-not-a-real-password-42';
const AUTH_PATHS = ['/v1/auth/register', '/v1/auth/login'] as const;

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'r2-vault-client-contract-'));
  tempDirs.push(directory);
  return directory;
}

afterEach(async () => {
  renameFailure.target = '';
  fsTestControls.lstatDirectories.clear();
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function createSecrets(): SecretStore & { values: Map<string, Uint8Array> } {
  const values = new Map<string, Uint8Array>();
  return {
    values,
    async get(name) {
      const value = values.get(name);
      return value === undefined ? null : new Uint8Array(value);
    },
    async set(name, value) {
      values.set(name, new Uint8Array(value));
    },
    async delete(name) {
      values.delete(name);
    },
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function apiError(code: string, message = 'fake server failure'): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

async function readBody(value: BodyInit | null | undefined): Promise<Buffer> {
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  const chunks: Buffer[] = [];
  for await (const chunk of value as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

interface FakeServerSettings {
  authStatus?: number;
  authUserId?: string;
  auth5xxRemaining: number;
  authThrowsRemaining: number;
  meError?: { status: number; code: string; message: string; limitScope?: unknown };
  mePlan?: MeResponse['plan'];
  meStatus?: MeResponse['subscriptionStatus'];
  meLimits?: MeResponse['limits'];
  meDate?: string;
  offline?: boolean;
  uploadOps?: unknown;
  manifestUploadOps?: unknown;
  uploadLimitScope?: unknown;
  rejectNewDataUploads?: boolean;
  rejectManifestUploads?: boolean;
  accountDeleteStatus: number;
  accountDeleteMessage: string;
  storagePutStatus?: number;
  llmConfidence: number;
  llmVerdict?: 'keep' | 'skip';
  blockNextMe: boolean;
  deleteAppliedBeforeFailure: boolean;
  deleteDropsResponse: boolean;
  blockAccountDelete: boolean;
}

interface FakeServer {
  fetch: typeof fetch;
  settings: FakeServerSettings;
  objects: Map<string, Buffer>;
  authCalls: string[];
  authBodies: unknown[];
  meCalls: number;
  accountDeleteCalls: number;
  uploadRequests: Array<Array<{ objectKey: string; size: number }>>;
  uploadedKeys: string[];
  downloadRequests: string[][];
  llmRequests: unknown[];
  multipartPaths: string[];
  manifestVersion: number;
  seedManifest(contents: Uint8Array): void;
  blockStarted: Promise<void>;
  accountDeleteStarted: Promise<void>;
  releaseAccountDelete(): void;
  blockObjectGetAfter(completedGets: number): Promise<void>;
}

function createFakeServer(): FakeServer {
  const objects = new Map<string, Buffer>();
  const authCalls: string[] = [];
  const authBodies: unknown[] = [];
  const uploadRequests: Array<Array<{ objectKey: string; size: number }>> = [];
  const uploadedKeys: string[] = [];
  const downloadRequests: string[][] = [];
  const llmRequests: unknown[] = [];
  const multipartPaths: string[] = [];
  const settings: FakeServerSettings = {
    auth5xxRemaining: 0,
    authThrowsRemaining: 0,
    accountDeleteStatus: 204,
    accountDeleteMessage: 'fake account deletion failure',
    llmConfidence: 0.99,
    blockNextMe: false,
    deleteAppliedBeforeFailure: false,
    deleteDropsResponse: false,
    blockAccountDelete: false,
  };
  const accountsByEmail = new Map([[FAKE_EMAIL, { userId: FAKE_USER_ID, token: FAKE_TOKEN, email: FAKE_EMAIL }]]);
  const usersByToken = new Map([[FAKE_TOKEN, FAKE_USER_ID]]);
  const emailsByUserId = new Map([[FAKE_USER_ID, FAKE_EMAIL]]);
  const deletedUsers = new Set<string>();
  const multipart = new Map<string, { objectKey: string; parts: Map<number, Buffer> }>();
  let manifestVersion = 0;
  let nextUserNumber = 2;
  let accountDeleteCalls = 0;
  let releaseDelete: (() => void) | undefined;
  let notifyDeleteStarted: (() => void) | undefined;
  const accountDeleteStarted = new Promise<void>((resolve) => { notifyDeleteStarted = resolve; });
  let objectGetCalls = 0;
  let objectGetTarget: number | undefined;
  let notifyObjectGetStarted: (() => void) | undefined;
  let objectGetStarted: Promise<void> | undefined;
  let notifyBlockStarted: (() => void) | undefined;
  const blockStarted = new Promise<void>((resolve) => { notifyBlockStarted = resolve; });
  const base = 'https://storage.test/';

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');

    if (url.origin === 'https://storage.test') {
      const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (segments[0] === 'multipart' && segments.length === 3) {
        const upload = multipart.get(segments[1]!);
        const partNumber = Number(segments[2]);
        if (!upload || method !== 'PUT' || !Number.isInteger(partNumber)) return new Response(null, { status: 404 });
        const bytes = await readBody(init?.body);
        upload.parts.set(partNumber, bytes);
        return new Response(null, { status: 200, headers: { etag: `fake-etag-${partNumber}` } });
      }
      if (segments[0] !== 'objects' || segments.length !== 2) return new Response(null, { status: 404 });
      const key = segments[1]!;
      if (method === 'PUT') {
        const blockedByUploadLimit = key.startsWith('manifest-') ? settings.rejectManifestUploads : settings.rejectNewDataUploads;
        if (blockedByUploadLimit) {
          return jsonResponse({
            ...apiError('upload_limit_exceeded'), limitScope: settings.uploadLimitScope,
            uploadOps: settings.uploadOps, manifestUploadOps: settings.manifestUploadOps,
          }, 403);
        }
        if (settings.storagePutStatus !== undefined) return jsonResponse(apiError('internal', 'fake storage rejection'), settings.storagePutStatus);
        objects.set(key, await readBody(init?.body));
        uploadedKeys.push(key);
        return new Response(null, { status: 200 });
      }
      if (method === 'GET') {
        objectGetCalls += 1;
        if (objectGetTarget === objectGetCalls) {
          objectGetTarget = undefined;
          notifyObjectGetStarted?.();
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
              reject(new Error('fake request missing abort signal'));
              return;
            }
            signal.addEventListener('abort', () => {
              const error = new Error('fake aborted object request');
              error.name = 'AbortError';
              reject(error);
            }, { once: true });
          });
        }
        const bytes = objects.get(key);
        return bytes === undefined ? new Response(null, { status: 404 }) : new Response(new Uint8Array(bytes), { status: 200 });
      }
      return new Response(null, { status: 405 });
    }

    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const parsed: unknown = bodyText === '' ? undefined : JSON.parse(bodyText);
    if ((AUTH_PATHS as readonly string[]).includes(url.pathname)) {
      authCalls.push(url.pathname);
      authBodies.push(parsed);
      if (settings.authThrowsRemaining > 0) {
        settings.authThrowsRemaining -= 1;
        throw new Error('fake network failure');
      }
      if (settings.auth5xxRemaining > 0) {
        settings.auth5xxRemaining -= 1;
        return jsonResponse(apiError('internal'), 503);
      }
      const status = settings.authStatus ?? (url.pathname.endsWith('/register') ? 201 : 200);
      if (status !== 200 && status !== 201) return jsonResponse(apiError('unauthorized'), status);
      const auth = typeof parsed === 'object' && parsed !== null && 'email' in parsed && typeof parsed.email === 'string'
        ? parsed.email
        : FAKE_EMAIL;
      let identity = accountsByEmail.get(auth);
      if (!identity) {
        const userId = `fake-user-${nextUserNumber++}`;
        identity = { userId, token: `fake-token-${userId}`, email: auth };
        accountsByEmail.set(auth, identity);
        usersByToken.set(identity.token, identity.userId);
        emailsByUserId.set(identity.userId, identity.email);
      }
      const userId = settings.authUserId ?? identity.userId;
      usersByToken.set(identity.token, userId);
      emailsByUserId.set(userId, identity.email);
      return jsonResponse({ token: identity.token, userId }, status);
    }
    if (url.pathname === '/v1/me' && method === 'GET') {
      meCalls += 1;
      if (settings.offline) throw new TypeError('Simulated offline transport');
      if (settings.blockNextMe) {
        settings.blockNextMe = false;
        notifyBlockStarted?.();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('fake request missing abort signal'));
            return;
          }
          signal.addEventListener('abort', () => {
            const error = new Error('fake aborted request');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      }
      const authHeader = new Headers(init?.headers).get('authorization');
      const userId = authHeader?.startsWith('Bearer ') ? usersByToken.get(authHeader.slice('Bearer '.length)) : undefined;
      if (!userId || deletedUsers.has(userId)) return jsonResponse(apiError('unauthorized'), 401);
      if (settings.meError) return jsonResponse({
        ...apiError(settings.meError.code, settings.meError.message), limitScope: settings.meError.limitScope,
      }, settings.meError.status);
      const response = jsonResponse({
        userId,
        email: emailsByUserId.get(userId) ?? FAKE_EMAIL,
        plan: settings.mePlan === undefined ? 'pro' : settings.mePlan,
        subscriptionStatus: settings.meStatus ?? 'active',
        usage: { bytesUsed: [...objects.values()].reduce((sum, item) => sum + item.byteLength, 0), quotaBytes: 1024 * 1024 * 1024 },
        limits: settings.meLimits,
        uploadOps: settings.uploadOps,
        manifestUploadOps: settings.manifestUploadOps,
      });
      if (settings.meDate) response.headers.set('date', settings.meDate);
      return response;
    }
    if (url.pathname === '/v1/llm/classify') {
      llmRequests.push(parsed);
      const request = parsed as { items: unknown[] };
      return jsonResponse({ results: request.items.map((_item, index) => ({ index, verdict: settings.llmVerdict ?? 'keep', confidence: settings.llmConfidence })) });
    }
    if (url.pathname === '/v1/billing/checkout' || url.pathname === '/v1/billing/portal') {
      return jsonResponse({ url: `https://billing.test/${url.pathname.endsWith('/portal') ? 'portal' : 'checkout'}` });
    }
    if (url.pathname === '/v1/account' && method === 'DELETE') {
      accountDeleteCalls += 1;
      const authHeader = new Headers(init?.headers).get('authorization');
      const userId = authHeader?.startsWith('Bearer ') ? usersByToken.get(authHeader.slice('Bearer '.length)) : undefined;
      if (settings.blockAccountDelete) {
        notifyDeleteStarted?.();
        await new Promise<void>((resolve) => { releaseDelete = resolve; });
      }
      if (settings.deleteDropsResponse) {
        if (settings.deleteAppliedBeforeFailure && userId) deletedUsers.add(userId);
        throw new Error('fake dropped delete response');
      }
      if (settings.accountDeleteStatus === 204) {
        if (userId) deletedUsers.add(userId);
        return new Response(null, { status: 204 });
      }
      if (settings.deleteAppliedBeforeFailure && userId) deletedUsers.add(userId);
      return jsonResponse(apiError(settings.accountDeleteStatus === 401 ? 'unauthorized' : 'internal', settings.accountDeleteMessage), settings.accountDeleteStatus);
    }
    if (url.pathname === '/v1/storage/upload-urls') {
      const request = parsed as { objects: Array<{ objectKey: string; size: number }> };
      uploadRequests.push(request.objects);
      return jsonResponse({ urls: request.objects.map(({ objectKey }) => ({
        objectKey,
        url: `${base}objects/${encodeURIComponent(objectKey)}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })) });
    }
    if (url.pathname === '/v1/storage/download-urls') {
      const request = parsed as { objectKeys: string[] };
      downloadRequests.push(request.objectKeys);
      return jsonResponse({
        manifestVersion,
        manifestDeletionEpoch: 0,
        serverTime: new Date().toISOString(),
        urls: request.objectKeys.flatMap((key) => objects.has(key)
          ? [{ objectKey: key, url: `${base}objects/${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }]
          : []),
      });
    }
    if (url.pathname === '/v1/storage/commit') {
      const request = parsed as { uploaded: string[]; deleted: string[]; manifest?: { stagingKey: string } };
      for (const key of request.deleted) objects.delete(key);
      if (request.manifest) {
        const staged = objects.get(request.manifest.stagingKey);
        if (!staged) return jsonResponse(apiError('invalid_request', 'missing staged object'), 400);
        objects.set('manifest.enc', staged);
        manifestVersion += 1;
      }
      const bytesUsed = [...objects.values()].reduce((sum, item) => sum + item.byteLength, 0);
      return jsonResponse({
        usage: { bytesUsed, quotaBytes: 1024 * 1024 * 1024 },
        ...(request.manifest ? { manifest: { status: 'applied', version: manifestVersion } } : {}),
      });
    }
    if (url.pathname === '/v1/storage/multipart/create') {
      multipartPaths.push(url.pathname);
      const request = parsed as { objectKey: string; size: number };
      const uploadId = `fake-multipart-${multipart.size + 1}`;
      multipart.set(uploadId, { objectKey: request.objectKey, parts: new Map() });
      return jsonResponse({ uploadId, partSize: multipartPartSize(request.size), partCount: multipartPartCount(request.size) });
    }
    if (url.pathname === '/v1/storage/multipart/part-urls') {
      multipartPaths.push(url.pathname);
      const request = parsed as { uploadId: string; partNumbers: number[] };
      return jsonResponse({ urls: request.partNumbers.map((partNumber) => ({
        partNumber,
        url: `${base}multipart/${encodeURIComponent(request.uploadId)}/${partNumber}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })) });
    }
    if (url.pathname === '/v1/storage/multipart/complete') {
      multipartPaths.push(url.pathname);
      const request = parsed as { uploadId: string; parts: Array<{ partNumber: number }> };
      const upload = multipart.get(request.uploadId);
      if (!upload) return jsonResponse(apiError('not_found'), 404);
      const bytes = Buffer.concat(request.parts.map(({ partNumber }) => upload.parts.get(partNumber) ?? Buffer.alloc(0)));
      objects.set(upload.objectKey, bytes);
      uploadedKeys.push(upload.objectKey);
      multipart.delete(request.uploadId);
      return jsonResponse({ size: bytes.byteLength });
    }
    if (url.pathname === '/v1/storage/multipart/abort') {
      multipartPaths.push(url.pathname);
      const request = parsed as { uploadId: string };
      multipart.delete(request.uploadId);
      return jsonResponse({});
    }
    return jsonResponse(apiError('not_found'), 404);
  };

  let meCalls = 0;
  return {
    fetch,
    settings,
    objects,
    authCalls,
    authBodies,
    get meCalls() { return meCalls; },
    uploadRequests,
    uploadedKeys,
    downloadRequests,
    llmRequests,
    multipartPaths,
    get manifestVersion() { return manifestVersion; },
    seedManifest(contents) {
      objects.set('manifest.enc', Buffer.from(contents));
      manifestVersion += 1;
    },
    blockStarted,
    accountDeleteStarted,
    releaseAccountDelete() { releaseDelete?.(); },
    blockObjectGetAfter(completedGets) {
      const started = new Promise<void>((resolve) => { notifyObjectGetStarted = resolve; });
      objectGetStarted = started;
      objectGetTarget = objectGetCalls + completedGets + 1;
      return started;
    },
    get accountDeleteCalls() { return accountDeleteCalls; },
  };
}

interface Fixture {
  root: string;
  scanRoot: string;
  dataDir: string;
  secrets: ReturnType<typeof createSecrets>;
  server: FakeServer;
  service: ReturnType<typeof createVaultService>;
}

async function fixture(
  scanOverride?: VaultServiceDeps['scan'],
  platform: 'win32' | 'darwin' = process.platform as 'win32' | 'darwin',
): Promise<Fixture> {
  const root = await tempDirectory();
  const scanRoot = join(root, 'scan');
  const dataDir = join(root, 'data');
  await mkdir(scanRoot, { recursive: true });
  const secrets = createSecrets();
  const server = createFakeServer();
  const deps: VaultServiceDeps = {
    dataDir,
    secrets,
    defaultApiUrl: 'https://api.test',
    homeDir: root,
    platform,
    fetch: server.fetch,
    ...(scanOverride === undefined ? {} : { scan: scanOverride }),
  };
  return { root, scanRoot, dataDir, secrets, server, service: createVaultService(deps) };
}

async function authenticate(f: Fixture, withKey = true): Promise<string | undefined> {
  await f.service.signUp({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
  if (!withKey) return undefined;
  const { recoveryPhrase } = await f.service.beginKeySetup();
  await f.service.confirmRecoveryPhrase(recoveryPhrase);
  return recoveryPhrase;
}

async function writeSource(f: Fixture, relativePath: string, contents: string): Promise<string> {
  const filePath = join(f.scanRoot, relativePath);
  await mkdir(join(filePath, '..'), { recursive: true });
  await writeFile(filePath, contents, 'utf8');
  return filePath;
}

async function configureScanRoot(f: Fixture, extra: Partial<VaultConfig> = {}): Promise<void> {
  await f.service.updateConfig({ roots: [f.scanRoot], ...extra });
}

async function masterKey(f: Fixture): Promise<Uint8Array> {
  const value = f.secrets.values.get(`master-key-${FAKE_USER_ID}`);
  if (!value) throw new Error('fake test key missing');
  return new Uint8Array(value);
}

async function currentManifest(f: Fixture): Promise<Manifest> {
  const encrypted = f.server.objects.get('manifest.enc');
  if (!encrypted) throw new Error('fake test manifest missing');
  return vaultCrypto.decryptJson<Manifest>(await masterKey(f), encrypted);
}

async function listFiles(directory: string): Promise<string[]> {
  const result: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await listFiles(path));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}

describe.skipIf(!supportedPlatform)('disk backup destination', () => {
  it.each([
    ['free', 'active'], ['plus', 'past_due'], ['pro', 'canceled'], ['ultra', 'none'],
  ] as const)('rejects selection for %s with %s without creating a vault', async (plan, status) => {
    const f = await fixture();
    await authenticate(f);
    f.server.settings.mePlan = plan;
    f.server.settings.meStatus = status;
    await expect(f.service.updateConfig({ destination: { kind: 'disk', path: f.scanRoot } }))
      .rejects.toMatchObject({ code: 'plan_not_allowed' });
    expect(await readdir(f.scanRoot)).toEqual([]);
    expect((await f.service.getConfig()).destination).toEqual({ kind: 'cloud' });
  });

  it.each([['plus', 'active'], ['pro', 'trialing'], ['ultra', 'active']] as const)(
    'writes only to disk for %s with %s and ignores cloud storage and upload quotas', async (plan, status) => {
      const f = await fixture();
      await writeSource(f, 'fixture.jpg', 'disk backup fixture');
      await configureScanRoot(f);
      await authenticate(f);
      f.server.settings.mePlan = plan;
      f.server.settings.meStatus = status;
      f.server.settings.meDate = new Date().toUTCString();
      f.server.settings.rejectNewDataUploads = true;
      f.server.settings.rejectManifestUploads = true;
      await f.service.updateConfig({ destination: { kind: 'disk', path: f.scanRoot } });
      const result = await f.service.backup();
      expect(result).toMatchObject({ uploaded: 1, failed: [] });
      expect(result.warnings).not.toContain('deletion-paused-untrusted-clock');
      expect(f.server.uploadRequests).toEqual([]);
      expect(f.server.multipartPaths).toEqual([]);
      expect(f.server.objects.size).toBe(0);
      expect(await f.service.getStatus()).toMatchObject({
        destination: { kind: 'disk', path: f.scanRoot, connected: true, sameVolume: true, freeBytes: expect.any(Number) },
        lastBackup: { uploaded: 1 },
      });
    },
  );

  it('keeps using the cloud for AI classification when the disk user has the option', async () => {
    // The real OS temporary directory can short-circuit classification. Feed
    // one undecided metadata-only candidate and let the fake LLM skip it.
    const virtual = process.platform === 'win32' ? 'D:\\unknown\\unknown.mystery' : '/Volumes/Archive/unknown.mystery';
    const f = await fixture(async function* (roots, options) {
      yield* coreScan(roots, options);
      yield { path: virtual, size: 24, mtimeMs: 0, isSymlink: false };
    });
    await writeSource(f, 'fixture.jpg', 'fixture data');
    await configureScanRoot(f);
    await authenticate(f);
    f.server.settings.meLimits = { aiAddon: true, llmEnabled: true, monthlySyncLimit: null, syncsUsedThisMonth: 0 };
    f.server.settings.llmVerdict = 'skip';
    await f.service.updateConfig({ destination: { kind: 'disk', path: f.scanRoot } });
    expect((await f.service.backup()).uploaded).toBe(1);
    expect(f.server.llmRequests).toHaveLength(1);
    expect(JSON.stringify(f.server.llmRequests)).not.toContain('unknown.mystery');
    expect(f.server.uploadRequests).toEqual([]);
  });

  it('uses a persisted seven-day offline grace and can list and restore without a session or network', async () => {
    const f = await fixture();
    const source = await writeSource(f, 'fixture.jpg', 'offline backup fixture');
    await configureScanRoot(f);
    await authenticate(f);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await f.service.updateConfig({ destination: { kind: 'disk', path: f.scanRoot } });
      await f.service.backup();
      f.server.settings.offline = true;
      clock.mockReturnValue(start + 7 * 86_400_000);
      const restarted = createVaultService({
        dataDir: f.dataDir, secrets: f.secrets, fetch: f.server.fetch, homeDir: f.root,
        allowApiUrlOverride: true,
        platform: process.platform as 'win32' | 'darwin',
      });
      await writeFile(source, 'updated while offline');
      const result = await restarted.backup();
      expect(result.uploaded).toBe(1);
      expect(result.warnings).toContain('deletion-paused-untrusted-clock');
      clock.mockReturnValue(start + 7 * 86_400_000 + 1);
      await expect(restarted.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
      const calls = f.server.meCalls;
      await restarted.signOut();
      expect(await restarted.getSession()).toBeNull();
      expect(await restarted.listDiskVaults()).toMatchObject([{ path: f.scanRoot, account: FAKE_EMAIL, connected: true, hasKey: true }]);
      expect(await restarted.listVersions()).toMatchObject([{ path: source, versions: [{ current: true }, { current: false }] }]);
      const restored = join(f.root, 'restored');
      expect(await restarted.restore({ destDir: restored })).toMatchObject({ restored: 1, errors: [] });
      expect(await readFile((await listFiles(restored))[0]!, 'utf8')).toBe('updated while offline');
      expect(f.server.meCalls).toBe(calls);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([429, 503])('uses protected grace after /v1/me HTTP %i without refreshing the clock', async (status) => {
    const f = await fixture();
    await configureScanRoot(f);
    await authenticate(f);
    await writeSource(f, 'fixture.jpg', 'disk backup fixture');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const destination = { kind: 'disk', path: f.scanRoot } as const;
      await f.service.updateConfig({ destination });
      f.server.settings.meError = { status, code: 'unauthorized', message: 'fake response' };
      clock.mockReturnValue(start + 6 * 86_400_000);
      await expect(f.service.updateConfig({ destination })).resolves.toMatchObject({ destination });
      await expect(f.service.backup()).resolves.toMatchObject({ uploaded: 1, warnings: ['deletion-paused-untrusted-clock'] });
      clock.mockReturnValue(start + 7 * 86_400_000 + 1);
      await expect(f.service.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([[401, false], [403, true]] as const)('denies disk writes immediately on HTTP %i and retains grace only for 403', async (status, canResume) => {
    const f = await fixture();
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.updateConfig({ destination: { kind: 'disk', path: f.scanRoot } });
    const calls = f.server.meCalls;
    f.server.settings.meError = { status, code: 'unauthorized', message: 'fake response' };
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
    expect(f.server.meCalls - calls).toBe(1);
    f.server.settings.offline = true;
    if (canResume) await expect(f.service.backup()).resolves.toMatchObject({ failed: [] });
    else await expect(f.service.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
  });

  it('ignores editable legacy grants and refuses protected grace after a clock rollback', async () => {
    const f = await fixture();
    await configureScanRoot(f);
    await authenticate(f);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await f.service.updateConfig({ destination: { kind: 'disk', path: f.scanRoot } });
      const grants = [...f.secrets.values.keys()].filter((name) => name.startsWith('disk-grant-'));
      expect(grants).toHaveLength(1);
      const directory = join(f.dataDir, 'disk-destinations');
      expect((await readdir(directory)).some((name) => name.startsWith('grant-'))).toBe(false);
      f.server.settings.offline = true;
      clock.mockReturnValue(start - 1);
      await expect(f.service.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
      clock.mockReturnValue(start);
      await f.secrets.delete(grants[0]!);
      const accountId = createHash('sha256').update(JSON.stringify(['https://api.test', FAKE_USER_ID])).digest('hex');
      const login = createHash('sha256').update(FAKE_TOKEN).digest('hex');
      await writeFile(join(directory, `grant-${accountId}.json`), JSON.stringify({ login, checkedAt: start, allowed: true }));
      await expect(f.service.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
    } finally {
      clock.mockRestore();
    }
  });

  it('lists and restores both accounts from the same parent after sign-out', async () => {
    const f = await fixture();
    const source = await writeSource(f, 'fixture.jpg', 'first account fixture');
    await configureScanRoot(f);
    await authenticate(f);
    const destination = { kind: 'disk', path: f.scanRoot } as const;
    await f.service.updateConfig({ destination });
    expect((await f.service.backup()).uploaded).toBe(1);
    await f.service.signOut();
    const secondEmail = 'second@example.invalid';
    await f.service.signUp({ email: secondEmail, password: FAKE_PASSWORD });
    const { recoveryPhrase } = await f.service.beginKeySetup();
    await f.service.confirmRecoveryPhrase(recoveryPhrase);
    await f.service.updateConfig({ destination });
    await writeFile(source, 'second account fixture');
    expect((await f.service.backup()).uploaded).toBe(1);
    await f.service.updateConfig({ destination: { kind: 'cloud' } });
    await f.service.signOut();
    f.server.settings.offline = true;
    const calls = f.server.meCalls;
    const vaults = await f.service.listDiskVaults();
    expect(vaults).toHaveLength(2);
    expect(vaults.map(({ account }) => account).sort()).toEqual([FAKE_EMAIL, secondEmail].sort());
    expect(new Set(vaults.map(({ vaultId }) => vaultId)).size).toBe(2);
    for (const file of await listFiles(join(f.dataDir, 'disk-destinations'))) {
      const contents = await readFile(file, 'utf8');
      expect(contents).not.toContain(FAKE_EMAIL);
      expect(contents).not.toContain(secondEmail);
    }
    await expect(f.service.listVersions(f.scanRoot)).rejects.toMatchObject({ code: 'invalid_input' });
    for (const vault of vaults) {
      expect(vault).toMatchObject({ path: f.scanRoot, connected: true, hasKey: true });
      expect(await f.service.listVersions(vault.path, vault.vaultId)).toMatchObject([{ path: source }]);
      const destDir = join(f.root, vault.vaultId);
      expect(await f.service.restore({ destDir, diskPath: vault.path, vaultId: vault.vaultId })).toMatchObject({ restored: 1 });
      expect(await readFile((await listFiles(destDir))[0]!, 'utf8')).toBe(vault.account === FAKE_EMAIL ? 'first account fixture' : 'second account fixture');
    }
    await rename(f.scanRoot, join(f.root, 'disconnected'));
    expect((await f.service.listDiskVaults()).map(({ connected }) => connected)).toEqual([false, false]);
    expect(f.server.meCalls).toBe(calls);
  });

  it.each(['current', 'legacy'] as const)('cleans up a %s disk registration on account deletion and keeps both vaults on disk', async (format) => {
    const f = await fixture();
    const source = await writeSource(f, 'fixture.jpg', 'first account fixture');
    await configureScanRoot(f);
    await authenticate(f);
    const destination = { kind: 'disk', path: f.scanRoot } as const;
    await f.service.updateConfig({ destination });
    expect((await f.service.backup()).uploaded).toBe(1);
    const [first] = await f.service.listDiskVaults();
    const settings = join(f.dataDir, 'disk-destinations');
    const firstBinding = (await readdir(settings)).find((name) => name.startsWith('binding-'))!;
    const firstStatus = join(settings, `status-${first!.vaultId}.json`);
    const quarantinedStatus = `${firstStatus}.corrupt-fixture`;
    await writeFile(quarantinedStatus, await readFile(firstStatus));

    await f.service.signOut();
    const secondEmail = 'second@example.invalid';
    await f.service.signUp({ email: secondEmail, password: FAKE_PASSWORD });
    const { recoveryPhrase } = await f.service.beginKeySetup();
    await f.service.confirmRecoveryPhrase(recoveryPhrase);
    await f.service.updateConfig({ destination });
    await writeFile(source, 'second account fixture');
    expect((await f.service.backup()).uploaded).toBe(1);
    const other = (await f.service.listDiskVaults()).find(({ account }) => account === secondEmail)!;
    await f.service.updateConfig({ destination: { kind: 'cloud' } });
    await f.service.signOut();
    await f.service.signIn({ email: FAKE_EMAIL, password: FAKE_PASSWORD });

    let bindingPath = join(settings, firstBinding);
    if (format === 'legacy') {
      const legacyPath = join(settings, firstBinding.replace(/-[a-f0-9]{64}\.json$/u, '.json'));
      const accountId = createHash('sha256').update(JSON.stringify(['https://api.test', FAKE_USER_ID])).digest('hex');
      await writeFile(legacyPath, JSON.stringify({ userId: FAKE_USER_ID, accountId, vaultId: first!.vaultId }));
      await rm(bindingPath);
      bindingPath = legacyPath;
    }
    const stateRoot = join(f.dataDir, 'state', 'disk');
    const firstState = join(stateRoot, first!.vaultId);
    expect(await listFiles(firstState)).not.toHaveLength(0);
    const vaultFiles = await listFiles(join(f.scanRoot, 'r2-vault-backup'));
    const vaultContents = await Promise.all(vaultFiles.map((path) => readFile(path)));

    await f.service.deleteAccount(FAKE_PASSWORD);

    for (const path of [bindingPath, firstState, firstStatus, quarantinedStatus]) {
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(await f.service.listDiskVaults()).toEqual([other]);
    expect(await listFiles(join(stateRoot, other.vaultId))).not.toHaveLength(0);
    await expect(stat(join(settings, `status-${other.vaultId}.json`))).resolves.toBeDefined();
    expect(await listFiles(join(f.scanRoot, 'r2-vault-backup'))).toEqual(vaultFiles);
    expect(await Promise.all(vaultFiles.map((path) => readFile(path)))).toEqual(vaultContents);
  });

  it('uses GiB for the free space reserve error', () => {
    expect(diskErrorToService(new DiskDestinationError('destination_full')).message).toContain('1 GiB');
  });

  it('revokes offline writes on a live downgrade, while the disk versions and restore continue to work', async () => {
    const f = await fixture();
    await writeSource(f, 'fixture.jpg', 'retained after downgrade');
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.updateConfig({ destination: { kind: 'disk', path: f.scanRoot } });
    await f.service.backup();
    f.server.settings.mePlan = 'free';
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
    f.server.settings.offline = true;
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'plan_not_allowed' });
    await f.service.updateConfig({ destination: { kind: 'cloud' } });
    expect(await f.service.listVersions(f.scanRoot)).toHaveLength(1);
    const moved = join(f.root, 'disk-moved');
    await rename(f.scanRoot, moved);
    expect(await f.service.listVersions(moved)).toHaveLength(1);
    const destDir = join(f.root, 'restored');
    expect(await f.service.restore({ destDir, diskPath: moved })).toMatchObject({ restored: 1 });
  });

  it('separates cloud and disk snapshots, states and status, and skips the vault even with explicit include rules', async () => {
    const f = await fixture();
    const source = await writeSource(f, 'fixture.jpg', 'cloud copy');
    await configureScanRoot(f, { include: ['**/*'] });
    await authenticate(f);
    const cloudBackup = await f.service.backup();
    const cloudManifest = Buffer.from(f.server.objects.get('manifest.enc')!);
    const cloudState = await listFiles(join(f.dataDir, 'state'));
    expect(cloudState).toHaveLength(1);
    const stateBefore = await readFile(cloudState[0]!, 'utf8');
    const destination = { kind: 'disk', path: f.scanRoot } as const;
    await f.service.updateConfig({ destination });
    expect((await f.service.getStatus()).lastBackup).toBeUndefined();
    await writeFile(source, 'separate disk copy');
    expect((await f.service.backup()).uploaded).toBe(1);
    expect((await f.service.backup()).uploaded).toBe(0);
    expect(await readFile(cloudState[0]!, 'utf8')).toBe(stateBefore);
    expect(await listFiles(join(f.dataDir, 'state', 'disk'))).toHaveLength(1);
    expect(f.server.objects.get('manifest.enc')).toEqual(cloudManifest);
    await f.service.updateConfig({ destination: { kind: 'cloud' } });
    expect((await f.service.getStatus()).lastBackup).toEqual(cloudBackup);
    expect((await f.service.plan()).items.map(({ path }) => path)).toEqual([source]);
    expect((await f.service.backup()).uploaded).toBe(1);
    await f.service.updateConfig({ destination });
    expect((await f.service.backup()).uploaded).toBe(0);
  });

  it('keeps existing state and ciphertext when the selected disk directory is replaced', async () => {
    const f = await fixture();
    await writeSource(f, 'fixture.jpg', 'only existing copy');
    const selected = join(f.root, 'selected');
    await mkdir(selected);
    await configureScanRoot(f);
    await authenticate(f);
    const destination = { kind: 'disk', path: selected } as const;
    await f.service.updateConfig({ destination });
    const previous = await f.service.backup();
    const stateFiles = await listFiles(join(f.dataDir, 'state', 'disk'));
    expect(stateFiles).toHaveLength(1);
    const stateBefore = await readFile(stateFiles[0]!, 'utf8');
    const unplugged = join(f.root, 'unplugged');
    await rename(selected, unplugged);
    await mkdir(selected);
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'destination_unavailable' });
    await expect(f.service.updateConfig({ destination })).rejects.toMatchObject({ code: 'destination_unavailable' });
    expect(await readdir(selected)).toEqual([]);
    expect(await readFile(stateFiles[0]!, 'utf8')).toBe(stateBefore);
    expect(await f.service.getStatus()).toMatchObject({ destination: { connected: false, freeBytes: null }, lastBackup: previous });
    await mkdir(join(selected, 'r2-vault-backup'));
    await expect(f.service.restore({ destDir: join(f.root, 'bad-restore') })).rejects.toMatchObject({ code: 'destination_unavailable' });
    expect(await listFiles(unplugged)).not.toHaveLength(0);
  });
});

describe.skipIf(!supportedPlatform)('VaultService contract coverage', () => {
  it.each(['missing', 'unreadable', 'symlink'] as const)('protects a tombstone while its configured root is %s', async (rootState) => {
    let unreadableRoot: string | undefined;
    const scan: NonNullable<VaultServiceDeps['scan']> = async function* (roots, options) {
      if (unreadableRoot) {
        options.onError?.(unreadableRoot, new Error('simulated directory read error'));
      } else {
        yield* coreScan(roots, options);
      }
    };
    const f = await fixture(scan);
    await authenticate(f);
    await configureScanRoot(f, { include: ['**/returning.jpg'] });
    const source = await writeSource(f, 'returning.jpg', 'content from removable storage');
    expect(await f.service.backup()).toMatchObject({ uploaded: 1, failed: [] });
    const { entries, ...manifest } = await currentManifest(f);
    const { objectKey, sha256 } = Object.values(entries)[0]!;
    const tombstone = {
      key: objectKey, path: Object.keys(entries)[0]!, sha256,
      enqueuedAt: new Date(Date.now() - 8 * 86_400_000).toISOString(),
    };
    f.server.seedManifest(await vaultCrypto.encryptJson(await masterKey(f), {
      ...manifest, entries: {}, pendingDeleted: [tombstone],
    }));

    const disconnected = join(f.root, 'disconnected');
    if (rootState === 'unreadable') {
      unreadableRoot = f.scanRoot;
    } else {
      await rename(f.scanRoot, disconnected);
      if (rootState === 'symlink') await symlink(disconnected, f.scanRoot, process.platform === 'win32' ? 'junction' : 'dir');
    }
    expect(await f.service.backup()).toMatchObject({ uploaded: 0, failed: [] });
    expect((await currentManifest(f)).pendingDeleted).toEqual([tombstone]);
    expect(f.server.objects.has(objectKey)).toBe(true);

    unreadableRoot = undefined;
    if (rootState === 'symlink') await rm(f.scanRoot);
    if (rootState !== 'unreadable') await rename(disconnected, f.scanRoot);
    expect(await readFile(source, 'utf8')).toBe('content from removable storage');
    expect(await f.service.backup()).toMatchObject({ uploaded: 1, failed: [] });
    const recovered = await currentManifest(f);
    expect(recovered.entries[tombstone.path]).toMatchObject({ sha256 });
    expect(f.server.objects.has(recovered.entries[tombstone.path]!.objectKey)).toBe(true);
    expect(f.server.objects.has(objectKey)).toBe(false);
  });

  it('pins the product API despite an edited config or a development URL', async () => {
    const f = await fixture();
    await f.service.updateConfig({ apiUrl: 'https://edited.example.invalid', destination: { kind: 'cloud' } });
    const seen: string[] = [];
    const proxy: typeof fetch = (input, init) => {
      seen.push(new URL(String(input)).origin);
      return f.server.fetch(input, init);
    };
    const product = createVaultService({
      dataDir: f.dataDir, secrets: f.secrets, fetch: proxy,
      defaultApiUrl: 'https://environment.example.invalid',
      allowApiUrlOverride: allowsDevelopmentApiUrl('1', true),
      platform: process.platform as 'win32' | 'darwin',
    });
    const productionUrl = 'https://r2-vault-api.sugertiger77.workers.dev';
    expect(allowsDevelopmentApiUrl(undefined)).toBe(false);
    expect(allowsDevelopmentApiUrl('true')).toBe(false);
    expect(allowsDevelopmentApiUrl('1')).toBe(true);
    expect(await product.getConfig()).toMatchObject({ apiUrl: productionUrl });
    await expect(product.updateConfig({ apiUrl: 'https://edited.example.invalid' })).rejects.toMatchObject({ code: 'invalid_input' });
    await product.signUp({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
    await product.getAccount();
    expect(seen).toEqual([productionUrl, productionUrl]);
  });

  it.each([undefined, 429, 503])('starts from the last confirmed session when /v1/me fails with %s', async (status) => {
    const f = await fixture();
    await authenticate(f);
    if (status === undefined) f.server.settings.offline = true;
    else f.server.settings.meError = { status, code: 'unauthorized', message: 'fake response' };
    const restarted = createVaultService({
      dataDir: f.dataDir, secrets: f.secrets, fetch: f.server.fetch, allowApiUrlOverride: true,
      platform: process.platform as 'win32' | 'darwin',
    });
    await expect(Promise.all([restarted.getSession(), restarted.hasKey(), restarted.getConfig(), restarted.getStatus()]))
      .resolves.toMatchObject([
        { userId: FAKE_USER_ID, email: FAKE_EMAIL }, true, { destination: { kind: 'cloud' } },
        { running: null, destination: { kind: 'cloud' } },
      ]);
    expect(f.secrets.values.has('session-token')).toBe(true);
    f.server.settings.offline = false;
    f.server.settings.meError = { status: 401, code: 'unauthorized', message: 'fake response' };
    await expect(restarted.getSession()).resolves.toBeNull();
    await expect(restarted.hasKey()).resolves.toBe(false);
    expect(f.secrets.values.has('session-token')).toBe(false);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(true);
  });

  it('normalizes slash-form UNC roots on Windows before syncing missing manifest entries', async () => {
    const uncRoot = '//nas/share/Docs';
    const emptyScan: VaultServiceDeps['scan'] = () => (async function* () {})();
    const f = await fixture(emptyScan, 'win32');
    fsTestControls.lstatDirectories.add(uncRoot);
    await authenticate(f);
    await f.service.updateConfig({ roots: [uncRoot] });
    const filePath = '\\\\nas\\share\\Docs\\old.txt';
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [filePath]: {
          path: filePath,
          objectKey: 'unc-old-file',
          size: 10,
          mtimeMs: 1,
          sha256: '0'.repeat(64),
          uploadedAt: generatedAt,
          missingSince: new Date(Date.now() - 86_400_000).toISOString(),
        },
      },
    };
    f.server.seedManifest(await vaultCrypto.encryptJson(await masterKey(f), manifest));
    expect(f.server.manifestVersion).toBe(1);
    expect(await currentManifest(f)).toEqual(manifest);

    const report = await f.service.plan();

    expect(report.items).toContainEqual({ path: filePath, action: 'mark-missing', size: 10 });
  });

  it.each(['error', 'symlink'] as const)('protects saved UNC entries reported through %s paths', async (event) => {
    const uncRoot = '//nas/share/Docs';
    const unreadablePath = '//nas/share/Docs/private';
    const scanOverride: NonNullable<VaultServiceDeps['scan']> = (_roots, options) => (async function* () {
      if (event === 'error') {
        options.onError?.(unreadablePath, new Error('simulated directory read error'));
      } else {
        const withSkip = options as typeof options & {
          onSkip?: (path: string, reason: 'symlink' | 'pruned') => void;
        };
        withSkip.onSkip?.(unreadablePath, 'symlink');
      }
    })();
    const f = await fixture(scanOverride, 'win32');
    fsTestControls.lstatDirectories.add(uncRoot);
    await authenticate(f);
    await f.service.updateConfig({ roots: [uncRoot] });

    const filePath = String.raw`\\nas\share\Docs\private\saved.jpg`;
    const generatedAt = '2025-10-01T00:00:00.000Z';
    const manifest: Manifest = {
      version: 1,
      generatedAt,
      retentionDays: 0,
      entries: {
        [filePath]: {
          path: filePath,
          objectKey: 'unc-private-file',
          size: 10,
          mtimeMs: 1,
          sha256: '0'.repeat(64),
          uploadedAt: generatedAt,
          missingSince: new Date(Date.now() - 86_400_000).toISOString(),
        },
      },
    };
    f.server.seedManifest(await vaultCrypto.encryptJson(await masterKey(f), manifest));

    const report = await f.service.plan();

    expect(report.items.some((item) => item.path === filePath && item.action === 'mark-missing')).toBe(false);
  });

  it('validates config, retains omitted fields, and keeps the previous file after an atomic replacement failure', async () => {
    const f = await fixture();
    const initial = await f.service.getConfig();
    expect(initial).toEqual({
      apiUrl: 'https://api.test', retentionDays: 0, roots: 'all', exclude: [], include: [], schedule: { mode: 'off' },
      destination: { kind: 'cloud' },
    });
    const initialConfigFile = JSON.parse(await readFile(join(f.dataDir, 'config.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(initialConfigFile, 'retentionDays')).toBe(false);

    const configured = await f.service.updateConfig({ roots: [f.scanRoot], exclude: ['**/*.skip'], schedule: { mode: 'weekly', time: '09:30', weekday: 2 } });
    const partial = await f.service.updateConfig({ retentionDays: 7 });
    expect(partial.roots).toEqual([f.scanRoot]);
    expect(partial.exclude).toEqual(['**/*.skip']);
    expect(partial.schedule).toEqual(configured.schedule);
    expect(partial.retentionDays).toBe(7);

    const invalid: Array<Partial<VaultConfig>> = [
      { retentionDays: 30 as 0 | 7 },
      { roots: ['relative/path'] },
      { roots: [''] },
      { exclude: ['x'.repeat(257)] },
      { include: Array.from({ length: 257 }, (_value, index) => `pattern-${index}`) },
      { schedule: { mode: 'daily', time: '24:00' } },
      { schedule: { mode: 'daily', time: '9:30' } },
      { schedule: { mode: 'weekly', time: '09:30', weekday: 7 } },
      { schedule: { mode: 'weekly', time: '09:30', weekday: -1 } },
    ];
    for (const patch of invalid) await expect(f.service.updateConfig(patch)).rejects.toMatchObject({ code: 'invalid_input' });

    const configPath = join(f.dataDir, 'config.json');
    const before = await readFile(configPath, 'utf8');
    renameFailure.target = configPath;
    await expect(f.service.updateConfig({ apiUrl: 'https://changed.test' })).rejects.toMatchObject({ code: 'internal' });
    expect(await readFile(configPath, 'utf8')).toBe(before);
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(partial);
  });

  it.each([0, 7] as const)('keeps explicitly configured retentionDays %i through restart', async (retentionDays) => {
    const f = await fixture();
    await writeSource(f, 'retention.jpg', 'retention fixture');
    await configureScanRoot(f, { retentionDays });
    await authenticate(f);
    await f.service.backup();
    expect((await currentManifest(f)).retentionDays).toBe(retentionDays);

    const restarted = createVaultService({
      dataDir: f.dataDir,
      secrets: f.secrets,
      defaultApiUrl: 'https://api.test',
      homeDir: f.root,
      platform: process.platform as 'win32' | 'darwin',
      fetch: f.server.fetch,
    });
    await restarted.backup();
    expect((await currentManifest(f)).retentionDays).toBe(retentionDays);
  });

  it('omits unset retention after other config updates and inherits the manifest setting', async () => {
    const f = await fixture();
    const source = await writeSource(f, 'retention-inherited.jpg', 'retention fixture');
    await configureScanRoot(f, { retentionDays: 7 });
    await authenticate(f);
    await f.service.backup();
    expect((await currentManifest(f)).retentionDays).toBe(7);

    const configPath = join(f.dataDir, 'config.json');
    const savedConfig = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    delete savedConfig.retentionDays;
    await writeFile(configPath, JSON.stringify(savedConfig), 'utf8');
    const inheritedManifest = await currentManifest(f);
    const inheritedEntry = inheritedManifest.entries[source];
    if (!inheritedEntry) throw new Error('fake test manifest entry missing');
    inheritedEntry.missingSince = new Date(Date.now() - 8 * 86_400_000).toISOString();
    f.server.objects.set('manifest.enc', Buffer.from(await vaultCrypto.encryptJson(await masterKey(f), inheritedManifest)));
    await rm(source, { force: true });

    const nextDevice = createVaultService({
      dataDir: f.dataDir,
      secrets: f.secrets,
      defaultApiUrl: 'https://api.test',
      homeDir: f.root,
      platform: process.platform as 'win32' | 'darwin',
      fetch: f.server.fetch,
    });
    expect((await nextDevice.getConfig()).retentionDays).toBe(0);
    await nextDevice.updateConfig({ schedule: { mode: 'off' } });
    const updatedConfig = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(updatedConfig, 'retentionDays')).toBe(false);

    expect((await nextDevice.plan()).items).toContainEqual({
      path: source,
      action: 'delete-expired',
      size: Buffer.byteLength('retention fixture'),
    });
    await writeFile(source, 'retention fixture', 'utf8');
    await nextDevice.backup();
    expect((await currentManifest(f)).retentionDays).toBe(7);
  });

  it('serializes concurrent config read-merge-write updates without dropping either patch', async () => {
    const f = await fixture();
    await Promise.all([
      f.service.updateConfig({ roots: [f.scanRoot] }),
      f.service.updateConfig({ include: ['**/keep/**'] }),
    ]);
    const config = await f.service.getConfig();
    expect(config.roots).toEqual([f.scanRoot]);
    expect(config.include).toEqual(['**/keep/**']);
  });

  it('quarantines malformed config JSON and returns defaults on the next read', async () => {
    const f = await fixture();
    const configPath = join(f.dataDir, 'config.json');
    await mkdir(f.dataDir, { recursive: true });
    await writeFile(configPath, '{ not-json', 'utf8');
    const restarted = createVaultService({
      dataDir: f.dataDir,
      secrets: f.secrets,
      defaultApiUrl: 'https://api.test',
      platform: process.platform as 'win32' | 'darwin',
    });
    expect(await restarted.getConfig()).toEqual({
      apiUrl: 'https://api.test', retentionDays: 0, roots: 'all', exclude: [], include: [], schedule: { mode: 'off' },
      destination: { kind: 'cloud' },
    });
    expect((await readdir(f.dataDir)).some((name) => name.startsWith('config.json.corrupt-'))).toBe(true);
  });

  it('stores auth tokens only in SecretStore, retries 5xx, maps credential errors, and restores a session', async () => {
    const f = await fixture();
    f.server.settings.auth5xxRemaining = 2;
    const signedUp = await f.service.signUp({ email: `  ${FAKE_EMAIL.toUpperCase()} `, password: FAKE_PASSWORD });
    expect(signedUp).toEqual({ userId: FAKE_USER_ID, email: FAKE_EMAIL });
    expect(f.server.authCalls).toEqual(['/v1/auth/register', '/v1/auth/register', '/v1/auth/register']);
    expect(Buffer.from(f.secrets.values.get('session-token') ?? []).toString('utf8')).toBe(FAKE_TOKEN);
    expect(await f.service.getConfig()).not.toHaveProperty('token');
    const configText = await readFile(join(f.dataDir, 'config.json'), 'utf8');
    expect(configText).not.toContain(FAKE_TOKEN);
    expect(configText).not.toContain(FAKE_PASSWORD);

    const restarted = createVaultService({
      dataDir: f.dataDir, secrets: f.secrets, defaultApiUrl: 'https://api.test', platform: process.platform as 'win32' | 'darwin', fetch: f.server.fetch,
    });
    expect(await restarted.getSession()).toEqual({ userId: FAKE_USER_ID, email: FAKE_EMAIL });
    await restarted.signOut();
    expect(f.secrets.values.has('session-token')).toBe(false);
    expect(await restarted.getSession()).toBe(null);
    expect(await restarted.signIn({ email: FAKE_EMAIL, password: FAKE_PASSWORD })).toEqual({ userId: FAKE_USER_ID, email: FAKE_EMAIL });
    expect(f.secrets.values.has('session-token')).toBe(true);
    expect(f.server.authCalls.at(-1)).toBe('/v1/auth/login');

    for (const status of [400, 401]) {
      const failed = await fixture();
      failed.server.settings.authStatus = status;
      await expect(failed.service.signIn({ email: FAKE_EMAIL, password: FAKE_PASSWORD })).rejects.toMatchObject({ code: 'bad_credentials' });
      expect(failed.secrets.values.has('session-token')).toBe(false);
    }

    const network = await fixture();
    network.server.settings.authThrowsRemaining = 4;
    await expect(network.service.signIn({ email: FAKE_EMAIL, password: FAKE_PASSWORD })).rejects.toMatchObject({ code: 'network' });
    expect(network.server.authCalls).toHaveLength(4);
  });

  it('clears the session while retaining the master key, and supports phrase normalization and restore validation', async () => {
    const f = await fixture();
    await f.service.signUp({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
    const pending = await f.service.beginKeySetup();
    expect(pending.recoveryPhrase.trim().split(/\s+/u)).toHaveLength(24);
    expect(await f.service.hasKey()).toBe(false);
    const wrongPhrase = `${pending.recoveryPhrase} fake-sentinel`;
    const mismatch = await f.service.confirmRecoveryPhrase(wrongPhrase).catch((error: unknown) => error);
    expect(mismatch).toMatchObject({ code: 'invalid_input' });
    expect((mismatch as Error).message).not.toContain(pending.recoveryPhrase);
    await f.service.confirmRecoveryPhrase(pending.recoveryPhrase.toUpperCase().replaceAll(' ', '\n  '));
    expect(await f.service.hasKey()).toBe(true);
    expect(f.secrets.values.get(`master-key-${FAKE_USER_ID}`)?.byteLength).toBe(32);

    await f.service.signOut();
    expect(await f.service.getSession()).toBe(null);
    expect(await f.service.hasKey()).toBe(false);
    await f.service.signIn({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
    expect(await f.service.hasKey()).toBe(true);
    const restored = await fixture();
    await restored.service.signUp({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
    await expect(restored.service.restoreKeyFromPhrase('fake invalid recovery phrase')).rejects.toMatchObject({ code: 'invalid_input' });
    await restored.service.restoreKeyFromPhrase(pending.recoveryPhrase.toUpperCase().replaceAll(' ', '\n'));
    expect(await restored.service.hasKey()).toBe(true);
    expect(restored.secrets.values.get(`master-key-${FAKE_USER_ID}`)?.byteLength).toBe(32);
  });

  it('keeps master keys account-scoped across logout and account changes', async () => {
    const f = await fixture();
    expect(await f.service.hasKey()).toBe(false);
    await f.service.signUp({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
    const { recoveryPhrase } = await f.service.beginKeySetup();
    await f.service.confirmRecoveryPhrase(recoveryPhrase);
    expect(await f.service.hasKey()).toBe(true);

    await f.service.signOut();
    await f.service.signUp({ email: 'second@example.invalid', password: FAKE_PASSWORD });
    expect(await f.service.hasKey()).toBe(false);
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'no_key' });

    await f.service.signIn({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
    expect(await f.service.hasKey()).toBe(true);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(true);
    expect([...f.secrets.values.keys()].filter((name) => name.startsWith('master-key-'))).toEqual([`master-key-${FAKE_USER_ID}`]);
  });

  it('rejects server user IDs that cannot fit the SecretStore key-name contract', async () => {
    const f = await fixture();
    f.server.settings.authUserId = 'x'.repeat(54);
    await expect(f.service.signUp({ email: FAKE_EMAIL, password: FAKE_PASSWORD })).rejects.toMatchObject({ code: 'internal' });
    expect(f.secrets.values.has('session-token')).toBe(false);
  });

  it('enforces run preconditions and aggregates dry-run counts without uploading', async () => {
    const f = await fixture();
    await writeSource(f, 'keep.jpg', 'image contents');
    await writeSource(f, 'skip.skip', 'excluded');
    await writeSource(f, 'review-small.bak', 'x');
    await writeSource(f, 'review-large.bak', 'larger review candidate');
    await configureScanRoot(f, { exclude: ['**/*.skip'] });

    await expect(f.service.plan()).rejects.toMatchObject({ code: 'not_signed_in' });
    await authenticate(f, false);
    await expect(f.service.plan()).rejects.toMatchObject({ code: 'no_key' });
    const { recoveryPhrase } = await f.service.beginKeySetup();
    await f.service.confirmRecoveryPhrase(recoveryPhrase);

    const plan = await f.service.plan();
    expect(plan.summary).toEqual({
      scannedFiles: 4,
      verdicts: { keep: 1, skip: 1, review: 2 },
      uploadFiles: 3,
      uploadBytes: expect.any(Number),
      unchangedFiles: 0,
      markMissingFiles: 0,
      deleteExpiredFiles: 0,
    });
    expect(plan.summary.uploadBytes).toBeGreaterThan(3);
    expect(plan.topSkipReasons).toEqual([{ reason: 'user-rule', count: 1 }]);
    expect(plan.largestReview).toEqual([
      { path: join(f.scanRoot, 'review-large.bak'), size: Buffer.byteLength('larger review candidate') },
      { path: join(f.scanRoot, 'review-small.bak'), size: 1 },
    ]);
    expect(f.server.uploadRequests).toEqual([]);
    expect(f.server.uploadedKeys).toEqual([]);
  });

  it('backs up and restores with matching SHA-256, then uploads zero data objects for an unchanged run', async () => {
    const f = await fixture();
    const source = await writeSource(f, 'nested/fixture.jpg', 'temporary round-trip fixture');
    await configureScanRoot(f);
    await authenticate(f);

    const first = await f.service.backup();
    expect(first.uploaded).toBe(1);
    expect(first.failed).toEqual([]);
    const dataUploadCount = f.server.uploadedKeys.filter((key) => !key.startsWith('manifest-')).length;
    expect(dataUploadCount).toBe(1);
    const restoreDir = join(f.root, 'restore');
    expect(await f.service.restore({ destDir: restoreDir, pathPrefix: f.scanRoot })).toMatchObject({ restored: 1, errors: [] });
    const restoredFiles = await listFiles(restoreDir);
    expect(restoredFiles).toHaveLength(1);
    const restoredBytes = await readFile(restoredFiles[0]!);
    expect(createHash('sha256').update(restoredBytes).digest('hex')).toBe(createHash('sha256').update('temporary round-trip fixture').digest('hex'));

    const second = await f.service.backup();
    expect(second.uploaded).toBe(0);
    expect(f.server.uploadedKeys.filter((key) => !key.startsWith('manifest-'))).toHaveLength(dataUploadCount);
    expect((await f.service.getStatus()).lastBackup?.uploaded).toBe(0);
    expect(await stat(join(f.dataDir, 'status.json'))).toBeTruthy();
  });

  it('holds an unavailable root while marking a disappeared file inside a scanned root', async () => {
    const f = await fixture();
    const scannedFile = await writeSource(f, 'scanned.jpg', 'scanned root file');
    const secondRoot = join(f.root, 'external-drive');
    const secondFile = join(secondRoot, 'external.jpg');
    await mkdir(secondRoot, { recursive: true });
    await writeFile(secondFile, 'external root file', 'utf8');
    await configureScanRoot(f, { roots: [f.scanRoot, secondRoot] });
    await authenticate(f);
    await f.service.backup();

    await rm(scannedFile, { force: true });
    await rm(secondRoot, { recursive: true, force: true });
    const dryRun = await f.service.plan();
    expect(dryRun.items).toContainEqual({ path: scannedFile, action: 'mark-missing', size: Buffer.byteLength('scanned root file') });
    expect(dryRun.items.some((item) => item.path === secondFile)).toBe(false);
    expect(dryRun.summary.markMissingFiles).toBe(1);

    await f.service.backup();
    await mkdir(secondRoot, { recursive: true });
    await writeFile(secondFile, 'external root file', 'utf8');
    const afterRestore = await f.service.plan();
    expect(afterRestore.items).toContainEqual({ path: secondFile, action: 'unchanged', size: Buffer.byteLength('external root file') });
    expect(afterRestore.items).toContainEqual({ path: scannedFile, action: 'mark-missing', size: Buffer.byteLength('scanned root file') });
  });

  it('holds a directory subtree reported by the scanner as unreadable', async () => {
    const scanControl: { unreadablePath?: string } = {};
    const scanOverride: NonNullable<VaultServiceDeps['scan']> = async function* (roots, options) {
      for await (const entry of coreScan(roots, options)) {
        const unreadablePath = scanControl.unreadablePath;
        if (unreadablePath !== undefined
          && (entry.path === unreadablePath
            || entry.path.startsWith(`${unreadablePath}/`)
            || entry.path.startsWith(`${unreadablePath}\\`))) continue;
        yield entry;
      }
      if (scanControl.unreadablePath !== undefined) {
        options.onError?.(scanControl.unreadablePath, new Error('simulated filesystem read error'));
      }
    };
    const f = await fixture(scanOverride);
    const protectedDir = join(f.scanRoot, 'unreadable');
    const protectedFile = join(protectedDir, 'kept.jpg');
    await mkdir(protectedDir, { recursive: true });
    await writeFile(protectedFile, 'unreadable subtree fixture', 'utf8');
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.backup();

    scanControl.unreadablePath = protectedDir;
    expect((await f.service.plan()).items.some((item) => item.path === protectedFile)).toBe(false);
    await f.service.backup();
    scanControl.unreadablePath = undefined;
    expect((await f.service.plan()).items).toContainEqual({
      path: protectedFile,
      action: 'unchanged',
      size: Buffer.byteLength('unreadable subtree fixture'),
    });
  });

  it('returns a partial restore result when cancelled after restoring at least one file', async () => {
    const f = await fixture();
    await writeSource(f, 'first.jpg', 'first restore fixture');
    await writeSource(f, 'second.jpg', 'second restore fixture');
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.backup();

    const controller = new AbortController();
    const blockedGet = f.server.blockObjectGetAfter(2); // manifest and first data object complete before the next data object
    const restore = f.service.restore({ destDir: join(f.root, 'restore-partial'), pathPrefix: f.scanRoot }, { signal: controller.signal });
    await blockedGet;
    controller.abort();
    await expect(restore).resolves.toMatchObject({ restored: 1, cancelled: true });
  });

  it('rejects restore cancellation when no file has been restored', async () => {
    const f = await fixture();
    await writeSource(f, 'only.jpg', 'restore cancellation fixture');
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.backup();

    const controller = new AbortController();
    const blockedGet = f.server.blockObjectGetAfter(1); // manifest completes, then block the only data object
    const restore = f.service.restore({ destDir: join(f.root, 'restore-empty'), pathPrefix: f.scanRoot }, { signal: controller.signal });
    await blockedGet;
    controller.abort();
    await expect(restore).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('restores the retained version as of its original upload time when seven-day retention is enabled', async () => {
    const f = await fixture();
    const source = await writeSource(f, 'history.jpg', 'version one');
    await configureScanRoot(f, { retentionDays: 7 });
    await authenticate(f);
    await f.service.backup();
    const key = await masterKey(f);
    const bytes = f.server.objects.get('manifest.enc');
    if (!bytes) throw new Error('fake manifest missing');
    const firstManifest = await vaultCrypto.decryptJson<Manifest>(key, new Uint8Array(bytes));
    const originalUploadedAt = firstManifest.entries[source]?.uploadedAt;
    expect(originalUploadedAt).toBeDefined();

    await writeFile(source, 'version two', 'utf8');
    const future = new Date(Date.now() + 3000);
    await utimes(source, future, future);
    expect((await f.service.backup()).uploaded).toBe(1);
    const restoreDir = join(f.root, 'restore-history');
    const restored = await f.service.restore({ destDir: restoreDir, asOf: originalUploadedAt!, pathPrefix: f.scanRoot });
    expect(restored.restored).toBe(1);
    const restoredFiles = await listFiles(restoreDir);
    expect(restoredFiles).toHaveLength(1);
    expect(await readFile(restoredFiles[0]!, 'utf8')).toBe('version one');
  });

  it('maps API error codes, rejects concurrent work, and can run again after cancellation', async () => {
    const f = await fixture();
    await writeSource(f, 'active.jpg', 'active test file');
    await configureScanRoot(f);
    await authenticate(f);

    for (const [code, expected] of [['subscription_inactive', 'subscription_inactive'], ['quota_exceeded', 'quota_exceeded'], ['unauthorized', 'not_signed_in']] as const) {
      f.server.settings.meError = { status: code === 'unauthorized' ? 401 : 403, code, message: 'fake error detail' };
      await expect(f.service.getAccount()).rejects.toMatchObject({ code: expected });
    }
    f.server.settings.meError = undefined;

    f.server.settings.blockNextMe = true;
    const controller = new AbortController();
    const active = f.service.plan({ signal: controller.signal });
    await f.server.blockStarted;
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'busy' });
    await expect(f.service.deleteAccount(FAKE_PASSWORD)).rejects.toMatchObject({ code: 'busy' });
    controller.abort();
    await expect(active).rejects.toMatchObject({ code: 'cancelled' });
    expect((await f.service.getStatus()).running).toBe(null);
    expect((await f.service.plan()).summary.uploadFiles).toBe(1);
  });

  it('passes upload usage through the account and persists the localized deferred backup warning', async () => {
    const f = await fixture();
    await writeSource(f, 'deferred.jpg', 'local fixture');
    await configureScanRoot(f);
    await authenticate(f);
    const resetsAt = '2027-01-01T00:00:00.000Z';
    const uploadOps = { used: 100, limit: 100, resetsAt };
    const message = '今月のアップロード回数の上限に達しました。残りのファイルは来月のバックアップで保存します。';
    f.server.settings.uploadOps = uploadOps;
    await expect(f.service.getAccount()).resolves.toMatchObject({ uploadOps });

    f.server.settings.rejectNewDataUploads = true;
    const result = await f.service.backup();
    expect(result).toMatchObject({ uploaded: 0, failed: [], deferredUploads: 1, warnings: [`${message}（持ち越し 1 件）`] });
    const restarted = createVaultService({ dataDir: f.dataDir, secrets: f.secrets, fetch: f.server.fetch });
    await expect(restarted.getStatus()).resolves.toMatchObject({ lastBackup: { deferredUploads: 1, warnings: result.warnings } });

    f.server.settings.uploadOps = { ...uploadOps, resetsAt: 'invalid date' };
    await expect(f.service.getAccount()).rejects.toMatchObject({ code: 'internal' });
    f.server.settings.meError = { status: 403, code: 'upload_limit_exceeded', message: 'fake error detail' };
    await expect(f.service.getAccount()).rejects.toMatchObject({ code: 'upload_limit_exceeded', message });
  });

  it('validates manifest usage and persists a scoped manifest cap warning for deferred data', async () => {
    const f = await fixture();
    await writeSource(f, 'deferred.jpg', 'local fixture');
    await configureScanRoot(f);
    await authenticate(f);
    const resetsAt = '2027-01-01T00:00:00.000Z';
    const uploadOps = { used: 1, limit: 100, resetsAt };
    const manifestUploadOps = { used: 10_000, limit: 10_000, resetsAt };
    f.server.settings.uploadOps = uploadOps;
    f.server.settings.manifestUploadOps = manifestUploadOps;
    await expect(f.service.getAccount()).resolves.toMatchObject({ uploadOps, manifestUploadOps });
    for (const invalid of [{ used: -1 }, { limit: 0.5 }, { resetsAt: '2027-02-30T00:00:00.000Z' }]) {
      f.server.settings.manifestUploadOps = { ...manifestUploadOps, ...invalid };
      await expect(f.service.getAccount()).rejects.toMatchObject({ code: 'internal' });
    }
    f.server.settings.manifestUploadOps = manifestUploadOps;
    f.server.settings.rejectNewDataUploads = true;
    f.server.settings.uploadLimitScope = 'manifest';
    const result = await f.service.backup();
    expect(result).toMatchObject({
      uploaded: 0, failed: [], deferredUploads: 1, limitScope: 'manifest',
      warnings: [expect.stringContaining('マニフェスト書き込み回数の上限')],
    });
    const restarted = createVaultService({ dataDir: f.dataDir, secrets: f.secrets, fetch: f.server.fetch });
    await expect(restarted.getStatus()).resolves.toMatchObject({
      lastBackup: { limitScope: 'manifest', deferredUploads: 1, warnings: result.warnings },
    });
    f.server.settings.meError = { status: 403, code: 'upload_limit_exceeded', message: 'fake error detail', limitScope: 'manifest' };
    await expect(f.service.getAccount()).rejects.toMatchObject({
      code: 'upload_limit_exceeded', limitScope: 'manifest', message: expect.stringContaining('マニフェスト書き込み回数の上限'),
    });
  });

  it.each([undefined, 'manifest', 'unknown'] as const)('uses the upload limit message when manifest staging is refused with scope %s', async (limitScope) => {
    const f = await fixture();
    await writeSource(f, 'pending.jpg', 'local fixture');
    await configureScanRoot(f);
    await authenticate(f);
    f.server.settings.rejectManifestUploads = true;
    f.server.settings.uploadLimitScope = limitScope;
    await expect(f.service.backup()).rejects.toMatchObject({
      code: 'upload_limit_exceeded',
      limitScope: limitScope === 'manifest' ? 'manifest' : undefined,
      message: limitScope === 'manifest'
        ? '今月のマニフェスト書き込み回数の上限に達しました。残りのファイルは枠が更新された後のバックアップで保存します。'
        : '今月のアップロード回数の上限に達しました。残りのファイルは来月のバックアップで保存します。',
    });
    expect((await f.service.getStatus()).running).toBe(null);
  });

  it('deletes local secrets, sync state, and status only after account deletion succeeds', async () => {
    const f = await fixture();
    await writeSource(f, 'delete.jpg', 'deletion fixture');
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.backup();
    const stateDir = join(f.dataDir, 'state');
    expect(f.secrets.values.has('session-token')).toBe(true);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(true);
    expect(await readdir(stateDir)).not.toHaveLength(0);
    expect(await stat(join(f.dataDir, 'status.json'))).toBeTruthy();

    f.server.settings.accountDeleteStatus = 500;
    await expect(f.service.deleteAccount(FAKE_PASSWORD)).rejects.toMatchObject({ code: 'network' });
    expect(f.secrets.values.has('session-token')).toBe(true);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(true);
    expect(await readdir(stateDir)).not.toHaveLength(0);
    expect(await stat(join(f.dataDir, 'status.json'))).toBeTruthy();

    f.server.settings.accountDeleteStatus = 204;
    await f.service.deleteAccount(FAKE_PASSWORD);
    expect(f.secrets.values.has('session-token')).toBe(false);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(false);
    expect(await readdir(stateDir)).toHaveLength(0);
    await expect(stat(join(f.dataDir, 'status.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await f.service.getStatus()).lastBackup).toBeUndefined();
  });

  it('locks plan and backup while account deletion is in progress', async () => {
    const f = await fixture();
    await authenticate(f);
    f.server.settings.blockAccountDelete = true;
    const deletion = f.service.deleteAccount(FAKE_PASSWORD);
    await f.server.accountDeleteStarted;
    await expect(f.service.plan()).rejects.toMatchObject({ code: 'busy' });
    await expect(f.service.backup()).rejects.toMatchObject({ code: 'busy' });
    await expect(f.service.updateConfig({ destination: { kind: 'cloud' } })).rejects.toMatchObject({ code: 'busy' });
    await expect(f.service.deleteAccount(FAKE_PASSWORD)).rejects.toMatchObject({ code: 'busy' });
    f.server.releaseAccountDelete();
    await expect(deletion).resolves.toBeUndefined();
  });

  it('retains local data when the DELETE response is lost and /me would return 401', async () => {
    const f = await fixture();
    await writeSource(f, 'delete-lost-response.jpg', 'deletion response fixture');
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.backup();
    const stateDir = join(f.dataDir, 'state');
    const meCallsBefore = f.server.meCalls;
    f.server.settings.deleteAppliedBeforeFailure = true;
    f.server.settings.deleteDropsResponse = true;

    await expect(f.service.deleteAccount(FAKE_PASSWORD)).rejects.toMatchObject({
      code: 'network',
      message: '退会が完了したか確認できません。もう一度ログインして、もう一度退会をお試しください。',
    });
    expect(f.server.accountDeleteCalls).toBe(1);
    expect(f.server.meCalls).toBe(meCallsBefore + 1); // pre-delete read only; no outcome probe
    expect(f.secrets.values.has('session-token')).toBe(true);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(true);
    expect(await readdir(stateDir)).not.toHaveLength(0);
    expect(await stat(join(f.dataDir, 'status.json'))).toBeTruthy();
  });

  it('retains local credentials and state on a 5xx even when /me would return 401', async () => {
    const f = await fixture();
    await writeSource(f, 'delete-still-exists.jpg', 'deletion confirmation fixture');
    await configureScanRoot(f);
    await authenticate(f);
    await f.service.backup();
    const stateDir = join(f.dataDir, 'state');
    const meCallsBefore = f.server.meCalls;
    f.server.settings.accountDeleteStatus = 500;
    f.server.settings.deleteAppliedBeforeFailure = true;

    await expect(f.service.deleteAccount(FAKE_PASSWORD)).rejects.toMatchObject({
      code: 'network',
      message: '退会が完了したか確認できません。もう一度ログインして、もう一度退会をお試しください。',
    });
    expect(f.server.accountDeleteCalls).toBe(1);
    expect(f.server.meCalls).toBe(meCallsBefore + 1); // pre-delete read only; the 5xx is not probed
    expect(f.secrets.values.has('session-token')).toBe(true);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(true);
    expect(await readdir(stateDir)).not.toHaveLength(0);
    expect(await stat(join(f.dataDir, 'status.json'))).toBeTruthy();
  });

  it('keeps local data on password mismatch and does not treat the DELETE 401 as a deleted account', async () => {
    const f = await fixture();
    await authenticate(f);
    f.server.settings.accountDeleteStatus = 401;
    const meCallsBefore = f.server.meCalls;

    await expect(f.service.deleteAccount(FAKE_PASSWORD)).rejects.toMatchObject({ code: 'bad_credentials' });
    expect(f.server.meCalls).toBe(meCallsBefore + 1); // pre-delete account read only; no outcome probe
    expect(f.secrets.values.has('session-token')).toBe(true);
    expect(f.secrets.values.has(`master-key-${FAKE_USER_ID}`)).toBe(true);
  });

  it('keeps passwords, tokens, recovery phrases, and master keys out of errors, files, and console output', async () => {
    const f = await fixture();
    await writeSource(f, 'secret-check.jpg', 'secret scanning fixture');
    await configureScanRoot(f);
    await f.service.signUp({ email: FAKE_EMAIL, password: FAKE_PASSWORD });
    const { recoveryPhrase } = await f.service.beginKeySetup();
    await f.service.confirmRecoveryPhrase(recoveryPhrase);
    await f.service.backup();
    const key = await masterKey(f);
    const sentinels = [FAKE_PASSWORD, FAKE_TOKEN, recoveryPhrase, key.toString(), Buffer.from(key).toString('base64'), Buffer.from(key).toString('hex')];
    const echoed = sentinels.join(' ');
    f.server.settings.accountDeleteStatus = 401;
    f.server.settings.accountDeleteMessage = echoed;

    const logged: unknown[][] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    console.log = (...args: unknown[]) => { logged.push(args); };
    console.warn = (...args: unknown[]) => { logged.push(args); };
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      const failure = await f.service.deleteAccount(FAKE_PASSWORD).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(VaultServiceError);
      expect((failure as Error).message).not.toContain(echoed);
      const config = await readFile(join(f.dataDir, 'config.json'), 'utf8');
      const status = await readFile(join(f.dataDir, 'status.json'), 'utf8');
      const output = JSON.stringify({ config, status, logged });
      for (const sentinel of sentinels) expect(output).not.toContain(sentinel);
      expect(f.server.authBodies.some((body) => JSON.stringify(body).includes(FAKE_PASSWORD))).toBe(true);
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }
  });
});
