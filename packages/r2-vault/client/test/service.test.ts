import { randomBytes, randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommitRequest, Manifest, SubscriptionStatus } from 'r2-vault-contracts';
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
  finalizedKeys: Set<string>;
  resetMonthlySyncs(): void;
  readonly commitCalls: number;
  llmControl: { verdict: 'keep' | 'skip' };
}

interface FakeServerOptions {
  account?: { plan?: unknown; limits?: unknown; billing?: unknown; includeLimits?: boolean; quotaBytes?: number; subscriptionStatus?: SubscriptionStatus };
  llmErrorCode?: 'plan_not_allowed' | 'llm_budget_exceeded';
  enforceMonthlyLimit?: boolean;
}

function createFakeServer(token: string, userId: string, email: string, options: FakeServerOptions = {}): FakeServer {
  const objects = new Map<string, Buffer>();
  const authCalls: string[] = [];
  const llmRequests: unknown[] = [];
  const uploadedKeys = new Set<string>();
  const finalizedKeys = new Set<string>();
  const llmControl = { verdict: 'keep' as 'keep' | 'skip' };
  const adoptions = new Map<number, string>();
  const quotaBytes = options.account?.quotaBytes ?? 1024 * 1024;
  let manifestVersion = 0;
  let syncsUsedThisMonth = 0;
  let deletionEpoch = 0;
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
        subscriptionStatus: options.account?.subscriptionStatus ?? 'active',
        usage: { bytesUsed: [...finalizedKeys].reduce((sum, key) => sum + objects.get(key)!.byteLength, 0), quotaBytes },
      };
      if (options.account?.includeLimits) account.limits = options.account.limits;
      if (options.account?.billing !== undefined) account.billing = options.account.billing;
      if (options.enforceMonthlyLimit) {
        account.limits = { monthlySyncLimit: 1, syncsUsedThisMonth, aiAddon: false, llmEnabled: false };
      }
      return jsonResponse(account);
    }
    if (url.pathname === '/v1/billing/checkout' || url.pathname === '/v1/billing/portal') {
      return jsonResponse({ url: `https://billing.test/${url.pathname.endsWith('portal') ? 'portal' : 'checkout'}` });
    }
    if (url.pathname === '/v1/account' && method === 'DELETE') return new Response(null, { status: 204 });
    if (url.pathname === '/v1/llm/classify') {
      llmRequests.push(parsed);
      if (options.llmErrorCode) return jsonResponse(
        { error: { code: options.llmErrorCode, message: 'plan restriction' } },
        options.llmErrorCode === 'llm_budget_exceeded' ? 429 : 403,
      );
      const request = parsed as { items: Array<{ ext: string; size: number; parentDir: string }> };
      return jsonResponse({ results: request.items.map((_item, index) => ({ index, verdict: llmControl.verdict, confidence: 0.99 })) });
    }
    if (url.pathname === '/v1/storage/download-urls') {
      const request = parsed as { objectKeys: string[] };
      return jsonResponse({
        manifestVersion,
        manifestDeletionEpoch: deletionEpoch,
        serverTime: new Date().toISOString(),
        urls: request.objectKeys.flatMap((key) => objects.has(key)
          ? [{ objectKey: key, url: `${base}${encodeURIComponent(key)}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }]
          : []),
      });
    }
    if (url.pathname === '/v1/storage/upload-urls') {
      if (options.enforceMonthlyLimit && syncsUsedThisMonth >= 1) {
        return jsonResponse({ error: { code: 'sync_limit_exceeded', message: 'sync limit' } }, 403);
      }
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
      const request = parsed as CommitRequest & { deleteBaseVersion?: number; manifest?: { deletionEpoch?: number } };
      let manifest: { status: 'applied' | 'conflict'; version: number } | undefined;
      if (request.deleteBaseVersion === undefined && request.deleted.some((key) => /^[A-Za-z0-9_-]{43}$/.test(key))) {
        return jsonResponse({ error: { code: 'invalid_request', message: 'version object deletion requires a manifest version' } }, 409);
      }
      if (request.deleteBaseVersion !== undefined && request.deleteBaseVersion !== manifestVersion) {
        return jsonResponse({ error: { code: 'invalid_request', message: 'storage state changed during commit' } }, 409);
      }
      if (request.manifest) {
        const { stagingKey, baseVersion } = request.manifest;
        if (adoptions.get(baseVersion + 1) === stagingKey) {
          manifest = { status: 'applied', version: baseVersion + 1 };
        } else if ((request.manifest.deletionEpoch ?? 0) !== deletionEpoch) {
          return jsonResponse({ error: { code: 'invalid_request', message: 'objects were deleted since publication began' } }, 409);
        } else if (baseVersion === manifestVersion && options.enforceMonthlyLimit && syncsUsedThisMonth >= 1) {
          return jsonResponse({ error: { code: 'sync_limit_exceeded', message: 'sync limit' } }, 403);
        } else {
          const staged = objects.get(stagingKey);
          if (!staged) return jsonResponse({ error: { code: 'invalid_request', message: 'missing stage' } }, 400);
          objects.delete(stagingKey);
          const applied = baseVersion === manifestVersion;
          if (applied) {
            objects.set('manifest.enc', staged);
            manifestVersion += 1;
            syncsUsedThisMonth += 1;
            adoptions.set(manifestVersion, stagingKey);
          }
          manifest = { status: applied ? 'applied' : 'conflict', version: manifestVersion };
        }
      }
      const missingObjectKeys = request.uploaded.filter((key) => !objects.has(key));
      for (const key of request.uploaded) if (objects.has(key)) finalizedKeys.add(key);
      if (request.deleteBaseVersion !== undefined && request.deleted.some((key) => finalizedKeys.has(key))) deletionEpoch += 1;
      for (const key of request.deleted) if (finalizedKeys.delete(key)) objects.delete(key);
      const bytesUsed = [...finalizedKeys].reduce((sum, key) => sum + objects.get(key)!.byteLength, 0);
      return jsonResponse({ usage: { bytesUsed, quotaBytes }, manifest, missingObjectKeys });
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
    finalizedKeys,
    resetMonthlySyncs() { syncsUsedThisMonth = 0; },
    get commitCalls() { return commitCalls; },
    llmControl,
  };
}

describe('billing', () => {
  async function billingClient(reply: () => Response) {
    const token = randomBytes(32).toString('base64url');
    const secrets = memorySecrets();
    await secrets.set('session-token', new TextEncoder().encode(token));
    const requests: Array<{ path: string; body: unknown }> = [];
    const redirects: RequestRedirect[] = [];
    const service = createVaultService({
      dataDir: await tempDirectory(), secrets, platform: 'win32', defaultApiUrl: 'https://api.test',
      fetch: async (input, init) => {
        const request = new Request(input, init);
        redirects.push(request.redirect);
        if (request.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 401 });
        if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') {
          return new Response(null, { status: 400 });
        }
        requests.push({ path: new URL(request.url).pathname, body: await request.json() });
        return reply();
      },
    });
    return { service, requests, redirects };
  }

  it('sends the explicit AI choice only to checkout, defaulting to false', async () => {
    const { service, requests } = await billingClient(() => jsonResponse({ url: 'https://billing.test/session' }));
    await service.getBillingUrl('checkout', 'plus', { aiAddon: true });
    await service.getBillingUrl('checkout', 'pro', { aiAddon: false });
    await service.getBillingUrl('checkout', 'ultra');
    await service.getBillingUrl('checkout', 'plus', {});
    await service.getBillingUrl('portal');
    expect(requests).toEqual([
      { path: '/v1/billing/checkout', body: { plan: 'plus', aiAddon: true } },
      { path: '/v1/billing/checkout', body: { plan: 'pro', aiAddon: false } },
      { path: '/v1/billing/checkout', body: { plan: 'ultra', aiAddon: false } },
      { path: '/v1/billing/checkout', body: { plan: 'plus', aiAddon: false } },
      { path: '/v1/billing/portal', body: {} },
    ]);
  });

  it('rejects invalid AI inputs and missing sessions before sending any request', async () => {
    const { service, requests, redirects } = await billingClient(() => jsonResponse({ aiAddon: true }));
    const invalid = { code: 'invalid_input' };
    for (const opts of [true, null, [], new Date(), { aiAddon: 1 }, { aiAddon: 'false' }, { aiAddon: null }, { ai: true }, Object.create({ aiAddon: true })]) {
      await expect(service.getBillingUrl('checkout', 'plus', opts as never)).rejects.toMatchObject(invalid);
    }
    await expect(service.getBillingUrl('checkout', 'free' as never, { aiAddon: true })).rejects.toMatchObject(invalid);
    await expect(service.getBillingUrl('portal', undefined, { aiAddon: true })).rejects.toMatchObject(invalid);
    for (const value of [1, 'false', null, undefined, { enabled: true }]) {
      await expect(service.setAiAddon(value as never)).rejects.toMatchObject(invalid);
    }
    await service.signOut();
    await expect(service.setAiAddon(true)).rejects.toMatchObject({ code: 'not_signed_in' });
    expect(requests).toHaveLength(0);
    expect(redirects).toHaveLength(0);
  });

  it.each([true, false])('posts enabled=%s with authentication and exposes only aiAddon', async (enabled) => {
    const { service, requests } = await billingClient(() => jsonResponse({ aiAddon: enabled, extra: 1 }));
    await expect(service.setAiAddon(enabled)).resolves.toEqual({ aiAddon: enabled });
    expect(requests).toEqual([{ path: '/v1/billing/ai-addon', body: { enabled } }]);
  });

  it.each([
    [401, 'unauthorized', 'not_signed_in'],
    [402, 'subscription_inactive', 'subscription_inactive'],
    [403, 'plan_not_allowed', 'plan_not_allowed'],
    [429, 'rate_limited', 'network'],
    [503, 'internal', 'network'],
    [503, 'billing_unavailable', 'billing_unavailable'],
    [402, 'payment_method_required', 'payment_method_required'],
    [409, 'ai_addon_period_ending', 'ai_addon_period_ending'],
  ] as const)('maps HTTP %i without repeating the subscription change', async (status, code, expected) => {
    const { service, requests } = await billingClient(() => jsonResponse({ error: { code, message: 'request failed' } }, status));
    await expect(service.setAiAddon(true)).rejects.toMatchObject({ code: expected });
    expect(requests).toHaveLength(1);
  });

  it('does not retry a checkout or an AI change when the response is lost', async () => {
    const { service, requests, redirects } = await billingClient(() => { throw new TypeError('response lost'); });
    await expect(service.getBillingUrl('checkout', 'plus', { aiAddon: true })).rejects.toMatchObject({ code: 'network' });
    await expect(service.setAiAddon(false)).rejects.toMatchObject({ code: 'network' });
    expect(requests.map(({ path }) => path)).toEqual(['/v1/billing/checkout', '/v1/billing/ai-addon']);
    expect(redirects).toEqual(['error', 'error']);
  });

  it('reports a network error once if the AI response breaks after headers arrive', async () => {
    const { service, requests } = await billingClient(() => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('connection lost')); },
    })));
    await expect(service.setAiAddon(true)).rejects.toMatchObject({ code: 'network' });
    expect(requests).toHaveLength(1);
  });

  it('rejects malformed successes without retrying or assuming the requested state', async () => {
    for (const body of [{}, { aiAddon: 'false' }, { aiAddon: null }, null]) {
      const { service, requests } = await billingClient(() => jsonResponse(body));
      await expect(service.setAiAddon(true)).rejects.toMatchObject({ code: 'internal' });
      expect(requests).toHaveLength(1);
    }
  });
});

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
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 0, aiAddon: false, llmEnabled: false },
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
      limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 1, aiAddon: false, llmEnabled: false },
    });
  });

  it('reads AI subscription and availability independently and rejects malformed AI flags', async () => {
    const token = randomBytes(32).toString('base64url');
    const secrets = memorySecrets();
    await secrets.set('session-token', new TextEncoder().encode(token));
    const limits: Record<string, unknown> = { monthlySyncLimit: null, syncsUsedThisMonth: 2, llmEnabled: true };
    const account = { plan: 'pro', includeLimits: true, limits };
    const server = createFakeServer(token, randomUUID(), 'account@example.invalid', { account });
    const service = createVaultService({
      dataDir: await tempDirectory(), secrets, platform: 'win32', defaultApiUrl: 'https://api.test', fetch: server.fetch,
    });
    await expect(service.getAccount()).resolves.toMatchObject({ plan: 'pro', limits: { aiAddon: false, llmEnabled: true } });
    account.plan = 'plus';
    limits.aiAddon = true;
    await expect(service.getAccount()).resolves.toMatchObject({ plan: 'plus', limits: { aiAddon: true, llmEnabled: true } });
    for (const invalid of [1, 'true', null]) {
      limits.aiAddon = invalid;
      await expect(service.getAccount()).rejects.toMatchObject({ code: 'internal' });
    }
  });

  it('passes through whether the billing portal is available and rejects a malformed flag', async () => {
    const token = randomBytes(32).toString('base64url');
    const secrets = memorySecrets();
    await secrets.set('session-token', new TextEncoder().encode(token));
    const account: { plan: string; includeLimits: boolean; limits: unknown; billing?: unknown } = {
      plan: 'free', includeLimits: true, limits: { monthlySyncLimit: 1, syncsUsedThisMonth: 0, llmEnabled: false },
    };
    const server = createFakeServer(token, randomUUID(), 'portal@example.invalid', { account });
    const service = createVaultService({
      dataDir: await tempDirectory(), secrets, platform: 'win32', defaultApiUrl: 'https://api.test', fetch: server.fetch,
    });
    const before = await service.getAccount();
    expect(before.billing).toBeUndefined();
    account.billing = { portalAvailable: true };
    await expect(service.getAccount()).resolves.toMatchObject({ plan: 'free', billing: { portalAvailable: true } });
    for (const invalid of [{ portalAvailable: 'yes' }, null, true]) {
      account.billing = invalid;
      await expect(service.getAccount()).rejects.toMatchObject({ code: 'internal' });
    }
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

  it.skipIf(!supportedPlatform)('keeps the Free monthly sync available after an empty first backup', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    await mkdir(scanRoot, { recursive: true });
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'free-first-sync@example.invalid';
    const server = createFakeServer(token, userId, email, {
      account: { plan: 'free' }, enforceMonthlyLimit: true,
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

    await expect(service.backup()).resolves.toMatchObject({ uploaded: 0, failed: [] });
    expect(server.commitCalls).toBe(0);
    await writeFile(join(scanRoot, 'fixture.jpg'), 'local fixture');
    await expect(service.backup()).resolves.toMatchObject({ uploaded: 1, failed: [] });
    expect(server.manifestVersion).toBe(1);
  });

  it.skipIf(!supportedPlatform)('defers a Free manifest upgrade until a changed file uses the monthly sync', async () => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    await mkdir(scanRoot, { recursive: true });
    const fixturePath = join(scanRoot, 'fixture.jpg');
    await writeFile(fixturePath, 'original fixture');
    const email = 'free-manifest-upgrade@example.invalid';
    const server = createFakeServer(randomBytes(32).toString('base64url'), randomBytes(12).toString('hex'), email, {
      account: { plan: 'free' }, enforceMonthlyLimit: true,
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
    await service.signUp({ email, password: randomBytes(18).toString('base64url') });
    const setup = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(setup.recoveryPhrase);
    expect(await service.backup()).toMatchObject({ uploaded: 1, failed: [] });
    const key = vaultCrypto.masterKeyFromPhrase(setup.recoveryPhrase);
    const original = await vaultCrypto.decryptJson<Manifest>(key, server.objects.get('manifest.enc')!);
    const legacy = { ...original, version: 1, pendingDeleted: ['legacy-pending-key'] };
    server.objects.set('manifest.enc', Buffer.from(await vaultCrypto.encryptJson(key, legacy)));
    server.resetMonthlySyncs();

    const commits = server.commitCalls;
    expect(await service.backup()).toMatchObject({ uploaded: 0, failed: [] });
    expect(server.commitCalls).toBe(commits);
    expect(server.manifestVersion).toBe(1);

    await writeFile(fixturePath, 'changed fixture contents');
    expect(await service.backup()).toMatchObject({ uploaded: 1, failed: [] });
    expect(server.manifestVersion).toBe(2);
    const published = await vaultCrypto.decryptJson<Manifest>(key, server.objects.get('manifest.enc')!);
    expect(published.version).toBe(4);
    expect(published.pendingDeleted).toMatchObject([{ key: 'legacy-pending-key', enqueuedAt: published.generatedAt }]);
    expect(Object.values(published.entries)[0]?.objectKey).not.toBe(Object.values(original.entries)[0]?.objectKey);
    await expect(service.backup()).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
  });

  it.skipIf(!supportedPlatform).each([
    { change: 'roots', applied: false },
    { change: 'include/exclude', applied: false },
    { change: 'roots', applied: true },
  ])('resumes the first Free backup after changing $change (already applied: $applied)', async ({ change, applied }) => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    const a = join(scanRoot, 'A');
    const b = join(scanRoot, 'B');
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    await writeFile(join(a, 'a.jpg'), 'contents of A');
    await writeFile(join(b, 'b.jpg'), 'contents of B');

    const email = 'resume-scope@example.invalid';
    const server = createFakeServer(randomBytes(32).toString('base64url'), randomUUID(), email, {
      account: { plan: 'free' }, enforceMonthlyLimit: true,
    });
    const options = {
      dataDir: join(root, 'data'), secrets: memorySecrets(), defaultApiUrl: 'https://api.test',
      homeDir: root, platform: process.platform as 'win32' | 'darwin',
    };
    const controller = new AbortController();
    const first = createVaultService({
      ...options,
      async fetch(input, init) {
        if (new URL(String(input)).pathname === '/v1/storage/commit') {
          const request = JSON.parse(await bodyText(init)) as CommitRequest;
          if (request.manifest) {
            if (applied) await server.fetch(input, init);
            controller.abort();
            throw new Error('Interrupted during manifest commit');
          }
        }
        return server.fetch(input, init);
      },
    });
    await first.updateConfig(change === 'roots' ? { roots: [a] } : {
      roots: [scanRoot], exclude: ['**/*.jpg'], include: ['**/a.jpg'],
    });
    await first.signUp({ email, password: `${randomBytes(24).toString('base64url')}A1!` });
    const { recoveryPhrase } = await first.beginKeySetup();
    await first.confirmRecoveryPhrase(recoveryPhrase);
    await expect(first.backup({ signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' });
    expect(server.finalizedKeys.size).toBe(1);
    const [keyA] = server.finalizedKeys;
    expect(server.manifestVersion).toBe(applied ? 1 : 0);

    const restarted = createVaultService({ ...options, fetch: server.fetch });
    await restarted.updateConfig(change === 'roots' ? { roots: [b] } : { include: ['**/b.jpg'] });
    if (applied) {
      await expect(restarted.backup()).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
    } else {
      await expect(restarted.backup()).resolves.toMatchObject({ uploaded: 2, failed: [] });
    }
    expect(server.manifestVersion).toBe(1);
    expect((await restarted.getAccount()).limits).toMatchObject({ monthlySyncLimit: 1, syncsUsedThisMonth: 1 });
    const destDir = join(root, 'restore');
    await expect(restarted.restore({ destDir })).resolves.toMatchObject({ restored: applied ? 1 : 2, errors: [] });
    const files = await listFiles(destDir);
    const contents = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    expect(contents.sort()).toEqual(applied ? ['contents of A'] : ['contents of A', 'contents of B']);
    expect(server.finalizedKeys.size).toBe(applied ? 1 : 2);
    expect(server.objects.has(keyA!)).toBe(true);
  });

  it.skipIf(!supportedPlatform).each([false, true])('recovers the losing device’s finalized upload after a Free sync race (restart: %s)', async (restart) => {
    const root = await tempDirectory();
    const userId = randomBytes(12).toString('hex');
    const email = 'sync-race@example.invalid';
    const server = createFakeServer(randomBytes(32).toString('base64url'), userId, email, {
      account: { plan: 'free' }, enforceMonthlyLimit: true,
    });
    const identity = { email, password: 'Dummy-pass-123!' };
    const deviceOptions = (name: string, fetch: typeof globalThis.fetch) => ({
      dataDir: join(root, name, 'data'),
      secrets: memorySecrets(), fetch,
      defaultApiUrl: 'https://api.test',
      homeDir: join(root, 'home'),
      platform: process.platform as 'win32' | 'darwin',
    });
    async function configure(service: ReturnType<typeof createVaultService>, name: string) {
      const scanRoot = join(root, name, 'scan');
      await mkdir(scanRoot, { recursive: true });
      await writeFile(join(scanRoot, 'fixture.jpg'), `${name} fixture`);
      await service.updateConfig({ roots: [scanRoot] });
    }
    const winner = createVaultService(deviceOptions('winner', server.fetch));
    await configure(winner, 'winner');
    await winner.signUp(identity);
    const { recoveryPhrase } = await winner.beginKeySetup();
    await winner.confirmRecoveryPhrase(recoveryPhrase);

    let losingKey: string | undefined;
    let winnerKey: string | undefined;
    let limitRejections = 0;
    let manifestReadsAfterLimit = 0;
    let deleteAttempts = 0;
    const loserOptions = deviceOptions('loser', async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/storage/commit') {
        const request = JSON.parse(await bodyText(init)) as CommitRequest & { deleteBaseVersion?: number };
        if (request.uploaded.length && losingKey === undefined) {
          const response = await server.fetch(input, init);
          losingKey = request.uploaded[0]!;
          expect(server.finalizedKeys.has(losingKey)).toBe(true);
          expect((await winner.backup()).uploaded).toBe(1);
          winnerKey = [...server.finalizedKeys].find((key) => key !== losingKey);
          return response;
        }
        if (request.deleted.includes(losingKey ?? '')) deleteAttempts += 1;
      }
      const response = await server.fetch(input, init);
      if (path === '/v1/storage/upload-urls' && response.status === 403) limitRejections += 1;
      if (path === '/v1/storage/download-urls' && limitRejections) manifestReadsAfterLimit += 1;
      return response;
    });
    const loser = createVaultService(loserOptions);
    await configure(loser, 'loser');
    await loser.signIn(identity);
    await loser.restoreKeyFromPhrase(recoveryPhrase);

    await expect(loser.backup()).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
    expect(limitRejections).toBe(1);
    expect(manifestReadsAfterLimit).toBe(1);
    expect(deleteAttempts).toBe(0);
    expect(server.finalizedKeys.has(losingKey!)).toBe(true);
    const next = restart ? createVaultService(loserOptions) : loser;
    if (restart) {
      const progress = vi.fn();
      await expect(next.backup({ onProgress: progress })).rejects.toMatchObject({ code: 'sync_limit_exceeded' });
      expect(progress).not.toHaveBeenCalled();
      expect(manifestReadsAfterLimit).toBe(2);
    }
    expect(server.manifestVersion).toBe(1);
    await expect(winner.restore({ destDir: join(root, 'restore') })).resolves.toMatchObject({ restored: 1, errors: [] });
    server.resetMonthlySyncs();
    await expect(next.backup()).resolves.toMatchObject({ uploaded: 1, failed: [] });
    expect(deleteAttempts).toBe(0);
    expect(server.finalizedKeys).toEqual(new Set([losingKey, winnerKey]));
    expect(server.manifestVersion).toBe(2);
    const recoveredDir = join(root, 'restore-after-rollover');
    await expect(next.restore({ destDir: recoveredDir })).resolves.toMatchObject({ restored: 2, errors: [] });
    const restored = await Promise.all((await listFiles(recoveredDir)).map((file) => readFile(file, 'utf8')));
    expect(restored.sort()).toEqual(['loser fixture', 'winner fixture']);
  });

  it.skipIf(!supportedPlatform).each([['free', 0], [null, 0], ['plus', 1]] as const)(
    'does not classify plan %s with a reported limit of %s as exhausted Free', async (plan, monthlySyncLimit) => {
      const root = await tempDirectory();
      const scanRoot = join(root, 'scan');
      await mkdir(scanRoot);
      const email = 'plan-limit@example.invalid';
      const server = createFakeServer(randomBytes(32).toString('base64url'), randomBytes(12).toString('hex'), email, {
        account: { plan, includeLimits: true, limits: { monthlySyncLimit, syncsUsedThisMonth: monthlySyncLimit, llmEnabled: false } },
      });
      const service = createVaultService({
        dataDir: join(root, 'data'), secrets: memorySecrets(), defaultApiUrl: 'https://api.test',
        platform: process.platform as 'win32' | 'darwin', fetch: server.fetch,
      });
      await service.updateConfig({ roots: [scanRoot] });
      await service.signUp({ email, password: 'Dummy-pass-123!' });
      const { recoveryPhrase } = await service.beginKeySetup();
      await service.confirmRecoveryPhrase(recoveryPhrase);
      await expect(service.backup()).resolves.toMatchObject({ uploaded: 0, failed: [] });
      expect(server.manifestVersion).toBe(0);
    },
  );

  it.skipIf(!supportedPlatform).each(['basic', 'plus', 'pro'] as const)('restores with the legacy %s account response', async (plan) => {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    await mkdir(scanRoot);
    await writeFile(join(scanRoot, 'fixture.jpg'), 'legacy fixture');
    const email = 'legacy@example.invalid';
    const quotaBytes = { basic: 100 * 1024 ** 3, plus: 500 * 1024 ** 3, pro: 2 * 1024 ** 4 }[plan];
    const account = {
      plan: 'plus', quotaBytes, includeLimits: true,
      limits: { monthlySyncLimit: null, syncsUsedThisMonth: 0, llmEnabled: false },
    };
    const server = createFakeServer(randomBytes(32).toString('base64url'), randomBytes(12).toString('hex'), email, { account });
    const service = createVaultService({
      dataDir: join(root, 'data'), secrets: memorySecrets(), defaultApiUrl: 'https://api.test',
      platform: process.platform as 'win32' | 'darwin', fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot] });
    await service.signUp({ email, password: 'Dummy-pass-123!' });
    const { recoveryPhrase } = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(recoveryPhrase);
    await expect(service.backup()).resolves.toMatchObject({ uploaded: 1, failed: [] });

    account.plan = plan;
    account.includeLimits = false;
    const normalized = { basic: 'plus', plus: 'pro', pro: 'ultra' }[plan];
    await expect(service.getAccount()).resolves.toMatchObject({ plan: normalized, legacyPlan: plan, usage: { quotaBytes } });
    const destDir = join(root, 'restore');
    await expect(service.restore({ destDir })).resolves.toMatchObject({ restored: 1, errors: [] });
    const [restored] = await listFiles(destDir);
    expect(await readFile(restored!, 'utf8')).toBe('legacy fixture');
    await expect(service.getBillingUrl('checkout', 'basic' as never)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it.skipIf(!supportedPlatform).each(['disabled', 'past_due', 'plan_not_allowed', 'llm_budget_exceeded'] as const)('%s LLM falls back to review and keeps the file for backup', async (mode) => {
    const root = await tempDirectory();
    const scanRoot = join(process.cwd(), 'test', `llm-fallback-${randomUUID()}`);
    tempDirs.push(scanRoot);
    await mkdir(join(scanRoot, 'unclassified'), { recursive: true });
    await writeFile(join(scanRoot, 'unclassified', 'fixture.blob'), 'unclassified local fixture');
    const token = randomBytes(32).toString('base64url');
    const userId = randomBytes(12).toString('hex');
    const email = 'llm-fallback@example.invalid';
    const llmEnabled = mode !== 'disabled' && mode !== 'past_due';
    const server = createFakeServer(token, userId, email, {
      account: {
        plan: 'plus', includeLimits: true, subscriptionStatus: mode === 'past_due' ? 'past_due' : 'active',
        limits: { monthlySyncLimit: null, syncsUsedThisMonth: 0, aiAddon: mode !== 'disabled', llmEnabled },
      },
      ...(llmEnabled ? { llmErrorCode: mode } : {}),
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

    const plan = await service.plan();
    expect(plan.summary.verdicts.review).toBe(1);
    expect(plan.summary.uploadFiles).toBe(1);
    expect(server.llmRequests).toHaveLength(llmEnabled ? 1 : 0);
    if (mode === 'past_due') {
      await expect(service.getAccount()).resolves.toMatchObject({ limits: { aiAddon: true, llmEnabled: false } });
      return; // 支払い保留中はアップロードできないため、計画だけを確認する。
    }
    const result = await service.backup();

    expect(server.llmRequests).toHaveLength(llmEnabled ? 2 : 0);
    expect(result).toMatchObject({ uploaded: 1, failed: [] });
    expect(server.manifestVersion).toBe(1);
  });

  it.skipIf(!supportedPlatform)('passes an LLM-skipped existing backup to sync and still preserves its current contents', async () => {
    const root = await tempDirectory();
    const scanRoot = join(process.cwd(), 'test', `llm-reskip-${randomUUID()}`);
    tempDirs.push(scanRoot);
    await mkdir(join(scanRoot, 'unclassified'), { recursive: true });
    const filePath = join(scanRoot, 'unclassified', 'fixture.blob');
    await writeFile(filePath, 'original classified fixture');
    const email = 'llm-reskip@example.invalid';
    const server = createFakeServer(randomBytes(32).toString('base64url'), randomBytes(12).toString('hex'), email, {
      account: {
        plan: 'plus', includeLimits: true, subscriptionStatus: 'active',
        limits: { monthlySyncLimit: null, syncsUsedThisMonth: 0, aiAddon: true, llmEnabled: true },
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

    server.llmControl.verdict = 'skip';
    await writeFile(filePath, 'changed after LLM reclassification');
    const result = await service.backup();
    expect(result).toMatchObject({ uploaded: 1, failed: [] });
    const destDir = join(root, 'restore-after-reskip');
    await expect(service.restore({ destDir })).resolves.toMatchObject({ restored: 1, errors: [] });
    const [restored] = await listFiles(destDir);
    expect(await readFile(restored!, 'utf8')).toBe('changed after LLM reclassification');
  });

  it.skipIf(!supportedPlatform)('splits a budget-rejected batch down to one item, then stops asking the LLM across scan batches', async () => {
    const root = await tempDirectory();
    const scanRoot = join(process.cwd(), 'test', `llm-budget-${randomUUID()}`);
    tempDirs.push(scanRoot);
    const count = 129;
    for (let i = 0; i < count; i += 1) {
      const folder = join(scanRoot, `folder-${i}`);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'fixture.blob'), 'unclassified fixture');
    }
    const email = 'llm-budget@example.invalid';
    const server = createFakeServer(randomBytes(32).toString('base64url'), randomBytes(12).toString('hex'), email, {
      account: { includeLimits: true, limits: { monthlySyncLimit: null, syncsUsedThisMonth: 0, llmEnabled: true } },
      llmErrorCode: 'llm_budget_exceeded',
    });
    const service = createVaultService({
      dataDir: join(root, 'data'), secrets: memorySecrets(), defaultApiUrl: 'https://api.test',
      homeDir: join(root, 'home'), platform: process.platform as 'win32' | 'darwin', fetch: server.fetch,
    });
    await service.updateConfig({ roots: [scanRoot] });
    await service.signUp({ email, password: 'Dummy-pass-123!' });
    const { recoveryPhrase } = await service.beginKeySetup();
    await service.confirmRecoveryPhrase(recoveryPhrase);

    const plan = await service.plan();
    expect(plan.summary).toMatchObject({ scannedFiles: count, verdicts: { review: count }, uploadFiles: count });
    // 予算超過で拒否されたバッチは半分ずつ分割して再試行し（100→50→…→1）、
    // 1件でも拒否されたらそれ以降（残りのスキャンバッチ含む）は問い合わせない。
    const sizes = server.llmRequests.map((request) => (request as { items: unknown[] }).items.length);
    expect(sizes).toEqual([100, 50, 25, 13, 7, 4, 2, 1]);
  });

  it.skipIf(!supportedPlatform)('reports protected tombstones below a skipped symlink and detects ordinary disappearances', async () => {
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

      const key = vaultCrypto.masterKeyFromPhrase(setup.recoveryPhrase);
      const manifest = await vaultCrypto.decryptJson<Manifest>(key, server.objects.get('manifest.enc')!);
      const { objectKey, sha256 } = manifest.entries[sourcePath];
      server.objects.set('manifest.enc', Buffer.from(await vaultCrypto.encryptJson(key, {
        ...manifest, entries: {},
        pendingDeleted: [{ key: objectKey, path: sourcePath, sha256, enqueuedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() }],
      })));

      scanMode = 'symlink';
      await expect(service.backup()).resolves.toMatchObject({ failed: [], warnings: ['pending-delete-protected:1'] });
      expect(server.objects.has(objectKey)).toBe(true);

      scanMode = 'empty';
      await expect(service.backup()).resolves.toMatchObject({ failed: [], warnings: [] });
      expect(server.objects.has(objectKey)).toBe(false);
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

describe('response body deadlines', () => {
  afterEach(() => { vi.useRealTimers(); });

  function streamedBody() {
    let onRead!: (stream: ReadableStreamDefaultController<Uint8Array>) => void;
    const reading = new Promise<ReadableStreamDefaultController<Uint8Array>>((resolve) => { onRead = resolve; });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ pull: onRead, cancel }, { highWaterMark: 0 });
    return { stream, reading, cancel };
  }

  async function fixture(wrapFetch: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch) {
    const root = await tempDirectory();
    const scanRoot = join(root, 'scan');
    await mkdir(scanRoot);
    const token = randomBytes(32).toString('base64url');
    const userId = 'fixture-user';
    const server = createFakeServer(token, userId, 'fixture@example.invalid');
    const secrets = memorySecrets();
    await secrets.set('session-token', new TextEncoder().encode(token));
    await secrets.set(`master-key-${userId}`, randomBytes(32));
    const service = createVaultService({
      dataDir: join(root, 'data'), secrets, defaultApiUrl: 'https://api.test', homeDir: root,
      platform: process.platform === 'win32' ? 'win32' : 'darwin', fetch: wrapFetch(server.fetch),
    });
    await service.updateConfig({ roots: [scanRoot], include: ['**/fixture.txt'] });
    return { service, root, scanRoot };
  }

  it.each(['cancelled', 'network'] as const)('releases the backup lock after an idle JSON response (%s)', async (code) => {
    const body = streamedBody();
    let requestSignal: AbortSignal | null | undefined;
    const { service } = await fixture((fetch) => async (input, init) => {
      if (new URL(String(input)).pathname !== '/v1/me') return fetch(input, init);
      requestSignal = init?.signal;
      return new Response(body.stream);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parent = new AbortController();
    const backup = service.backup({ signal: parent.signal });
    const rejected = expect(backup).rejects.toMatchObject({ code });
    await body.reading;
    await expect(service.plan()).rejects.toMatchObject({ code: 'busy' });
    if (code === 'cancelled') parent.abort();
    else await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(requestSignal?.aborted).toBe(true);
    expect(body.cancel).toHaveBeenCalledOnce();
    expect(body.stream.locked).toBe(false);
    expect((await service.getStatus()).running).toBe(null);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refreshes the deadline during a slow JSON response and releases it at EOF', async () => {
    const body = streamedBody();
    let accountJson = '';
    let requestSignal: AbortSignal | null | undefined;
    const { service } = await fixture((fetch) => async (input, init) => {
      const response = await fetch(input, init);
      if (new URL(String(input)).pathname !== '/v1/me') return response;
      accountJson = await response.text();
      requestSignal = init?.signal;
      return new Response(body.stream, { headers: response.headers });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parent = new AbortController();
    const plan = service.plan({ signal: parent.signal });
    const completed = expect(plan).resolves.toMatchObject({ summary: { scannedFiles: 0 } });
    const stream = await body.reading;
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(1);
    const encoder = new TextEncoder();
    for (const part of [accountJson.slice(0, 1), accountJson.slice(1, 2), accountJson.slice(2)]) {
      await vi.advanceTimersByTimeAsync(20_000);
      stream.enqueue(encoder.encode(part));
    }
    stream.close();
    await completed;
    expect(body.stream.locked).toBe(false);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    parent.abort();
    expect(requestSignal?.aborted).toBe(false);
  });

  it.each([204, 401] as const)('cleans up an empty or discarded account response (HTTP %s)', async (status) => {
    const body = streamedBody();
    const { service } = await fixture(() => async () => new Response(status === 204 ? null : body.stream, { status }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parent = new AbortController();
    await expect(service.backup({ signal: parent.signal })).rejects.toMatchObject({
      code: status === 204 ? 'internal' : 'not_signed_in',
    });
    expect(body.cancel).toHaveBeenCalledTimes(status === 204 ? 0 : 1);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the deadline when the underlying body errors', async () => {
    const body = streamedBody();
    const { service } = await fixture(() => async () => new Response(body.stream));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parent = new AbortController();
    const rejected = expect(service.backup({ signal: parent.signal })).rejects.toMatchObject({ code: 'network' });
    const stream = await body.reading;
    stream.error(new TypeError('Broken stream'));
    await rejected;
    expect(body.stream.locked).toBe(false);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards unused PUT bodies and cancels a stalled encrypted download', async () => {
    const body = streamedBody();
    const cancelPut = vi.fn();
    const { service, root, scanRoot } = await fixture((fetch) => async (input, init) => {
      const url = new URL(String(input));
      if (url.origin === 'https://storage.test') {
        if (init?.method === 'PUT') {
          const response = await fetch(input, init);
          return new Response(new ReadableStream<Uint8Array>({ cancel: cancelPut }), {
            status: response.status, headers: response.headers,
          });
        }
        if (url.pathname !== '/manifest.enc') return new Response(body.stream);
      }
      return fetch(input, init);
    });
    await writeFile(join(scanRoot, 'fixture.txt'), 'backup fixture');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await expect(service.backup()).resolves.toMatchObject({ uploaded: 1, failed: [] });
    expect(cancelPut).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    const parent = new AbortController();
    const destination = join(root, 'restore');
    const restore = service.restore({ destDir: destination }, { signal: parent.signal });
    const rejected = expect(restore).rejects.toMatchObject({ code: 'cancelled' });
    await body.reading;
    parent.abort();
    await rejected;
    expect(body.cancel).toHaveBeenCalledOnce();
    expect(await listFiles(destination)).toEqual([]);
    expect((await service.getStatus()).running).toBe(null);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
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
