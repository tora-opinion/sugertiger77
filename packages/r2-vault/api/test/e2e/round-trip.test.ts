import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_ADDON_MONTHLY_BUDGET_MICROUSD,
  MANIFEST_OBJECT_KEY,
  type Classification,
  type FileEntry,
  type Platform,
} from 'r2-vault-contracts';
import { createClassifier, scan } from '../../../core/src/classify/index.js';
import { vaultCrypto } from '../../../core/src/crypto/index.js';
import { createApiClient, createSyncEngine } from '../../../core/src/sync/index.js';
import { createSubscriptionStore } from '../../src/auth/index.js';
import {
  activateSubscription,
  apiJson,
  makeRouterHarness,
  recordArray,
  recordObject,
  recordString,
  registerAndLogin,
  responseRecord,
  signedUrlFetch,
  withFakeServerTime,
  type RouterHarness,
} from './helpers.js';

const stripeState = vi.hoisted(() => ({
  calls: [] as string[],
  apiVersions: [] as Array<string | undefined>,
  liveAfterCancel: false,
}));

vi.mock('stripe', () => ({
  default: class FakeStripe {
    static createFetchHttpClient(): object { return {}; }
    static createSubtleCryptoProvider(): object { return {}; }

    readonly checkout = { sessions: {
      list: async () => {
        stripeState.calls.push('list-checkout');
        return { data: [{ id: 'cs_e2e_fake', customer: 'cus_e2e_fake', status: 'open' }], has_more: false };
      },
      expire: async (id: string) => { stripeState.calls.push(`expire:${id}`); },
    } };

    readonly invoices = {
      listLineItems: async () => ({ data: [], has_more: false }),
    };

    readonly subscriptions = {
      retrieve: async (id: string) => {
        stripeState.calls.push(`retrieve:${id}`);
        return { id, customer: 'cus_e2e_fake', status: 'active' };
      },
      cancel: async (id: string) => {
        stripeState.calls.push(`cancel:${id}`);
        return { id, status: 'canceled' };
      },
      list: async () => {
        stripeState.calls.push('list');
        return {
          data: stripeState.liveAfterCancel ? [{ id: 'sub_e2e_fake', customer: 'cus_e2e_fake', status: 'active' }] : [],
          has_more: false,
        };
      },
    };

    constructor(_secret: string, options: { apiVersion?: string }) {
      stripeState.apiVersions.push(options.apiVersion);
    }
  },
}));

const platform: Platform = process.platform === 'darwin' ? 'darwin' : 'win32';
const fixedTime = new Date('2026-01-02T03:04:05.000Z');
const API_BASE = 'https://api.example.test';
const classifierFixtureUser = 'r2-vault-fixture-user';

