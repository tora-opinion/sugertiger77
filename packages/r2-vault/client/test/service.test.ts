import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Manifest } from 'r2-vault-contracts';
import { vaultCrypto } from 'r2-vault-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SecretStore } from '../src/key-store.js';
import { createVaultService } from '../src/service.js';
import type { VaultConfig } from '../src/types.js';
import { VaultServiceError } from '../src/types.js';

const supportedPlatform = process.platform === 'win32' || process.platform === 'darwin';
const tempDirs: string[] = [];

async function tempDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'r2-vault-client-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function memorySecrets(): SecretStore {
  const values = new Map<string, Uint8Array>();
  return {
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

async function bodyText(init: RequestInit | undefined): Promise<string> {
  if (typeof init?.body === 'string') return init.body;
  if (init?.body instanceof Uint8Array) return Buffer.from(init.body).toString('utf8');
  return '';
}

async function readStreamBody(value: BodyInit | null | undefined): Promise<Buffer> {
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value);
  const chunks: Buffer[] = [];
  const source = value as unknown as AsyncIterable<Uint8Array>;
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

interface FakeServer {
  fetch: typeof fetch;
  authCalls: string[];
  llmRequests: unknown[];
  objects: Map<string, Buffer>;
  manifestVersion: number;
  uploadedKeys: Set<string>;
  readonly commitCalls: number;
}

interface FakeServerOptions {
  account?: { plan?: unknown; limits?: unknown; includeLimits?: boolean; };
  llmErrorCode?: 'plan_not_allowed' | 'llm_budget_exceeded';
  commitErrorCode?: 'sync_limit_exceeded';
}

function createFakeServer(token: string, userId: string, email: string, options: FakeServerOptions = {}): FakeServer {
  const objects = new Map<string, Buffer>();
  const authCalls: string[] = [];
  const llmRequests: unknown[] = [];
  const uploadedKeys = new Set<string>();
  let manifestVersion = 0;
  let commitCalls = 0;
  const base = 'https://storage.test/';

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');

    if (url.origin === 'https://storage.test') {
      const key = decodeURIComponent(url.pathname.slice(1));
      if (method === 'PUT') {
        objects.set(key, await readStreamBody(init?.body));
        uploadedKeys.add(key);
        return new Response(null, { status: 200 });
      }
      if (method === 'GET') {
        const contents = objects.get(key);
        return contents === undefined ? new Response(null, { status: 404 }) : new Response(new Uint8Array(contents), { status: 200 });
      }
      return new Response(null, { status: 405 });
    }

    const body = await bodyText(init);
    const parsed = body === '' ? undefined : JSON.parse(body) as unknown;
    if (url.pathname === '/v1/auth/register' || url.pathname === '/v1/auth/login') {
      authCalls.push(url.pathname);
      return jsonResponse({ token, userId }, url.pathname.endsWith('register') ? 201 : 200);
    }
    if (url.pathname === '/v1/me' && method === 'GET') {
      const account: Record<string, unknown> = {
        userId,
        email,
        plan: options.account?.plan === undefined ? 'pro' : options.account.plan,
        subscriptionStatus: 'active',
        usage: { bytesUsed: [...objects.values()].reduce((sum, item) => sum + item.byteLength, 0), quotaBytes: 1024 * 1024 },
      };
      if (options.account?.includeLimits) account.limits = options.account.limits;
      return jsonResponse(account);
    }
    if (url.pathname === '/v1/billing/checkout' || url.pathname === '/v1/billing/portal') {
      return jsonResponse({ url: `https://billing.test/${url.pathname.endsWith('portal') ? 'portal' : 'checkout'}` });
    }
    if (url.pathname === '/v1/account' && method === 'DELETE') return new Response(null, { status: 204 });
    if (url.pathname === '/v1/llm/classify') {
      llmRequests.push(parsed);
      if (options.llmErrorCode) return jsonResponse({ error: { code: options.llmErrorCode, message: 'plan restriction' } }, 403);
      const request = parsed as { items: Array<{ ext: string; size: number; parentDir: string }> };
      return jsonResponse({ results: request.items.map((_item, index) => ({ index, verdict: 'keep', confidence: 0.99 })) });
    }
    if (url.pathname === '/v1/storage/download-urls') {
      const request = parsed as { objectKeys: string[] };
      return jsonResponse({
        manifestVersion,
        urls: request.objectKeys.flatMap((key) => objects.has(key)
          ? [{ objectKey: key, url: `${base}${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }]
          : []),
      });
    }
    if (url.pathname === '/v1/storage/upload-urls') {
      const request = parsed as { objects: Array<{ objectKey: string; size: number }> };
      return jsonResponse({
        urls: request.objects.map(({ objectKey }) => ({
          objectKey,
          url: `${base}${encodeURIComponent(objectKey)}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        })),
      });
    }
    if (url.pathname === '/v1/storage/commit') {
      commitCalls += 1;
      if (options.commitErrorCode) return jsonResponse({ error: { code: options.commitErrorCode, message: 'sync limit' } }, 403);
      const request = parsed as { manifest?: { stagingKey: string }; uploaded: string[] };
      if (request.manifest) {
        const staged = objects.get(request.manifest.stagingKey);
        if (!staged) return jsonResponse({ error: { code: 'invalid_request', message: 'missing stage' } }, 400);
        objects.set('manifest.enc', staged);
        manifestVersion += 1;
      }
      const bytesUsed = [...objects.values()].reduce((sum, item) => sum + item.byteLength, 0);
      return jsonResponse({ usage: { bytesUsed, quotaBytes: 1024 * 1024 }, ...(request.manifest ? { manifest: { status: 'applied', version: manifestVersion } } : {}) });
    }
    return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
  };

  return {
    fetch,
    authCalls,
    llmRequests,
    objects,
    get manifestVersion() { return manifestVersion; },
    uploadedKeys,
    get commitCalls() { return commitCalls; },
  };
}