beforeEach(() => {
  stripeState.calls.length = 0;
  stripeState.apiVersions.length = 0;
  stripeState.liveAfterCancel = false;
  vi.stubGlobal('fetch', async () => {
    throw new Error('unexpected outbound network request in r2-vault E2E test');
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function pathLeaf(value: string): string {
  return value.replace(/\\/g, '/').split('/').at(-1) ?? value;
}

async function makeTempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'r2-vault-e2e-'));
}

async function writeFixture(root: string, relativePath: string, contents: Uint8Array | string): Promise<FileEntry> {
  const filePath = path.join(root, ...relativePath.split('/'));
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
  const info = await stat(filePath);
  return { path: filePath, size: info.size, mtimeMs: info.mtimeMs, isSymlink: false };
}

async function scanEntries(root: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  for await (const entry of scan([root], { platform })) entries.push(entry);
  return entries;
}

async function classifyScannedEntries(classifier: ReturnType<typeof createClassifier>, root: string, entries: FileEntry[]): Promise<Classification[]> {
  // Give the classifier an ordinary project path while the sync reads real files under tmpdir().
  const project = path.join(path.parse(root).root, 'Users', classifierFixtureUser, 'workspace');
  const classified = await classifier.classify(entries.map((entry) => ({ ...entry, path: path.join(project, path.relative(root, entry.path)) })));
  return classified.map((classification, index) => ({ ...classification, path: entries[index]!.path }));
}

function toCandidates(entries: FileEntry[], verdict: 'keep' | 'review' = 'keep'):
  Array<{ entry: FileEntry; classification: Classification }> {
  return entries.map((entry) => ({
    entry,
    classification: {
      path: entry.path,
      verdict,
      reason: verdict === 'review' ? 'low-confidence' : 'personal-file',
      detail: 'E2E fixture',
      confidence: verdict === 'review' ? 0.25 : 1,
      sensitive: false,
    },
  }));
}

function makeApi(
  harness: RouterHarness,
  token: string,
  homeDir = 'C:\\Users\\Alice',
  now: () => Date = () => fixedTime,
): ReturnType<typeof createApiClient> {
  return createApiClient({
    baseUrl: API_BASE,
    token,
    homeDir,
    fetch: withFakeServerTime(harness.apiFetch, now),
    sleep: async () => undefined,
  });
}

function makeEngine(
  harness: RouterHarness,
  token: string,
  key: Uint8Array,
  options: { now?: () => Date; graceDays?: number; multipart?: boolean } = {},
): ReturnType<typeof createSyncEngine> {
  const now = options.now ?? (() => fixedTime);
  return createSyncEngine({
    api: makeApi(harness, token, undefined, now),
    crypto: vaultCrypto,
    key,
    fetch: signedUrlFetch(harness),
    now,
    monotonicNow: () => 0,
    graceDays: options.graceDays,
    ...(options.multipart ? {
      multipartThresholdBytes: 1,
      multipartConcurrency: 2,
      multipartSleep: async () => undefined,
    } : {}),
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeMultipartFixture(): Uint8Array {
  const contents = new Uint8Array(64 * 1024 ** 2);
  for (let offset = 0; offset < contents.byteLength; offset += 4093) {
    contents[offset] = ((offset * 31 + 17) % 255) + 1;
  }
  return contents;
}

function restorePath(destDir: string, sourcePath: string): string {
  let relative = sourcePath.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(relative);
  if (drive) relative = `${drive[1]}/${relative.slice(drive[0].length)}`;
  relative = relative.replace(/^\/+/, '');
  return path.resolve(destDir, ...relative.split('/'));
}

function r2KeysForUser(harness: RouterHarness, userId: string): string[] {
  const prefix = `u/${userId}/`;
  return [...harness.bucket.objects.keys()].filter((key) => key.startsWith(prefix));
}

function assertNoPlaintextObjectMetadata(harness: RouterHarness, userId: string, forbidden: string[]): void {
  const prefix = `u/${userId}/`;
  const keys = r2KeysForUser(harness, userId);
  expect(keys.length).toBeGreaterThan(0);
  for (const fullKey of keys) {
    expect(fullKey.startsWith(prefix)).toBe(true);
    const objectKey = fullKey.slice(prefix.length);
    if (objectKey.startsWith('manifest-')) {
      expect(objectKey).toMatch(/^manifest-[A-Za-z0-9_-]+\.enc$/);
    } else {
      expect(objectKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    for (const name of forbidden) expect(fullKey).not.toContain(name);
    const bytes = harness.objectBytes.get(fullKey);
    expect(bytes).toBeDefined();
    const encoded = Buffer.from(bytes!).toString('latin1');
    for (const name of forbidden) expect(encoded).not.toContain(name);
  }
}

async function uploadR2Url(harness: RouterHarness, url: string, bytes: Uint8Array): Promise<Response> {
  return harness.signedFetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.byteLength) },
    body: Buffer.from(bytes) as unknown as BodyInit,
  });
}

describe('real router + core end-to-end round trips', () => {
  it('registers and logs in, scans/classifies/syncs encrypted files, then restores on a re-derived device key', async () => {
    const harness = makeRouterHarness();
    const account = await registerAndLogin(harness, 'roundtrip@e2e.invalid');
    await activateSubscription(harness, account.userId);
    const phrase = vaultCrypto.generateRecoveryPhrase();
    expect(vaultCrypto.isValidRecoveryPhrase(phrase)).toBe(true);
    const firstDeviceKey = vaultCrypto.masterKeyFromPhrase(phrase);
    const tempRoot = await makeTempRoot();
    const source = path.join(tempRoot, 'source');
    const destination = path.join(tempRoot, 'second-device-empty');
    const photoBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0x00, 0x15, 0x77, 0x42, 0xc0, 0xff, 0xd9]);
    const originalEntries = new Map<string, FileEntry>();
    try {
      await writeFixture(source, 'Camera/trip-photo.jpg', photoBytes);
      await writeFixture(source, 'Notes/meeting-notes.txt', 'ordinary text fixture\n');
      await writeFixture(source, 'Config/.env.local', 'E2E_ONLY_VALUE=fixture-data\n');
      await writeFixture(source, 'node_modules/example/index.js', 'ignored dependency fixture\n');
      await writeFixture(source, 'Archive/unknown.zxq', 'unknown extension fixture\n');

      const entries = await scanEntries(source);
      expect(entries.map((entry) => pathLeaf(entry.path))).not.toContain('index.js');
      expect(entries).toHaveLength(4);
      const classifier = createClassifier({ platform, homeDir: path.join(tempRoot, 'unrelated-home') });
      const classifications = await classifyScannedEntries(classifier, source, entries);
      const byPath = new Map(classifications.map((classification) => [pathLeaf(classification.path), classification]));
      expect(byPath.get('trip-photo.jpg')?.verdict).toBe('keep');
      expect(byPath.get('meeting-notes.txt')?.verdict).toBe('review');
      expect(byPath.get('.env.local')).toMatchObject({ verdict: 'keep', reason: 'secret', sensitive: true });
      expect(byPath.get('unknown.zxq')?.verdict).toBe('review');

      for (const entry of entries) originalEntries.set(entry.path, entry);
      const sync = createSyncEngine({
        api: makeApi(harness, account.token),
        crypto: vaultCrypto,
        key: firstDeviceKey,
        fetch: signedUrlFetch(harness),
        now: () => fixedTime,
      });
      const result = await sync.run(entries.map((entry) => ({
        entry,
        classification: classifications.find((classification) => classification.path === entry.path)!,
      })));
      expect(result.failed).toEqual([]);
      expect(result.uploaded).toBe(4);
      expect(Object.keys(result.manifest.entries)).toHaveLength(4);

      const forbidden = [
        ...entries.flatMap((entry) => [pathLeaf(entry.path), entry.path]),
        Buffer.from(photoBytes).toString('latin1'),
        'ordinary text fixture',
        'E2E_ONLY_VALUE=fixture-data',
        'ignored dependency fixture',
        'unknown extension fixture',
      ];
      assertNoPlaintextObjectMetadata(harness, account.userId, forbidden);

      const secondDeviceKey = vaultCrypto.masterKeyFromPhrase(phrase);
      expect(Buffer.from(secondDeviceKey).equals(Buffer.from(firstDeviceKey))).toBe(true);
      const secondDevice = createSyncEngine({
        api: makeApi(harness, account.token),
        crypto: vaultCrypto,
        key: secondDeviceKey,
        fetch: signedUrlFetch(harness),
        now: () => fixedTime,
      });
      await mkdir(destination, { recursive: true });
      expect(await readdir(destination)).toEqual([]);
      const restored = await secondDevice.restore(destination);
      expect(restored).toEqual({ restored: 4 });
      for (const [sourcePath] of originalEntries) {
        const sourceBytes = await readFile(sourcePath);
        const restoredBytes = await readFile(restorePath(destination, sourcePath));
        expect(sha256(restoredBytes)).toBe(sha256(sourceBytes));
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('uploads no objects for an unchanged sync, uploads one changed file, and deletes only after grace expires', async () => {
    const harness = makeRouterHarness();
    const account = await registerAndLogin(harness, 'differential@e2e.invalid');
    await activateSubscription(harness, account.userId);
    const key = vaultCrypto.masterKeyFromPhrase(vaultCrypto.generateRecoveryPhrase());
    let currentTime = new Date(fixedTime);
    const tempRoot = await makeTempRoot();
    const source = path.join(tempRoot, 'source');
    try {
      await writeFixture(source, 'one.txt', 'file one fixture');
      await writeFixture(source, 'two.bin', Uint8Array.from([1, 2, 3, 4, 5]));
      const firstEntries = await scanEntries(source);
      const engine = makeEngine(harness, account.token, key, {
        now: () => new Date(currentTime),
        graceDays: 1,
      });
      const first = await engine.run(toCandidates(firstEntries));
      expect(first.failed).toEqual([]);
      expect(first.uploaded).toBe(2);
      const prefix = `u/${account.userId}/`;
      const pathForTwo = firstEntries.find((entry) => pathLeaf(entry.path) === 'two.bin')!.path;
      const twoObjectKey = first.manifest.entries[pathForTwo]!.objectKey;
      const twoR2Key = `${prefix}${twoObjectKey}`;
      expect(harness.objectBytes.has(twoR2Key)).toBe(true);
      const writesAfterFirst = harness.putKeys.length;

      const unchanged = await engine.run(toCandidates(firstEntries));
      expect(unchanged.uploaded).toBe(0);
      expect(unchanged.failed).toEqual([]);
      expect(harness.putKeys).toHaveLength(writesAfterFirst);

      await writeFixture(source, 'one.txt', 'file one changed with a longer deterministic fixture');
      const changedEntries = await scanEntries(source);
      const changed = await engine.run(toCandidates(changedEntries));
      expect(changed.uploaded).toBe(1);
      expect(changed.failed).toEqual([]);
      const changedDataWrites = harness.putKeys.slice(writesAfterFirst).filter((r2Key) => !r2Key.includes('/manifest-'));
      expect(changedDataWrites).toHaveLength(1);
      expect(changedDataWrites[0]).toBe(`${prefix}${changed.manifest.entries[changedEntries.find((entry) => pathLeaf(entry.path) === 'one.txt')!.path]!.objectKey}`);

      const twoPath = changedEntries.find((entry) => pathLeaf(entry.path) === 'two.bin')!.path;
      await rm(path.join(source, 'two.bin'));
      const afterDeleteEntries = await scanEntries(source);
      const graceRun = await engine.run(toCandidates(afterDeleteEntries));
      expect(graceRun.manifest.entries[twoPath]?.missingSince).toBe(currentTime.toISOString());
      expect(harness.objectBytes.has(twoR2Key)).toBe(true);

      currentTime = new Date(currentTime.getTime() + 24 * 60 * 60 * 1000 + 1);
      const expired = await engine.run(toCandidates(afterDeleteEntries));
      expect(expired.manifest.entries[twoPath]).toBeUndefined();
      // The expired entry becomes a tombstone; its object outlives the 7-day rescue window.
      expect(expired.manifest.pendingDeleted?.map(({ key }) => key)).toContain(twoObjectKey);
      expect(harness.objectBytes.has(twoR2Key)).toBe(true);

      currentTime = new Date(currentTime.getTime() + 7 * 24 * 60 * 60 * 1000 + 1);
      const reclaimed = await engine.run(toCandidates(afterDeleteEntries), undefined, {
        scope: { scannedRoots: [source], unreadable: [] },
      });
      expect(reclaimed.failed).toEqual([]);
      expect(harness.objectBytes.has(twoR2Key)).toBe(false);
      expect(harness.bucket.objects.has(twoR2Key)).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('redacts LLM metadata and keeps/syncs unknown files when the upstream fails', async () => {
    const harness = makeRouterHarness();
    const account = await registerAndLogin(harness, 'llm@e2e.invalid');
    await createSubscriptionStore(harness.env).update(account.userId, { plan: 'pro', status: 'active', aiAddon: true });
    // The add-on flag alone is not enough: the budget only exists inside a paid-up billing
    // period, so grant one explicitly the way a real Stripe-confirmed add-on purchase would.
    const futurePeriodEnd = '2099-01-15T00:00:00.000Z';
    const budgetedUser = harness.db.users.get(account.userId)!;
    budgetedUser.current_period_end = futurePeriodEnd;
    budgetedUser.ai_budget_period_end = futurePeriodEnd;
    budgetedUser.ai_budget_granted_microusd = AI_ADDON_MONTHLY_BUDGET_MICROUSD;
    const openAiRequests: Array<{ url: string; body: string }> = [];
    const fakeOpenAi: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      openAiRequests.push({ url: request.url, body: await request.text() });
      return new Response('temporary upstream failure', { status: 503 });
    };
    vi.stubGlobal('fetch', fakeOpenAi);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tempRoot = await makeTempRoot();
    const source = path.join(tempRoot, 'source');
    const api = makeApi(harness, account.token, 'C:\\Users\\Alice');
    try {
      const classifier = createClassifier({ platform, homeDir: 'C:\\Users\\Alice', llm: api });
      const synthetic: FileEntry = {
        path: 'C:\\Users\\Alice\\Projects\\analysis-private-report.zxq',
        size: 23,
        mtimeMs: 1,
        isSymlink: false,
      };
      const syntheticResult = await classifier.classify([synthetic]);
      expect(syntheticResult[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });

      const actual = await writeFixture(source, 'Project/analysis-private-report.zxq', 'PRIVATE_CONTENT_FIXTURE');
      const actualEntries = await scanEntries(source);
      const classifications = await classifyScannedEntries(classifier, source, actualEntries);
      expect(classifications[0]).toMatchObject({ verdict: 'review', reason: 'low-confidence' });
      expect(openAiRequests).toHaveLength(2);
      for (const call of openAiRequests) {
        expect(call.url).toBe('https://api.openai.com/v1/responses');
        expect(call.body).not.toContain('Alice');
        expect(call.body).not.toContain('analysis-private-report.zxq');
        expect(call.body).not.toContain('PRIVATE_CONTENT_FIXTURE');
      }
      const firstBody: unknown = JSON.parse(openAiRequests[0]!.body);
      const firstRecord = recordObject(firstBody, 'OpenAI request');
      const projected = JSON.parse(recordString(firstRecord, 'input')) as unknown;
      const projectedRecord = recordObject(projected, 'projected LLM input');
      const items = recordArray(projectedRecord, 'items');
      expect(items[0]).toMatchObject({ ext: '.zxq', size: 23, parentDir: '~/Projects' });

      const secondRecord = recordObject(JSON.parse(openAiRequests[1]!.body) as unknown, 'second OpenAI request');
      const secondProjected = recordObject(JSON.parse(recordString(secondRecord, 'input')) as unknown, 'second projected LLM input');
      const secondItems = recordArray(secondProjected, 'items');
      const actualParentDir = recordString(recordObject(secondItems[0], 'actual LLM item'), 'parentDir');
      // 分類用のパスはホーム(偽のAlice)の外。ドライブ文字・ルート・別ユーザー名を除いて送られる。
      expect(actualParentDir).not.toMatch(/^([A-Za-z]:|[\\/])/);
      expect(actualParentDir).not.toContain('\\');
      expect(actualParentDir.endsWith('Project')).toBe(true);
      expect(actualParentDir).not.toContain(classifierFixtureUser);
      expect(openAiRequests[1]!.body).not.toContain(classifierFixtureUser);

      const engine = createSyncEngine({
        api,
        crypto: vaultCrypto,
        key: vaultCrypto.masterKeyFromPhrase(vaultCrypto.generateRecoveryPhrase()),
        fetch: signedUrlFetch(harness),
        now: () => fixedTime,
      });
      const syncResult = await engine.run(actualEntries.map((entry, index) => ({ entry, classification: classifications[index]! })));
      expect(syncResult.failed).toEqual([]);
      expect(syncResult.uploaded).toBe(1);
      expect(syncResult.manifest.entries[actual.path]).toBeDefined();
    } finally {
      warning.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('uploads and restores multipart ciphertext, and aborts a failed part upload without committing an object', async () => {
    const harness = makeRouterHarness();
    const account = await registerAndLogin(harness, 'multipart@e2e.invalid');
    await activateSubscription(harness, account.userId);
    const tempRoot = await makeTempRoot();
    const source = path.join(tempRoot, 'source');
    const destination = path.join(tempRoot, 'restored');
    try {
      const original = makeMultipartFixture();
      const firstEntry = await writeFixture(source, 'payload.bin', original);
      const phrase = vaultCrypto.generateRecoveryPhrase();
      const key = vaultCrypto.masterKeyFromPhrase(phrase);
      const engine = makeEngine(
        harness,
        account.token,
        key,
        { multipart: true },
      );
      const result = await engine.run(toCandidates([firstEntry]));
      expect(result.failed).toEqual([]);
      expect(result.uploaded).toBe(1);
      const objectKey = result.manifest.entries[firstEntry.path]!.objectKey;
      const r2Key = `u/${account.userId}/${objectKey}`;
      const encrypted = harness.objectBytes.get(r2Key);
      expect(encrypted).toBeDefined();
      expect(encrypted!.byteLength).toBeGreaterThan(64 * 1024 ** 2);
      expect([...harness.bucket.completedUploadIds]).toHaveLength(1);
      const restored = await engine.restore(destination);
      expect(restored).toEqual({ restored: 1 });
      const restoredBytes = await readFile(restorePath(destination, firstEntry.path));
      expect(sha256(restoredBytes)).toBe(sha256(original));
      expect(Buffer.from(restoredBytes).equals(Buffer.from(original))).toBe(true);
      expect(harness.completedMultipartPartCounts).toHaveLength(1);
      expect(harness.completedMultipartPartCounts[0]).toBeGreaterThan(1);
      expect(harness.completedMultipartPartCounts[0]).toBe(2);

      original.fill(0);
      const failedEntry = await writeFixture(source, 'will-abort.bin', makeMultipartFixture());
      harness.failPartPuts = 100;
      const failed = await engine.run(toCandidates([firstEntry, failedEntry]));
      expect(failed.uploaded).toBe(0);
      expect(failed.failed.some((item) => item.path === failedEntry.path)).toBe(true);
      expect(harness.bucket.abortedUploadIds).toHaveLength(1);
      const failedR2Key = `u/${account.userId}/${vaultCrypto.objectKeyForPath(key, failedEntry.path)}`;
      expect(harness.bucket.objects.has(failedR2Key)).toBe(false);
      expect(harness.objectBytes.has(failedR2Key)).toBe(false);
      const abortedIds = new Set(harness.bucket.abortedUploadIds);
      for (const uploadId of abortedIds) {
        expect(harness.db.multipartUploads.get(uploadId)?.status).toBe('aborted');
      }
      expect(harness.bucket.completedUploadIds).toHaveLength(1);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);

  it('merges concurrent manifest edits from two devices that began at one version', async () => {
    const harness = makeRouterHarness();
    const account = await registerAndLogin(harness, 'two-devices@e2e.invalid');
    await activateSubscription(harness, account.userId);
    const phrase = vaultCrypto.generateRecoveryPhrase();
    const keyA = vaultCrypto.masterKeyFromPhrase(phrase);
    const keyB = vaultCrypto.masterKeyFromPhrase(phrase);
    const tempRoot = await makeTempRoot();
    const sharedRoot = path.join(tempRoot, 'shared');
    const deviceARoot = path.join(tempRoot, 'device-a');
    const deviceBRoot = path.join(tempRoot, 'device-b');
    try {
      const shared = await writeFixture(sharedRoot, 'shared.txt', 'shared fixture');
      const seedEngine = makeEngine(harness, account.token, keyA);
      const seeded = await seedEngine.run(toCandidates([shared]));
      expect(seeded.failed).toEqual([]);

      const addedA = await writeFixture(deviceARoot, 'from-a.txt', 'device A fixture');
      const addedB = await writeFixture(deviceBRoot, 'from-b.txt', 'device B fixture');
      const candidatesA = toCandidates([shared, addedA]);
      const candidatesB = toCandidates([shared, addedB]);
      harness.barrierNextManifestReads(2);
      const [resultA, resultB] = await Promise.all([
        makeEngine(harness, account.token, keyA).run(candidatesA),
        makeEngine(harness, account.token, keyB).run(candidatesB),
      ]);
      expect(resultA.failed).toEqual([]);
      expect(resultB.failed).toEqual([]);
      expect(harness.manifestVersionsRead.slice(0, 2)).toEqual([1, 1]);

      const expectedPaths = [shared.path, addedA.path, addedB.path].sort();
      const merged = [resultA, resultB].find((result) => Object.keys(result.manifest.entries).length === 3);
      expect(merged).toBeDefined();
      expect(Object.keys(merged!.manifest.entries).sort()).toEqual(expectedPaths);

      const manifestDownload = await apiJson(harness, account.token, '/v1/storage/download-urls', { objectKeys: [MANIFEST_OBJECT_KEY] });
      expect(manifestDownload.status).toBe(200);
      const manifestDownloadItems = recordArray(await responseRecord(manifestDownload), 'urls');
      const manifestUrl = recordString(recordObject(manifestDownloadItems[0], 'manifest download item'), 'url');
      const manifestResponse = await harness.signedFetch(manifestUrl, { method: 'GET' });
      expect(manifestResponse.status).toBe(200);
      const encryptedManifest = new Uint8Array(await manifestResponse.arrayBuffer());
      const remoteManifest = recordObject(await vaultCrypto.decryptJson<unknown>(keyA, encryptedManifest), 'remote manifest');
      const remoteEntries = recordObject(remoteManifest.entries, 'remote manifest entries');
      expect(Object.keys(remoteEntries).sort()).toEqual(expectedPaths);

      for (const entry of [shared, addedA, addedB]) {
        const objectKey = merged!.manifest.entries[entry.path]!.objectKey;
        expect(harness.objectBytes.has(`u/${account.userId}/${objectKey}`)).toBe(true);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('rejects quota overflow at commit, blocks inactive uploads, and removes account objects and manifest state', async () => {
    const harness = makeRouterHarness();
    const account = await registerAndLogin(harness, 'quota-delete@e2e.invalid');
    await activateSubscription(harness, account.userId);
    const quota = 100 * 1024 ** 3;
    const user = harness.db.users.get(account.userId);
    if (!user) throw new Error('registered user is missing from fake D1');
    user.bytes_used = quota - 8;
    const objectKey = 'quota_fixture_object_001';
    const uploadUrls = await apiJson(harness, account.token, '/v1/storage/upload-urls', {
      objects: [{ objectKey, size: 8 }],
    });
    expect(uploadUrls.status).toBe(200);
    const uploadBody = await responseRecord(uploadUrls);
    const uploadItems = recordArray(uploadBody, 'urls');
    const uploadItem = recordObject(uploadItems[0], 'upload URL item');
    const signedPut = recordString(uploadItem, 'url');
    const uploaded = await uploadR2Url(harness, signedPut, new Uint8Array([1, 3, 5, 7, 9, 11, 13, 15]));
    expect(uploaded.status).toBe(200);

    // Simulate a concurrent usage change after URL reservation and before commit.
    user.bytes_used = quota - 1;
    const commit = await apiJson(harness, account.token, '/v1/storage/commit', { uploaded: [objectKey], deleted: [] });
    expect(commit.status).toBe(413);
    const commitBody = await responseRecord(commit);
    expect(recordObject(commitBody.error, 'quota error')).toMatchObject({ code: 'quota_exceeded' });
    expect(recordArray(commitBody, 'rejectedObjectKeys')).toEqual([objectKey]);
    expect(harness.objectBytes.has(`u/${account.userId}/${objectKey}`)).toBe(false);

    await createSubscriptionStoreForTest(harness, account.userId, 'canceled');
    const inactive = await apiJson(harness, account.token, '/v1/storage/upload-urls', {
      objects: [{ objectKey: 'inactive_upload_fixture', size: 1 }],
    });
    expect(inactive.status).toBe(402);
    expect(recordObject((await responseRecord(inactive)).error, 'inactive error')).toMatchObject({ code: 'subscription_inactive' });

    await createSubscriptionStoreForTest(harness, account.userId, 'active');
    user.bytes_used = 0;
    user.stripe_customer_id = 'cus_e2e_fake';
    user.stripe_subscription_id = 'sub_e2e_fake';
    const tempRoot = await makeTempRoot();
    try {
      const file = await writeFixture(tempRoot, 'account-data.txt', 'delete account fixture');
      const sync = makeEngine(harness, account.token, vaultCrypto.masterKeyFromPhrase(vaultCrypto.generateRecoveryPhrase()));
      const result = await sync.run(toCandidates([file]));
      expect(result.failed).toEqual([]);
      expect(harness.bucket.objects.has(`u/${account.userId}/${result.manifest.entries[file.path]!.objectKey}`)).toBe(true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }

    expect(harness.storageManifestStates.has(account.userId)).toBe(true);
    const deletion = await harness.routerFetch(`${API_BASE}/v1/account`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${account.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'e2e-fixture-password-only' }),
    });
    expect(deletion.status).toBe(204);
    expect(r2KeysForUser(harness, account.userId)).toEqual([]);
    expect(harness.storageManifestStates.has(account.userId)).toBe(false);
    expect(stripeState.apiVersions).toEqual(['2026-11-18.endive']);
    expect(stripeState.calls).toEqual([
      'list-checkout', 'expire:cs_e2e_fake', 'retrieve:sub_e2e_fake', 'cancel:sub_e2e_fake', 'list', 'list',
    ]);
  });

  it('preserves account data when Stripe still reports a live subscription', async () => {
    const harness = makeRouterHarness();
    const account = await registerAndLogin(harness, 'live-subscription@e2e.invalid');
    const user = harness.db.users.get(account.userId)!;
    user.stripe_customer_id = 'cus_e2e_fake';
    user.stripe_subscription_id = 'sub_e2e_fake';
    stripeState.liveAfterCancel = true;
    const object = `u/${account.userId}/data.enc`;
    harness.bucket.objects.set(object, { size: 4 });

    const deletion = await harness.routerFetch(`${API_BASE}/v1/account`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${account.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'e2e-fixture-password-only' }),
    });
    expect(deletion.status).toBe(502);
    expect(harness.db.users.get(account.userId)?.deletion_started_at).toEqual(expect.any(String));
    expect(harness.bucket.objects.has(object)).toBe(true);
    expect(harness.bucket.deletes).toEqual([]);
  });

  it('keeps object keys and multipart upload IDs scoped to their registering tenant', async () => {
    const harness = makeRouterHarness();
    const accountA = await registerAndLogin(harness, 'tenant-a@e2e.invalid');
    const accountB = await registerAndLogin(harness, 'tenant-b@e2e.invalid');
    await activateSubscription(harness, accountA.userId);
    await activateSubscription(harness, accountB.userId);

    const key = 'tenant_fixture_object_001';
    const bUploadUrls = await apiJson(harness, accountB.token, '/v1/storage/upload-urls', {
      objects: [{ objectKey: key, size: 4 }],
    });
    expect(bUploadUrls.status).toBe(200);
    const bUrlItem = recordObject(recordArray(await responseRecord(bUploadUrls), 'urls')[0], 'tenant B URL');
    const bPut = await uploadR2Url(harness, recordString(bUrlItem, 'url'), new Uint8Array([4, 3, 2, 1]));
    expect(bPut.status).toBe(200);
    const bR2Key = `u/${accountB.userId}/${key}`;
    expect(harness.objectBytes.has(bR2Key)).toBe(true);

    const aDownload = await apiJson(harness, accountA.token, '/v1/storage/download-urls', { objectKeys: [key] });
    expect(aDownload.status).toBe(200);
    const aDownloadItems = recordArray(await responseRecord(aDownload), 'urls');
    const aUrl = recordString(recordObject(aDownloadItems[0], 'tenant A download item'), 'url');
    expect(new URL(aUrl).pathname).toContain(`/u/${accountA.userId}/${key}`);
    expect((await harness.signedFetch(aUrl, { method: 'GET' })).status).toBe(404);
    const aCommit = await apiJson(harness, accountA.token, '/v1/storage/commit', { uploaded: [key], deleted: [] });
    expect(aCommit.status).toBe(200);
    expect((await responseRecord(aCommit)).missingObjectKeys).toEqual([key]);
    expect(harness.objectBytes.has(bR2Key)).toBe(true);

    const bMultipart = await apiJson(harness, accountB.token, '/v1/storage/multipart/create', {
      objectKey: 'tenant_multipart_fixture',
      size: 90,
    });
    expect(bMultipart.status).toBe(200);
    const multipartBody = await responseRecord(bMultipart);
    const uploadId = recordString(multipartBody, 'uploadId');
    const aPartUrls = await apiJson(harness, accountA.token, '/v1/storage/multipart/part-urls', {
      objectKey: 'tenant_multipart_fixture',
      uploadId,
      partNumbers: [1],
    });
    expect(aPartUrls.status).toBe(404);
    const aAbort = await apiJson(harness, accountA.token, '/v1/storage/multipart/abort', {
      objectKey: 'tenant_multipart_fixture',
      uploadId,
    });
    expect(aAbort.status).toBe(404);
    expect(harness.db.multipartUploads.get(uploadId)?.status).toBe('pending');
    expect(harness.bucket.abortedUploadIds).not.toContain(uploadId);
  });
});

async function createSubscriptionStoreForTest(
  harness: RouterHarness,
  userId: string,
  status: 'active' | 'canceled',
): Promise<void> {
  await createSubscriptionStore(harness.env).update(userId, { plan: 'plus', status });
}