describe('createVaultService', () => {
  it.skipIf(!supportedPlatform)('runs register, sign-in, key setup, plan, backup, and restore with a fake API', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    const sourceDir = join(scanRoot, 'unclassified');
    const sourcePath = join(sourceDir, 'fixture.jpg');
    const payload = Buffer.from('temporary backup fixture contents');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(sourcePath, payload);

    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'test@example.invalid';
    const password = `${randomBytes(24).toString('base64url')}A1!`;
    const server = createFakeServer(token, userId, email);
    const service = createVaultService({
      dataDir: join(root, 'data'),
      secrets: memorySecrets(),
      defaultApiUrl: 'https://api.test',
      homeDir: root,
      platform: process.platform as 'win32' | 'darwin',
      fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot] });

    expect(await service.signUp({ email, password })).toEqual({ userId, email });
    await service.signOut();
    expect(await service.signIn({ email, password })).toEqual({ userId, email });
    const pending = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(pending.recoveryPhrase.replaceAll(' ', '\n  '));
    expect(await service.hasKey()).toBe(true);
    await service.signOut();
    await expect(service.hasKey()).rejects.toMatchObject({ code: 'not_signed_in' });
    expect(await service.getSession()).toBe(null);
    await service.signIn({ email, password });
    expect(await service.hasKey()).toBe(true);

    const progress: string[] = [];
    const plan = await service.plan({ onProgress: (event) => progress.push(event.phase) });
    expect(plan.summary.scannedFiles).toBe(1);
    expect(plan.summary.verdicts.keep).toBe(1);
    expect(plan.summary.uploadFiles).toBe(1);
    expect(plan.summary.uploadBytes).toBeGreaterThan(payload.byteLength);
    const llmJson = JSON.stringify(server.llmRequests);
    expect(llmJson).not.toContain('fixture.jpg');
    expect(progress).toContain('scan');
    expect(progress).toContain('classify');

    const result = await service.backup();
    expect(result.uploaded).toBe(1);
    expect(result.failed).toEqual([]);
    expect(server.manifestVersion).toBeGreaterThan(0);
    const encryptedObjects = [...server.objects.values()];
    expect(encryptedObjects.some((item) => item.includes(payload))).toBe(false);
    expect((await service.getStatus()).lastBackup?.uploaded).toBe(1);

    const restoreRoot = join(root, 'restore', 'nested', 'out');
    const restored = await service.restore({ destDir: restoreRoot, pathPrefix: scanRoot });
    expect(restored.restored).toBe(1);
    const files = await listFiles(restoreRoot);
    expect(files).toHaveLength(1);
    expect(await readFile(files[0]!)).toEqual(payload);
    expect(await service.getAccount()).toMatchObject({
      userId,
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 0, llmEnabled: false },
    });
    expect(await service.getBillingUrl('checkout', 'plus')).toBe('https://billing.test/checkout');
    expect(await service.getBillingUrl('checkout', 'ultra')).toBe('https://billing.test/checkout');
    expect(await service.getBillingUrl('portal')).toBe('https://billing.test/portal');
    await expect(service.getBillingUrl('checkout', 'free' as never)).rejects.toMatchObject({ code: 'invalid_input' });
    await service.deleteAccount(password);
    await expect(service.hasKey()).rejects.toMatchObject({ code: 'not_signed_in' });
    expect(await service.getSession()).toBe(null);
    expect((await service.getStatus()).lastBackup).toBeUndefined();
    expect(server.authCalls).toEqual(['/v1/auth/register', '/v1/auth/login', '/v1/auth/login']);
  });

  it.skipIf(!supportedPlatform)('validates the account limits and accepts the current Free plan', async () => {
    const root = await tempDirectory();
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const server = createFakeServer(token, userId, 'free@example.invalid', {
      account: {
        plan: 'free',
        includeLimits: true,
        limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 1, llmEnabled: false },
      },
    });
    const service = createVaultService({ dataDir: join(root, 'data'), secrets: memorySecrets(), defaultApiUrl: 'https://api.test', fetch: server.fetch });
    await service.signUp({ email: 'free@example.invalid', password: 'Dummy-pass-123!' });

    await expect(service.getAccount()).resolves.toMatchObject({
      plan: 'free',
      limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 1, llmEnabled: false },
    });
  });

  it.skipIf(!supportedPlatform)('rejects malformed limits in the /v1/me response', async () => {
    const root = await tempDirectory();
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const server = createFakeServer(token, userId, 'invalid-limits@example.invalid', {
      account: { includeLimits: true, limits: { monthlySyncLimit: 1.5, syncsUsedThisMonth: 0, llmEnabled: false } },
    });
    const service = createVaultService({ dataDir: join(root, 'data'), secrets: memorySecrets(), defaultApiUrl: 'https://api.test', fetch: server.fetch });
    await service.signUp({ email: 'invalid-limits@example.invalid', password: 'Dummy-pass-123!' });

    await expect(service.getAccount()).rejects.toMatchObject({ code: 'internal' });
  });

  it.skipIf(!supportedPlatform)('stops before scanning or uploading when the Free monthly sync limit is already used', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    await mkdir(scanRoot, { recursive: true });
    await writeFile(join(scanRoot, 'fixture.jpg'), 'local fixture');
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'free-limit@example.invalid';
    const server = createFakeServer(token, userId, email, {
      account: {
        plan: 'free',
        includeLimits: true,
        limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 1, llmEnabled: false },
      },
    });
    const service = createVaultService({
      dataDir: join(root, 'data'),
      secrets: memorySecrets(),
      defaultApiUrl: 'https://api.test',
      homeDir: join(root, 'home'),
      platform: process.platform as 'win32' | 'darwin',
      fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot] });
    await service.signUp({ email, password: 'Dummy-pass-123!' });
    const setup = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(setup.recoveryPhrase);

    const progress: string[] = [];
    await expect(service.backup({ onProgress: (event) => progress.push(event.phase) })).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
    expect(progress).toEqual([]);
    expect(server.uploadedKeys.size).toBe(0);
    expect(server.commitCalls).toBe(0);
    expect(server.llmRequests).toHaveLength(0);
  });

  it.skipIf(!supportedPlatform)('allows a Free backup while one monthly sync remains', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    await mkdir(scanRoot, { recursive: true });
    await writeFile(join(scanRoot, 'fixture.jpg'), 'local fixture');
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'free-first-sync@example.invalid';
    const server = createFakeServer(token, userId, email, {
      account: {
        plan: 'free',
        includeLimits: true,
        limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 0, llmEnabled: false },
      },
    });
    const service = createVaultService({
      dataDir: join(root, 'data'),
      secrets: memorySecrets(),
      defaultApiUrl: 'https://api.test',
      homeDir: join(root, 'home'),
      platform: process.platform as 'win32' | 'darwin',
      fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot] });
    await service.signUp({ email, password: 'Dummy-pass-123!' });
    const setup = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(setup.recoveryPhrase);

    await expect(service.backup()).resolves.toMatchObject({ uploaded: 1, failed: [] });
    expect(server.commitCalls).toBeGreaterThan(0);
  });

  it.skipIf(!supportedPlatform)('does not retry a sync limit race rejected by the commit endpoint', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    await mkdir(scanRoot, { recursive: true });
    await writeFile(join(scanRoot, 'fixture.jpg'), 'local fixture');
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'sync-race@example.invalid';
    const server = createFakeServer(token, userId, email, { commitErrorCode: 'sync_limit_exceeded' });
    const service = createVaultService({
      dataDir: join(root, 'data'),
      secrets: memorySecrets(),
      defaultApiUrl: 'https://api.test',
      homeDir: join(root, 'home'),
      platform: process.platform as 'win32' | 'darwin',
      fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot] });
    await service.signUp({ email, password: 'Dummy-pass-123!' });
    const setup = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(setup.recoveryPhrase);

    await expect(service.backup()).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
    expect(server.commitCalls).toBe(1);
    expect(server.uploadedKeys.size).toBeGreaterThan(0);
  });

  it.skipIf(!supportedPlatform).each(['plan_not_allowed', 'llm_budget_exceeded'] as const)('%s from LLM falls back to review and backup continues', async (llmErrorCode) => {
    const root = await tempDirectory();
    const scanRoot = join(process.cwd(), 'test', `llm-fallback-${randomUUID()}`);
    tempDirs.push(scanRoot);
    await mkdir(join(scanRoot, 'unclassified'), { recursive: true });
    await writeFile(join(scanRoot, 'unclassified', 'fixture.blob'), 'unclassified local fixture');
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'llm-fallback@example.invalid';
    const server = createFakeServer(token, userId, email, { llmErrorCode });
    const service = createVaultService({
      dataDir: join(root, 'data'),
      secrets: memorySecrets(),
      defaultApiUrl: 'https://api.test',
      homeDir: join(root, 'home'),
      platform: process.platform as 'win32' | 'darwin',
      fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot] });
    await service.signUp({ email, password: 'Dummy-pass-123!' });
    const setup = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(setup.recoveryPhrase);

    const plan = await service.plan();
    expect(plan.summary.verdicts.review).toBe(1);
    const result = await service.backup();

    expect(server.llmRequests).toHaveLength(2);
    expect(result).toMatchObject({ uploaded: 1, failed: [] });
    expect(server.manifestVersion).toBe(1);
  });

  it.skipIf(!supportedPlatform)('protects files below a skipped symlink but marks an ordinary disappearance missing', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    const linkedDir = join(scanRoot, 'linked');
    const sourcePath = join(linkedDir, 'fixture.jpg');
    const payload = Buffer.from('temporary symlink-scope fixture');
    await mkdir(linkedDir, { recursive: true });
    await writeFile(sourcePath, payload);
    const sourceStat = await stat(sourcePath);

    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'symlink-test@example.invalid';
    const password = `${randomBytes(24).toString('base64url')}A1!`;
    const server = createFakeServer(token, userId, email);
    let scanMode: 'initial' | 'symlink' | 'empty' = 'initial';

    vi.resetModules();
    vi.doMock('r2-vault-core', async (importOriginal) => {
      const core = await importOriginal<typeof import('r2-vault-core')>();
      return {
        ...core,
        scan: (roots: string[], options: Parameters<typeof core.scan>[1]) => {
          void roots;
          const withSkip = options as typeof options & {
            onSkip?: (path: string, reason: 'symlink' | 'pruned') => void;
          };
          return (async function* () {
            if (scanMode === 'initial') {
              yield { path: sourcePath, size: sourceStat.size, mtimeMs: sourceStat.mtimeMs, isSymlink: false };
            } else if (scanMode === 'symlink') {
              withSkip.onSkip?.(linkedDir, 'symlink');
            }
          })();
        },
      };
    });

    try {
      const { createVaultService: createServiceWithMockedScanner } = await import('../src/service.js');
      const service = createServiceWithMockedScanner({
        dataDir: join(root, 'data'),
        secrets: memorySecrets(),
        defaultApiUrl: 'https://api.test',
        homeDir: root,
        platform: process.platform as 'win32' | 'darwin',
        fetch: server.fetch,
      });
      await service.updateConfig({ roots: [scanRoot], include: ['**/fixture.jpg'] });
      await service.signUp({ email, password });
      const setup = await service.beginKeySetup();
      await service.confirmRecoveryPhrase(setup.recoveryPhrase);
      const initialPlan = await service.plan();
      expect(initialPlan.summary.scannedFiles).toBe(1);
      expect(initialPlan.summary.verdicts.keep).toBe(1);
      const backup = await service.backup();
      expect(backup).toMatchObject({ uploaded: 1, failed: [] });
      expect(server.manifestVersion).toBe(1);

      scanMode = 'symlink';
      const protectedPlan = await service.plan();
      expect(protectedPlan.items.some((item) => item.path === sourcePath && item.action === 'mark-missing')).toBe(false);

      scanMode = 'empty';
      const missingPlan = await service.plan();
      expect(missingPlan.items.find((item) => item.path === sourcePath)?.action).toBe('mark-missing');
    } finally {
      vi.doUnmock('r2-vault-core');
      vi.resetModules();
    }
  });

  it.skipIf(!supportedPlatform)('does not pass undefined retention as an engine override', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    const sourcePath = join(scanRoot, 'fixture.jpg');
    await mkdir(scanRoot, { recursive: true });
    await writeFile(sourcePath, 'temporary retention fixture');

    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'retention-test@example.invalid';
    const password = `${randomBytes(24).toString('base64url')}A1!`;
    const server = createFakeServer(token, userId, email);
    const service = createVaultService({
      dataDir: join(root, 'data'),
      secrets: memorySecrets(),
      defaultApiUrl: 'https://api.test',
      homeDir: root,
      platform: process.platform as 'win32' | 'darwin',
      fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot], include: ['**/fixture.jpg'], retentionDays: undefined } as Partial<VaultConfig>);
    await service.signUp({ email, password });
    const setup = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(setup.recoveryPhrase);
    await service.backup();

    const key = vaultCrypto.masterKeyFromPhrase(setup.recoveryPhrase);
    const encryptedManifest = server.objects.get('manifest.enc');
    expect(encryptedManifest).toBeDefined();
    const manifest = await vaultCrypto.decryptJson<Manifest>(key, encryptedManifest!);
    const savedEntry = manifest.entries[sourcePath];
    expect(savedEntry).toBeDefined();
    savedEntry!.missingSince = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    manifest.retentionDays = 7;
    server.objects.set('manifest.enc', Buffer.from(await vaultCrypto.encryptJson(key, manifest)));
    await rm(sourcePath);

    const plan = await service.plan();

    expect(plan.items.find((item) => item.path === sourcePath)?.action).toBe('delete-expired');
  });

  it.skipIf(!supportedPlatform)('validates config and recovers a corrupt config atomically', async () => {
    const root = await tempDirectory();
    const dataDir = join(root, 'data');
    const service = createVaultService({ dataDir, secrets: memorySecrets(), platform: process.platform as 'win32' | 'darwin' });
    const initial = await service.getConfig();
    expect(initial.apiUrl).toBe('https://r2-vault-api.sugertiger77.workers.dev');
    expect(initial.retentionDays).toBe(0);
    await expect(service.updateConfig({ schedule: { mode: 'daily', time: '25:61' } })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(service.updateConfig({ retentionDays: 30 as 0 | 7 })).rejects.toMatchObject({ code: 'invalid_input' });
    await service.updateConfig({ retentionDays: undefined } as Partial<VaultConfig>);
    expect(Object.hasOwn(JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')), 'retentionDays')).toBe(false);
    await service.updateConfig({ retentionDays: 0 });
    expect(JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')).retentionDays).toBe(0);
    await service.updateConfig({ retentionDays: 7 });
    await service.updateConfig({ retentionDays: undefined } as Partial<VaultConfig>);
    expect((await service.getConfig()).retentionDays).toBe(7);
    expect(JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')).retentionDays).toBe(7);
    await service.updateConfig({ schedule: { mode: 'weekly', time: '09:30', weekday: 2 } });
    const configPath = join(dataDir, 'config.json');
    expect(JSON.parse(await readFile(configPath, 'utf8')).schedule.time).toBe('09:30');
    expect((await readdir(dataDir)).some((name) => name.endsWith('.tmp'))).toBe(false);

    await writeFile(configPath, '{ broken', 'utf8');
    const restarted = createVaultService({ dataDir, secrets: memorySecrets(), platform: process.platform as 'win32' | 'darwin' });
    expect((await restarted.getConfig()).schedule).toEqual({ mode: 'off' });
    expect((await readdir(dataDir)).some((name) => name.startsWith('config.json.corrupt-'))).toBe(true);
  });

  it.skipIf(!supportedPlatform)('rejects a concurrent operation as busy and aborts the active request', async () => {
    const root = await tempDirectory();
    const secrets = memorySecrets();
    const token = randomBytes(32).toString('base64url');
    await secrets.set('session-token', new TextEncoder().encode(token));
    let blockNetwork = false;
    const store = createVaultService({
      dataDir: join(root, 'data'),
      secrets,
      defaultApiUrl: 'https://api.test',
      platform: process.platform as 'win32' | 'darwin',
      fetch: (input, init) => {
        const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : String(input));
        if (!blockNetwork && url.pathname === '/v1/me') {
          return Promise.resolve(jsonResponse({
            userId: 'fake-user-for-lock-test',
            email: 'lock-test@example.invalid',
            plan: 'pro',
            subscriptionStatus: 'active',
            usage: { bytesUsed: 0, quotaBytes: 1024 },
          }));
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('missing signal'));
            return;
          }
          signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      },
    });
    const keySetup = await store.beginKeySetup();
    await store.confirmRecoveryPhrase(keySetup.recoveryPhrase);
    blockNetwork = true;
    const controller = new AbortController();
    const active = store.plan({ signal: controller.signal });
    await Promise.resolve();
    await expect(store.backup()).rejects.toMatchObject({ code: 'busy' });
    controller.abort();
    await expect(active).rejects.toMatchObject({ code: 'cancelled' });
    expect((await store.getStatus()).running).toBe(null);
  });

  it.skipIf(!supportedPlatform)('does not expose an auth secret in errors or logs', async () => {
    const root = await tempDirectory();
    const password = `${randomBytes(24).toString('base64url')}A1!`;
    const service = createVaultService({
      dataDir: join(root, 'data'),
      secrets: memorySecrets(),
      defaultApiUrl: 'https://api.test',
      platform: process.platform as 'win32' | 'darwin',
      fetch: async () => jsonResponse({ error: { code: 'unauthorized', message: password } }, 401),
    });
    const logged: unknown[][] = [];
    const oldLog = console.log;
    const oldWarn = console.warn;
    const oldError = console.error;
    console.log = (...args: unknown[]) => { logged.push(args); };
    console.warn = (...args: unknown[]) => { logged.push(args); };
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      const failure = await service.signIn({ email: 'test@example.invalid', password }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(VaultServiceError);
      expect(failure).toMatchObject({ code: 'bad_credentials' });
      expect((failure as Error).message.includes(password)).toBe(false);
      expect(JSON.stringify(logged).includes(password)).toBe(false);
    } finally {
      console.log = oldLog;
      console.warn = oldWarn;
      console.error = oldError;
    }
  });
});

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
