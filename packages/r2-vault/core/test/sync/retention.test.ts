import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MANIFEST_OBJECT_KEY, type Classification, type CommitRequest, type Manifest, type ManifestEntry, type PendingDelete, type RetentionDays } from 'r2-vault-contracts';
import { vaultCrypto } from '../../src/crypto/index.js';
import { createApiClient, createSyncEngine, listVersions, VaultApiError, type SyncEngineOptions, type VaultApiClient } from '../../src/sync/index.js';
import { createFileStateStore, createMemoryStateStore } from '../../src/sync/state-store.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const tempDirs: string[] = [];
const dayMs = 86_400_000;
const start = Date.UTC(2026, 0, 1);

function tombstone(key: string, enqueuedAt = new Date(start).toISOString()): PendingDelete {
  return { key, enqueuedAt };
}

function removedVersion(entry: Pick<ManifestEntry, 'path' | 'objectKey' | 'sha256'>, enqueuedAt?: string): PendingDelete {
  return { ...tombstone(entry.objectKey, enqueuedAt), path: entry.path, sha256: entry.sha256 };
}

function absentFileTombstone(root: string, key: string): PendingDelete {
  return { ...tombstone(key), path: path.join(root, key), sha256: '0'.repeat(64) };
}

function opaqueKey(index: number): string {
  return Buffer.from(index.toString().padStart(32, '0')).toString('base64url');
}

afterEach(async () => {
  vi.mocked(open).mockReset();
  vi.mocked(createReadStream).mockClear();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function lockSource(filePath: string): Promise<void> {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(open).mockImplementation(async (source, flags, mode) => {
    if (source === filePath) throw Object.assign(new Error('Source is locked'), { code: 'EBUSY' });
    return actual.open(source, flags, mode);
  });
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'r2-vault-retention-'));
  tempDirs.push(root);
  const key = randomBytes(32);
  const objects = new Map<string, Buffer>();
  const putKeys: string[] = [];
  const commits: CommitRequest[] = [];
  const events: string[] = [];
  const storage = { version: 0, deletionEpoch: 0, failManifest: false, conflicts: 0, serverTimeMs: undefined as number | null | undefined, onConflict: async () => {} };
  const adoptions = new Map<number, string>();
  const clock = { date: new Date(start), monotonicMs: 0 };
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected multipart or classify request'); };
  const api: VaultApiClient = {
    async uploadUrls(request) {
      events.push('upload-urls');
      return new Map(request.map(({ objectKey }) => [objectKey, `put:${objectKey}`]));
    },
    async downloadUrls(keys) {
      const urls = new Map(keys.filter((key) => objects.has(key)).map((key) => [key, `get:${key}`]));
      return Object.assign(urls, {
        manifestVersion: storage.version,
        manifestDeletionEpoch: storage.deletionEpoch,
        ...(storage.serverTimeMs === null ? {} : { serverTimeMs: storage.serverTimeMs ?? clock.date.getTime() }),
      });
    },
    async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      commits.push({ uploaded, deleted, ...(manifest ? { manifest } : {}) });
      const usage = { bytesUsed: 0, quotaBytes: 0 };
      if (manifest) {
        expect(uploaded).toEqual([]);
        expect(deleted).toEqual([]);
        if (storage.failManifest) throw new Error('Manifest commit unavailable');
        if (adoptions.get(manifest.baseVersion + 1) === manifest.stagingKey) {
          return { usage, manifest: { status: 'applied', version: manifest.baseVersion + 1 } };
        }
        if (manifest.deletionEpoch !== storage.deletionEpoch) {
          objects.delete(manifest.stagingKey);
          throw new VaultApiError('invalid_request', 'objects were deleted since publication began', 409);
        }
        if (storage.conflicts > 0 || manifest.baseVersion !== storage.version) {
          storage.conflicts -= 1;
          objects.delete(manifest.stagingKey);
          await storage.onConflict();
          return { usage, manifest: { status: 'conflict', version: storage.version } };
        }
        const staged = objects.get(manifest.stagingKey);
        if (!staged) throw new VaultApiError('invalid_request', 'Missing staged manifest', 400);
        objects.set(MANIFEST_OBJECT_KEY, staged);
        objects.delete(manifest.stagingKey);
        storage.version += 1;
        adoptions.set(storage.version, manifest.stagingKey);
        events.push('manifest-applied');
        return { usage, manifest: { status: 'applied', version: storage.version } };
      }
      expect(uploaded.length).toBeLessThanOrEqual(500);
      expect(deleted.length).toBeLessThanOrEqual(500);
      expect(uploaded.length === 0 || deleted.length === 0).toBe(true);
      const adopted = objects.get(MANIFEST_OBJECT_KEY);
      if (deleted.length > 0) {
        if (deleteBaseVersion !== undefined && deleteBaseVersion !== storage.version) {
          throw new VaultApiError('invalid_request', 'storage state changed during commit', 409);
        }
        events.push('deleted');
        const manifest = adopted ? await vaultCrypto.decryptJson<Manifest>(key, adopted) : undefined;
        const references = Object.values(manifest?.entries ?? {}).flatMap((entry) => [
          entry.objectKey, ...(entry.versions ?? []).map((version) => version.objectKey),
        ]);
        if (deleteBaseVersion !== undefined && deleted.some((objectKey) => objects.has(objectKey))) storage.deletionEpoch += 1;
        for (const objectKey of deleted) {
          expect(references).not.toContain(objectKey);
          objects.delete(objectKey);
        }
      } else {
        events.push('uploaded');
        for (const objectKey of uploaded) {
          expect(objectKey).not.toMatch(/^manifest(?:-[A-Za-z0-9_-]{16,64})?\.enc$/);
          expect(objects.has(objectKey)).toBe(true);
        }
      }
      return { usage };
    },
    multipartCreate: unsupported,
    multipartPartUrls: unsupported,
    multipartComplete: unsupported,
    multipartAbort: unsupported,
    classify: unsupported,
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const [operation, objectKey] = String(input).split(':');
    if (operation === 'get') {
      const data = objects.get(objectKey);
      return data ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 });
    }
    if (operation !== 'put') throw new Error('Unexpected storage URL');
    expect(putKeys).not.toContain(objectKey);
    putKeys.push(objectKey);
    const body = init?.body;
    if (body instanceof Uint8Array) objects.set(objectKey, Buffer.from(body));
    else {
      const chunks: Uint8Array[] = [];
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
      objects.set(objectKey, Buffer.concat(chunks));
    }
    return new Response(null);
  };
  const engine = (overrides: Partial<SyncEngineOptions> = {}) => createSyncEngine({
    api, fetch, key, crypto: vaultCrypto, now: () => clock.date, monotonicNow: () => clock.monotonicMs, ...overrides,
  });
  async function file(name: string, contents: string) {
    const filePath = path.join(root, name);
    await writeFile(filePath, contents);
    const { size, mtimeMs } = await stat(filePath);
    const classification: Classification = {
      path: filePath, verdict: 'keep', reason: 'personal-file', detail: 'test', confidence: 1, sensitive: false,
    };
    return { entry: { path: filePath, size, mtimeMs, isSymlink: false }, classification };
  }
  const restoredPath = (dest: string, source: string) => path.join(dest, ...source.replace(/\\/g, '/').replace(/^([A-Za-z]):\//, '$1/').replace(/^\/+/, '').split('/'));
  const completeScan = { scope: { scannedRoots: [root, '/'], unreadable: [] } };
  return { root, key, objects, putKeys, commits, events, storage, clock, api, fetch, engine, file, restoredPath, completeScan };
}

describe('sync retention', () => {
  it('leaves the initial manifest absent when there are no candidates', async () => {
    const f = await fixture();
    const result = await f.engine({ retentionDays: 0 }).run([]);
    expect(result).toMatchObject({ uploaded: 0, failed: [] });
    expect(f.commits).toEqual([]);
    expect(f.putKeys).toEqual([]);
    expect(f.storage.version).toBe(0);
  });

  it('carries acknowledged deletions forward until a file change can publish them', async () => {
    const f = await fixture();
    const deleted = absentFileTombstone(f.root, opaqueKey(7));
    const manifest: Manifest = {
      version: 4, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted: [deleted],
    };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.storage.version = 1;
    const stateStore = createMemoryStateStore();
    await stateStore.save({
      version: 1, knownPaths: [], updatedAt: manifest.generatedAt, acknowledgedDeletes: { keys: [deleted.key] },
    });
    const sync = f.engine({ stateStore });
    const options = { ...f.completeScan, deferMaintenancePublication: true };

    expect((await sync.run([], undefined, options)).manifest.pendingDeleted).toEqual([deleted]);
    expect(f.commits).toEqual([]);
    expect((await stateStore.load()).acknowledgedDeletes).toEqual({ keys: [deleted.key] });

    const file = await f.file('new-file.txt', 'new backup');
    const updated = await sync.run([file], undefined, options);
    expect(updated).toMatchObject({ uploaded: 1, failed: [] });
    expect(updated.manifest.pendingDeleted).toBeUndefined();
    expect(f.storage.version).toBe(2);
    expect((await stateStore.load()).acknowledgedDeletes).toBeUndefined();
  });

  it('publishes expired history for a quota-blocked Free backup and reclaims it after grace', async () => {
    const f = await fixture();
    const first = await f.file('history.txt', 'original contents '.repeat(20));
    const options = { ...f.completeScan, deferMaintenancePublication: true };
    const sync = f.engine({ api: { ...f.api, async uploadUrls(request) {
      const requestedBytes = request.filter(({ objectKey }) => !objectKey.endsWith('.enc'))
        .reduce((sum, { size }) => sum + size, 0);
      if (requestedBytes > 0 && bytesUsed() + requestedBytes > quotaBytes) {
        throw new VaultApiError('quota_exceeded', 'storage quota exceeded', 413);
      }
      return f.api.uploadUrls(request);
    } } });
    const bytesUsed = () => [...f.objects].reduce((sum, [key, bytes]) => key.endsWith('.enc') ? sum : sum + bytes.length, 0);
    let quotaBytes = Infinity;
    const original = (await sync.run([first], undefined, options)).manifest.entries[first.entry.path];
    f.clock.date = new Date(start + dayMs);
    const current = await f.file('history.txt', 'current contents');
    expect((await sync.run([current], undefined, options)).uploaded).toBe(1);
    quotaBytes = bytesUsed();
    const expiredAt = start + 3 * dayMs;
    f.clock.date = new Date(expiredAt);
    const before = f.storage.version;
    await sync.run([current], undefined, options);
    expect(f.storage.version).toBe(before);

    const newFiles = [await f.file('new-a.txt', 'new a'), await f.file('new-b.txt', 'new b')];
    const candidates = [current, ...newFiles];
    const blocked = await sync.run(candidates, undefined, options);
    expect(blocked.uploaded).toBe(0);
    expect(blocked.failed).toEqual(newFiles.map(({ entry }) => ({ path: entry.path, error: 'storage quota exceeded' })));
    expect(f.storage.version).toBe(before + 1);
    expect(blocked.manifest.entries[current.entry.path].versions).toBeUndefined();
    expect(blocked.manifest.pendingDeleted).toEqual([removedVersion(original, f.clock.date.toISOString())]);
    expect(bytesUsed()).toBe(quotaBytes);

    f.clock.date = new Date(expiredAt + 7 * dayMs - 1);
    await sync.run(candidates, undefined, options);
    expect(f.storage.version).toBe(before + 1);
    expect(f.objects.has(original.objectKey)).toBe(true);
    f.clock.date = new Date(expiredAt + 7 * dayMs);
    const freed = await sync.run(candidates, undefined, options);
    expect(freed.uploaded).toBe(0);
    expect(f.commits.at(-1)?.deleted).toEqual([original.objectKey]);
    expect(f.objects.has(original.objectKey)).toBe(false);
    expect(bytesUsed()).toBeLessThan(quotaBytes);

    expect(await sync.run(candidates, undefined, options)).toMatchObject({ uploaded: 2, failed: [] });
  });

  it('stops reading and leaves expired tombstones intact when sync-limit cleanup is cancelled', async () => {
    const f = await fixture();
    const first = await f.file('first.txt', 'A'.repeat(256 * 1024));
    const second = await f.file('second.txt', 'still on disk');
    const candidates = [first, second];
    const stateStore = createFileStateStore(path.join(f.root, 'sync.json'));
    const sync = f.engine({ stateStore });
    const { manifest } = await sync.run(candidates);
    const pendingDeleted = candidates.map(({ entry }, index) => {
      const current = manifest.entries[entry.path];
      const key = opaqueKey(index);
      f.objects.set(key, f.objects.get(current.objectKey)!);
      return { ...removedVersion(current), key };
    });
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, { ...manifest, pendingDeleted })));
    f.clock.date = new Date(start + 7 * dayMs);
    const commitsBefore = f.commits.length;
    const scan = async () => ({ candidates, scope: f.completeScan.scope });
    const controller = new AbortController();
    const { createReadStream: readStream } = await vi.importActual<typeof import('node:fs')>('node:fs');
    const reads = vi.mocked(createReadStream);
    reads.mockClear().mockImplementationOnce((...args) => {
      const stream = readStream(...args);
      stream.once('data', () => controller.abort());
      return stream;
    });

    await expect(sync.cleanupAfterSyncLimit(scan, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(reads).toHaveBeenCalledTimes(1);
    const stream = reads.mock.results[0].value as ReturnType<typeof createReadStream>;
    expect(stream.bytesRead).toBeGreaterThan(0);
    expect(stream.bytesRead).toBeLessThan(first.entry.size);
    expect(stream.closed).toBe(true);
    expect(f.commits).toHaveLength(commitsBefore);
    for (const { key } of pendingDeleted) expect(f.objects.has(key)).toBe(true);

    await sync.cleanupAfterSyncLimit(scan);
    expect(f.commits.slice(commitsBefore).flatMap(({ deleted }) => deleted)).toEqual(pendingDeleted.map(({ key }) => key));
  });

  it('leaves the initial manifest absent when every read fails', async () => {
    const f = await fixture();
    const file = await f.file('disappeared.txt', 'local contents');
    await rm(file.entry.path);
    const result = await f.engine().run([file]);
    expect(result.uploaded).toBe(0);
    expect(result.failed).toEqual([{ path: file.entry.path, error: expect.any(String) }]);
    expect(f.commits).toEqual([]);
    expect(f.putKeys).toEqual([]);
    expect(f.storage.version).toBe(0);
  });

  it('keeps uploads unfinalized when the unpublished journal cannot be saved', async () => {
    const f = await fixture();
    const store = createMemoryStateStore();
    const file = await f.file('state-write-failure.txt', 'local contents');
    const sync = f.engine({ stateStore: {
      load: () => store.load(),
      async save(state) {
        if (state.unpublishedUploads?.length) throw new Error('Journal write failed');
        await store.save(state);
      },
    } });
    const result = await sync.run([file]);
    expect(f.putKeys).toHaveLength(1);
    expect(f.commits).toEqual([]);
    expect(f.storage.version).toBe(0);
    expect(result).toMatchObject({ uploaded: 0, failed: [{ path: file.entry.path, error: 'Commit failed: Journal write failed' }] });
  });

  it('keeps immutable history, restores as of upload time and prunes after the seven-day boundary', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const before = await f.file('save.txt', 'old version');
    const filePath = before.entry.path;
    const initial = await sync.run([before]);
    const original = initial.manifest.entries[filePath];
    expect(original.versions).toBeUndefined();
    expect(initial.retainedVersionBytes).toBe(0);
    f.clock.date = new Date(start + dayMs);
    const after = await f.file('save.txt', 'newer version contents');
    const updated = await sync.run([after]);
    const latest = updated.manifest.entries[filePath];
    expect(latest.objectKey).not.toBe(original.objectKey);
    expect(latest.versions).toEqual([{
      objectKey: original.objectKey, size: original.size, mtimeMs: original.mtimeMs,
      sha256: original.sha256, uploadedAt: original.uploadedAt, supersededAt: f.clock.date.toISOString(),
    }]);
    expect(listVersions(latest).map(({ objectKey, current }) => [objectKey, current]))
      .toEqual([[latest.objectKey, true], [original.objectKey, false]]);
    expect(updated.retainedVersionBytes).toBe(original.size);
    const dest = path.join(f.root, 'restored');
    expect(await sync.restore(dest, (candidatePath) => candidatePath === filePath, original.uploadedAt)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('old version');
    const optionsDest = path.join(f.root, 'restored-options');
    expect(await sync.restore(optionsDest, { filter: (candidatePath) => candidatePath === filePath, asOf: original.uploadedAt })).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(optionsDest, filePath), 'utf8')).toBe('old version');
    expect(await sync.restore(dest, undefined, new Date(start - 1))).toEqual({
      restored: 0, skipped: [{ path: filePath, reason: 'before-history' }],
    });
    await expect(sync.restore(dest, undefined, 'invalid')).rejects.toThrow(RangeError);
    await expect(sync.restore(dest, undefined, new Date(NaN))).rejects.toThrow(RangeError);

    f.clock.date = new Date(start + 8 * dayMs);
    expect((await sync.run([after])).retainedVersionBytes).toBe(original.size);
    f.clock.date = new Date(start + 8 * dayMs + 1);
    const pruned = await sync.run([after]);
    expect(pruned.manifest.entries[filePath].versions).toBeUndefined();
    expect(pruned.retainedVersionBytes).toBe(0);
    expect(pruned.manifest.pendingDeleted).toEqual([removedVersion(original, pruned.manifest.generatedAt)]);
    expect(f.objects.has(original.objectKey)).toBe(true);
    expect(f.events.at(-1)).toBe('manifest-applied');
    f.clock.date = new Date(start + 15 * dayMs);
    await sync.run([after], undefined, f.completeScan);
    expect(f.objects.has(original.objectKey)).toBe(true);
    f.clock.date = new Date(start + 15 * dayMs + 1);
    f.storage.serverTimeMs = null;
    expect((await sync.run([after], undefined, f.completeScan)).warnings).toContain('deletion-paused-untrusted-clock');
    expect(f.objects.has(original.objectKey)).toBe(true);
    f.storage.serverTimeMs = undefined;
    await sync.run([after], undefined, f.completeScan);
    expect(f.objects.has(original.objectKey)).toBe(false);
    expect(f.events.slice(-2)).toEqual(['manifest-applied', 'deleted']);
    expect(f.commits.at(-1)?.deleted).toEqual([original.objectKey]);
    expect(latest.versions).toHaveLength(1);
  });

  it('replays a delete from a new engine after the applying CAS loses its response', async () => {
    const f = await fixture();
    const statePath = path.join(f.root, 'sync-state.json');
    const first = await f.file('cas.txt', 'original');
    const initial = await f.engine().run([first]);
    const key = initial.manifest.entries[first.entry.path]!.objectKey;
    const next = await f.file('cas.txt', 'replacement');
    const interrupted = f.engine({
      stateStore: createFileStateStore(statePath),
      api: { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
        const result = await f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
        if (result.manifest?.status === 'applied') throw new Error('Client stopped after CAS');
        return result;
      }, async downloadUrls(keys) {
        if (f.storage.version === 2) throw new Error('Client could not reconnect after CAS');
        return f.api.downloadUrls(keys);
      } },
    });
    await interrupted.run([next]);
    const adopted = await vaultCrypto.decryptJson<Manifest>(f.key, f.objects.get(MANIFEST_OBJECT_KEY)!);
    const adoptedKey = adopted.entries[next.entry.path]!.objectKey;
    expect((await createFileStateStore(statePath).load()).unpublishedUploads).toEqual([[adoptedKey, {
      path: next.entry.path, sha256: adopted.entries[next.entry.path].sha256,
      size: next.entry.size, mtimeMs: next.entry.mtimeMs, createdAt: f.clock.date.toISOString(),
    }]]);
    expect(adopted.pendingDeleted).toBeUndefined();
    expect(adopted.entries[next.entry.path]!.versions?.map(({ objectKey }) => objectKey)).toEqual([key]);
    expect(f.objects.has(key)).toBe(true);
    const stateStore = createFileStateStore(statePath);
    const restarted = f.engine({ stateStore });
    const before = f.commits.length;
    f.clock.date = new Date(start + dayMs + 1);
    const resumed = await restarted.run([next]);
    expect(resumed.manifest.pendingDeleted).toEqual([removedVersion(initial.manifest.entries[first.entry.path], resumed.manifest.generatedAt)]);
    expect(f.objects.has(key)).toBe(true);
    expect(f.objects.has(adoptedKey)).toBe(true);
    expect((await stateStore.load()).unpublishedUploads).toBeUndefined();
    expect(f.commits.slice(before)).toEqual([
      // Replaying the lost response confirms the already-applied adoption at baseVersion 1 first.
      // Only after that does a second, separate manifest write prune the now-expired history,
      // since the 24h zero-retention grace had not yet elapsed when it was originally adopted.
      { uploaded: [], deleted: [], manifest: expect.objectContaining({ baseVersion: 1, deletionEpoch: 0 }) },
      { uploaded: [], deleted: [], manifest: expect.objectContaining({ baseVersion: 2, deletionEpoch: 0 }) },
    ]);
    expect(f.storage.version).toBe(3);
    const dest = path.join(f.root, 'restore-after-lost-response');
    expect(await restarted.restore(dest)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, next.entry.path), 'utf8')).toBe('replacement');

    f.clock.date = new Date(start + 8 * dayMs + 1);
    await restarted.run([next], undefined, f.completeScan);
    expect(f.commits.at(-1)?.deleted).toEqual([key]);
    expect(f.objects.has(key)).toBe(false);
    expect((await stateStore.load()).acknowledgedDeletes).toEqual({ keys: [key] });
    expect((await f.engine({ stateStore }).run([next])).manifest.pendingDeleted).toBeUndefined();
    expect(f.storage.version).toBe(4);
    expect((await stateStore.load()).acknowledgedDeletes).toBeUndefined();
  });

  it('replays other devices’ pending deletes in batches and protects current and historical references', async () => {
    const f = await fixture();
    const file = await f.file('from-peer.txt', 'current contents');
    const initial = await f.engine({ retentionDays: 7 }).run([file]);
    const entry = initial.manifest.entries[file.entry.path]!;
    const historicalKey = 'peer-history';
    f.clock.date = new Date(start + 7 * dayMs);
    entry.versions = [{ ...entry, objectKey: historicalKey, supersededAt: f.clock.date.toISOString() }];
    f.objects.set(historicalKey, Buffer.alloc(1));
    const keys = Array.from({ length: 501 }, (_, index) => `unused-${index}`);
    const pending = keys.map((key) => absentFileTombstone(f.root, key));
    initial.manifest.pendingDeleted = [...pending, tombstone(entry.objectKey), tombstone(historicalKey)];
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, initial.manifest)));

    const peer = f.engine({ api: { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      const result = await f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
      if (deleted.includes(keys[500]!)) throw new Error('Delete applied but response lost');
      return result;
    } } });
    const before = f.commits.length;
    const partial = await peer.run([file], undefined, f.completeScan);
    expect(partial.manifest.pendingDeleted).toEqual(pending);
    expect(partial.failed).toEqual([]);
    expect(partial.warnings).toEqual(['pending-delete-failed:1']);
    expect(f.commits.slice(before).filter(({ deleted }) => deleted.length).map(({ deleted }) => deleted))
      .toEqual([keys.slice(0, 500), keys.slice(500)]);
    expect((await f.engine().run([file], undefined, f.completeScan)).manifest.pendingDeleted).toEqual(pending);
    expect(f.commits.filter(({ deleted }) => deleted.includes(keys[500]!))).toHaveLength(2);
    expect(f.objects.has(entry.objectKey)).toBe(true);
    expect(f.objects.has(historicalKey)).toBe(true);
  });

  it.each(['PUT', 'data commit', 'manifest commit'] as const)(
    'preserves the pending backup when rescue fails at %s and deletes it after a successful retry', async (step) => {
      const f = await fixture();
      const local = await f.file('pending-rescue.txt', 'still on this device');
      const stateStore = createMemoryStateStore();
      const baseline = (await f.engine({ stateStore }).run([local])).manifest;
      const original = baseline.entries[local.entry.path]!;
      const oldKey = original.objectKey;
      const remote = { ...baseline, entries: {}, pendingDeleted: [removedVersion(original)] };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
      f.storage.version += 1;
      f.clock.date = new Date(start + 7 * dayMs);

      let failing = true;
      const sync = f.engine({
        stateStore,
        fetch: async (input, init) => {
          if (failing && step === 'PUT' && init?.method === 'PUT') return new Response(null, { status: 503 });
          return f.fetch(input, init);
        },
        api: { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
          if (failing && ((step === 'data commit' && uploaded.length > 0) || (step === 'manifest commit' && manifest))) {
            throw new Error('Rescue commit unavailable');
          }
          return f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
        } },
      });
      const failed = await sync.run([local], undefined, f.completeScan);
      expect(failed.uploaded).toBe(0);
      expect(failed.failed.some(({ path: failedPath }) => failedPath === (step === 'manifest commit' ? MANIFEST_OBJECT_KEY : local.entry.path))).toBe(true);
      expect(await vaultCrypto.decryptJson(f.key, f.objects.get(MANIFEST_OBJECT_KEY)!)).toEqual(remote);
      expect(f.objects.has(oldKey)).toBe(true);
      expect(f.commits.flatMap(({ deleted }) => deleted)).not.toContain(oldKey);
      expect((await stateStore.load()).knownPaths).toContain(local.entry.path);

      failing = false;
      const recovered = await f.engine({ stateStore }).run([local], undefined, f.completeScan);
      expect(recovered.failed).toEqual([]);
      expect(recovered.uploaded).toBe(1);
      expect(recovered.manifest.entries[local.entry.path]?.objectKey).not.toBe(oldKey);
      expect(f.events.slice(-2)).toEqual(['manifest-applied', 'deleted']);
      expect(f.commits.at(-1)?.deleted).toEqual([oldKey]);
      expect(f.objects.has(oldKey)).toBe(false);

      const dest = path.join(f.root, 'restore-pending-rescue');
      expect(await sync.restore(dest)).toEqual({ restored: 1 });
      expect(await readFile(f.restoredPath(dest, local.entry.path), 'utf8')).toBe('still on this device');
    },
  );

  it.each(['new', 'previously backed up'] as const)('flushes pending deletes while a %s file stays locked', async (status) => {
    const f = await fixture();
    const obsolete = await f.file('obsolete.txt', 'old backup');
    const original = await f.file('locked.txt', 'original');
    const stateStore = createMemoryStateStore();
    const sync = f.engine({ stateStore });
    const backedUp = status === 'previously backed up';
    const baseline = (await sync.run(backedUp ? [obsolete, original] : [obsolete])).manifest;
    const { [obsolete.entry.path]: removed, ...entries } = baseline.entries;
    const oldKey = removed!.objectKey;
    const current = entries[original.entry.path];
    const remote = { ...baseline, entries, pendingDeleted: [removedVersion(removed!)] };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
    f.storage.version += 1;
    f.clock.date = new Date(start + 7 * dayMs);

    const locked = await f.file('locked.txt', 'updated contents');
    await lockSource(locked.entry.path);
    const trigger = await f.file('trigger.txt', 'independent upload');
    const first = await sync.run([locked, trigger], undefined, f.completeScan);
    expect(first.failed).toEqual([{ path: locked.entry.path, error: 'Source is locked' }]);
    expect(first.manifest.entries[locked.entry.path]).toEqual(current);
    expect(first.uploaded).toBe(1);
    expect(f.events.slice(-2)).toEqual(['manifest-applied', 'deleted']);
    expect(f.commits.at(-1)?.deleted).toEqual([oldKey]);
    expect(f.objects.has(oldKey)).toBe(false);

    const changedTrigger = await f.file('trigger.txt', 'another independent upload');
    const next = await sync.run([locked, changedTrigger]);
    expect(next.failed).toEqual(first.failed);
    expect(next.manifest.entries[locked.entry.path]).toEqual(current);
    expect(next.manifest.pendingDeleted).toBeUndefined();
    if (current) expect(f.objects.has(current.objectKey)).toBe(true);
  });

  it.each([false, true])('keeps a pending backup when journal cleanup and an unrelated publication succeed (with metadata: %s)', async (withMetadata) => {
    const f = await fixture();
    const local = await f.file('partial-rescue.txt', 'still on this device');
    const baseline = (await f.engine().run([local])).manifest;
    const original = baseline.entries[local.entry.path]!;
    const oldKey = original.objectKey;
    const peer = { ...baseline, entries: {}, pendingDeleted: [removedVersion(original)] };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, peer)));
    f.storage.version += 1;
    f.clock.date = new Date(start + 7 * dayMs);
    const stateStore = createMemoryStateStore({
      version: 1, knownPaths: [local.entry.path], updatedAt: f.clock.date.toISOString(),
      unpublishedUploads: [[oldKey, withMetadata ? {
        path: original.path, sha256: original.sha256, size: original.size,
        mtimeMs: original.mtimeMs, createdAt: original.uploadedAt,
      } : null]],
    });
    const other = await f.file('partial-rescue-other.txt', 'can be saved');
    const sync = f.engine({ stateStore });

    const result = await sync.run([{ ...local, entry: { ...local.entry, isSymlink: true } }, other]);
    expect(result.uploaded).toBe(1);
    expect(result.failed).toEqual([{ path: local.entry.path, error: 'Source is a symlink' }]);
    expect(result.warnings).toEqual(['pending-delete-protected:1']);
    expect(result.manifest.entries[other.entry.path]).toBeDefined();
    expect(result.manifest.pendingDeleted).toEqual(peer.pendingDeleted);
    expect(f.commits.flatMap(({ deleted }) => deleted)).not.toContain(oldKey);
    expect(f.objects.has(oldKey)).toBe(true);
    expect((await stateStore.load()).unpublishedUploads).toBeUndefined();
  });

  it('protects a locked target whose current backup moves to pending deletes during a conflict', async () => {
    const f = await fixture();
    const original = await f.file('locked-during-rebase.txt', 'old backup');
    const baseline = (await f.engine().run([original])).manifest;
    const pending = removedVersion(baseline.entries[original.entry.path]!);
    const oldKey = pending.key;
    f.clock.date = new Date(start + 7 * dayMs);
    const locked = await f.file('locked-during-rebase.txt', 'updated contents');
    const trigger = await f.file('trigger-rebase.txt', 'independent upload');
    await lockSource(locked.entry.path);
    const stateStore = createMemoryStateStore();
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      const remote = { ...baseline, entries: {}, pendingDeleted: [pending] };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
      f.storage.version += 1;
    };

    const result = await f.engine({ stateStore }).run([locked, trigger]);
    expect(result.failed).toEqual([{ path: locked.entry.path, error: 'Source is locked' }]);
    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[locked.entry.path]).toBeUndefined();
    expect(result.manifest.pendingDeleted).toEqual([pending]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).not.toContain(oldKey);
    expect(f.objects.has(oldKey)).toBe(true);
  });

  it.each(['locked file', 'unreadable directory'] as const)(
    'protects a pending backup on a fresh device with a %s while deleting an unrelated backup', async (visibility) => {
      const f = await fixture();
      const folder = path.join(f.root, 'blocked');
      await mkdir(folder);
      const local = await f.file(path.join('blocked', 'fresh-device.txt'), 'local backup');
      const other = await f.file('obsolete-on-peer.txt', 'unrelated backup');
      const baseline = (await f.engine().run([local, other])).manifest;
      const [protectedDelete, unrelatedDelete] = [local, other].map(({ entry }) => removedVersion(baseline.entries[entry.path]));
      const remote = { ...baseline, entries: {}, pendingDeleted: [protectedDelete, unrelatedDelete] };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
      f.storage.version += 1;
      f.clock.date = new Date(start + 7 * dayMs);
      const stateStore = createMemoryStateStore();
      expect((await stateStore.load()).knownPaths).toEqual([]);
      const sync = f.engine({ stateStore });
      const before = f.commits.length;
      if (visibility === 'locked file') {
        await lockSource(local.entry.path);
        const result = await sync.run([local], undefined, f.completeScan);
        expect(result.failed).toEqual([{ path: local.entry.path, error: 'Source is locked' }]);
      } else {
        const unreadablePath = process.platform === 'win32' ? folder.toUpperCase() : folder;
        const result = await sync.run([], undefined, { scope: { scannedRoots: [f.root], unreadable: [unreadablePath] } });
        expect(result.failed).toEqual([]);
      }
      expect(f.commits.slice(before).flatMap(({ deleted }) => deleted)).toEqual([unrelatedDelete.key]);
      expect(f.objects.has(protectedDelete.key)).toBe(true);
      expect(f.objects.has(unrelatedDelete.key)).toBe(false);

      vi.mocked(open).mockReset();
      const rescued = await sync.run([local], undefined, f.completeScan);
      expect(rescued.failed).toEqual([]);
      expect(rescued.uploaded).toBe(1);
      expect(rescued.manifest.entries[local.entry.path].sha256).toBe(protectedDelete.sha256);
      expect(f.commits.at(-1)?.deleted).toEqual([protectedDelete.key]);
      expect(f.objects.has(protectedDelete.key)).toBe(false);
    },
  );

  it.each(['keep', 'non-user skip', 'user exclusion'] as const)(
    'checks the current bytes for a %s candidate even when size and mtime match the published version', async (selection) => {
      const f = await fixture();
      const stateStore = createMemoryStateStore();
      const sync = f.engine({ stateStore });
      const local = await f.file('current-bytes.txt', 'B');
      const fixedMtime = new Date(start - dayMs);
      await utimes(local.entry.path, fixedMtime, fixedMtime);
      local.entry.mtimeMs = (await stat(local.entry.path)).mtimeMs;
      const baseline = (await sync.run([local])).manifest;
      const oldKey = opaqueKey(11);
      baseline.pendingDeleted = [{ ...tombstone(oldKey), path: local.entry.path, sha256: '0'.repeat(64) }];
      f.objects.set(oldKey, Buffer.alloc(1));
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, baseline)));
      await writeFile(local.entry.path, 'A');
      await utimes(local.entry.path, fixedMtime, fixedMtime);
      f.clock.date = new Date(start + 7 * dayMs);

      const selected = selection === 'keep' ? local : {
        ...local, classification: {
          ...local.classification,
          verdict: 'skip' as const,
          reason: selection === 'user exclusion' ? 'user-rule' as const : 'llm' as const,
        },
      };
      if (selection === 'keep') expect(await sync.plan([selected])).toMatchObject([{ action: 'unchanged' }]);
      const result = await sync.run([selected], undefined, f.completeScan);
      expect(result.uploaded).toBe(0);
      expect(result.failed).toEqual([]);
      expect(f.objects.has(oldKey)).toBe(selection !== 'user exclusion');
      if (selection === 'keep') {
        expect(await sync.plan([selected])).toMatchObject([{ action: 'upload' }]);
        expect((await sync.run([selected], undefined, f.completeScan)).uploaded).toBe(1);
        expect(f.objects.has(oldKey)).toBe(false);
      }
    },
  );

  it('protects a tombstone when a Windows scan observes the path with different casing', async () => {
    const f = await fixture();
    const deleted: PendingDelete = {
      ...tombstone(opaqueKey(12)), path: 'C:\\Docs\\report.blob', sha256: '0'.repeat(64),
    };
    const manifest: Manifest = {
      version: 4, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted: [deleted],
    };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.objects.set(deleted.key, Buffer.alloc(1));
    f.storage.version = 1;
    f.clock.date = new Date(start + 7 * dayMs);
    const filePath = 'c:\\Docs\\report.blob';
    const candidate = {
      entry: { path: filePath, size: 1, mtimeMs: 0, isSymlink: false },
      classification: { path: filePath, verdict: 'skip' as const, reason: 'llm' as const, detail: 'test', confidence: 1, sensitive: false },
    };
    const result = await f.engine().run([candidate], undefined, { scope: { scannedRoots: ['c:\\Docs'], unreadable: [] } });
    expect(result).toMatchObject({ uploaded: 0, failed: [], warnings: ['pending-delete-protected:1'] });
    expect(f.objects.has(deleted.key)).toBe(true);
    expect(f.commits).toEqual([]);
  });

  it('protects a Windows tombstone when an upload with different path casing could not be confirmed', async () => {
    const f = await fixture();
    const deleted: PendingDelete = {
      ...tombstone(opaqueKey(13)), path: 'C:\\Docs\\report.blob', sha256: '0'.repeat(64),
    };
    const manifest: Manifest = {
      version: 4, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted: [deleted],
    };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.objects.set(deleted.key, Buffer.alloc(1));
    f.storage.version = 1;
    f.clock.date = new Date(start + 7 * dayMs);
    const stateStore = createMemoryStateStore();
    const unconfirmedKey = opaqueKey(14);
    const journal = {
      path: 'c:\\Docs\\report.blob', sha256: '1'.repeat(64), size: 1, mtimeMs: 0,
      createdAt: f.clock.date.toISOString(), dataCommitPending: true as const,
    };
    await stateStore.save({
      version: 1, knownPaths: [], updatedAt: journal.createdAt, unpublishedUploads: [[unconfirmedKey, journal]],
    });
    const api: VaultApiClient = {
      ...f.api,
      async commit(uploaded, ...rest) {
        if (uploaded.includes(unconfirmedKey)) throw new Error('Commit unavailable');
        return f.api.commit(uploaded, ...rest);
      },
    };
    const result = await f.engine({ api, stateStore }).run([], undefined, { scope: { scannedRoots: ['c:\\Docs'], unreadable: [] } });
    expect(result.failed).toEqual([{ path: journal.path, error: 'Previous upload could not be confirmed' }]);
    expect(result.warnings).toEqual(['pending-delete-protected:1']);
    expect(f.objects.has(deleted.key)).toBe(true);
    expect(f.commits).toEqual([]);
  });

  it('retains a pathless pending key whether or not a fresh device can save its target', async () => {
    const f = await fixture();
    const file = await f.file('legacy-locked.txt', 'still local');
    const key = opaqueKey(1);
    f.objects.set(key, Buffer.alloc(1));
    const manifest: Manifest = { version: 4, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted: [tombstone(key)] };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.storage.version = 1;
    f.clock.date = new Date(start + 7 * dayMs);
    await lockSource(file.entry.path);
    const sync = f.engine();
    const locked = await sync.run([file], undefined, f.completeScan);
    expect(locked.failed).toEqual([{ path: file.entry.path, error: 'Source is locked' }]);
    expect(locked.warnings).toEqual(['pending-delete-protected:1']);
    expect(f.commits).toEqual([]);
    expect(f.objects.has(key)).toBe(true);
    vi.mocked(open).mockReset();
    const readable = await sync.run([file], undefined, f.completeScan);
    expect(readable.failed).toEqual([]);
    expect(readable.warnings).toEqual(['pending-delete-protected:1']);
    expect(readable.manifest.pendingDeleted).toEqual([tombstone(key)]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(key)).toBe(true);
  });

  it('keeps both kinds of tombstones without scan coverage and rescues files when the drive returns', async () => {
    const f = await fixture();
    const file = await f.file('returning-drive.txt', 'drive contents');
    const sync = f.engine();
    const baseline = (await sync.run([file])).manifest;
    const old = removedVersion(baseline.entries[file.entry.path]!);
    const legacy = tombstone(opaqueKey(1));
    const younger = tombstone(opaqueKey(2), new Date(start + dayMs).toISOString());
    const pendingDeleted = [old, legacy, younger];
    f.objects.set(legacy.key, Buffer.alloc(1));
    f.objects.set(younger.key, Buffer.alloc(1));
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, {
      ...baseline, entries: {}, pendingDeleted,
    })));
    f.storage.version += 1;
    f.clock.date = new Date(start + 7 * dayMs);
    const otherRoot = path.join(f.root, 'another-drive');
    await mkdir(otherRoot);
    const otherFile = await f.file(path.join('another-drive', 'other.txt'), 'different drive');
    const partial = await sync.run([otherFile], undefined, {
      scope: { scannedRoots: [otherRoot], unreadable: [file.entry.path] },
    });
    expect(partial.manifest.pendingDeleted).toEqual(pendingDeleted);
    const withoutScope = await sync.run([otherFile]);
    expect(withoutScope.warnings).toEqual(['pending-delete-protected:2']);
    expect(withoutScope.manifest.pendingDeleted).toEqual(pendingDeleted);
    for (const scope of [
      { scannedRoots: [otherRoot], unreadable: [] },
      { scannedRoots: [], unreadable: [] },
      { scannedRoots: [f.root], unreadable: [file.entry.path] },
    ]) {
      const result = await sync.run([], undefined, { scope });
      expect(result.manifest.pendingDeleted).toEqual(pendingDeleted);
      expect(result.warnings).toEqual(['pending-delete-protected:2']);
      expect(f.objects.has(old.key)).toBe(true);
      expect(f.objects.has(legacy.key)).toBe(true);
    }
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    const returned = await sync.run([file], undefined, { scope: { scannedRoots: [f.root], unreadable: [] } });
    expect(returned.manifest.entries[file.entry.path]?.sha256).toBe(old.sha256);
    expect(returned.uploaded).toBe(1);
    expect(f.events.lastIndexOf('manifest-applied')).toBeLessThan(f.events.lastIndexOf('deleted'));
    expect(f.objects.has(younger.key)).toBe(true);
  });

  it('keeps a migrated tombstone when the target only matches size and mtime', async () => {
    const f = await fixture();
    const sync = f.engine();
    const file = await f.file('legacy-unchanged.txt', 'old contents');
    const fixedMtime = new Date(start - dayMs);
    await utimes(file.entry.path, fixedMtime, fixedMtime);
    file.entry.mtimeMs = (await stat(file.entry.path)).mtimeMs;
    const { manifest } = await sync.run([file]);
    const key = opaqueKey(1);
    f.objects.set(key, Buffer.alloc(1));
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, {
      ...manifest, version: 2, pendingDeleted: [key],
    })));
    f.storage.version += 1;
    const migrated = await sync.run([file]);
    expect(migrated.manifest.pendingDeleted).toEqual([tombstone(key)]);

    await writeFile(file.entry.path, 'new contents');
    await utimes(file.entry.path, fixedMtime, fixedMtime);
    expect(await stat(file.entry.path)).toMatchObject({ size: file.entry.size, mtimeMs: file.entry.mtimeMs });
    f.clock.date = new Date(start + 7 * dayMs);
    const checked = await sync.run([file], undefined, { scope: { scannedRoots: [f.root], unreadable: [] } });
    expect(checked.uploaded).toBe(0);
    expect(checked.warnings).toEqual(['pending-delete-protected:1']);
    expect(checked.manifest.pendingDeleted).toEqual([tombstone(key)]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(key)).toBe(true);
  });

  it.each(['unrelated', 'ancestor', 'descendant'] as const)('keeps a legacy tombstone with an unreadable %s path', async (overlap) => {
    const f = await fixture();
    const folder = path.join(f.root, 'sources');
    await mkdir(folder);
    const file = await f.file(path.join('sources', 'target.txt'), 'backed-up contents');
    const { manifest } = await f.engine().run([file]);
    const key = opaqueKey(1);
    f.objects.set(key, Buffer.alloc(1));
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, {
      ...manifest, pendingDeleted: [tombstone(key)],
    })));
    f.clock.date = new Date(start + 7 * dayMs);
    const unreadablePath = {
      unrelated: path.join(f.root, 'node_modules'),
      ancestor: folder,
      descendant: path.join(file.entry.path, 'blocked'),
    }[overlap];
    const result = await f.engine().run([file], undefined, {
      scope: { scannedRoots: [f.root], unreadable: [unreadablePath] },
    });
    expect(result.failed).toEqual([]);
    expect(result.warnings).toEqual(['pending-delete-protected:1']);
    expect(result.manifest.pendingDeleted).toEqual([tombstone(key)]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(key)).toBe(true);
  });

  it.each(['heuristic', 'rule-db'] as const)('keeps a legacy tombstone when a %s skip is outside the target list', async (reason) => {
    const f = await fixture();
    const saved = await f.file('saved-target.txt', 'already backed up');
    const skipped = await f.file('skipped-target.txt', 'found on disk');
    skipped.classification = { ...skipped.classification, verdict: 'skip', reason };
    const { manifest } = await f.engine().run([saved]);
    const key = opaqueKey(1);
    f.objects.set(key, Buffer.alloc(1));
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, {
      ...manifest, pendingDeleted: [tombstone(key)],
    })));
    f.clock.date = new Date(start + 7 * dayMs);

    const result = await f.engine().run([saved, skipped], undefined, f.completeScan);
    expect(result.warnings).toEqual(['pending-delete-protected:1']);
    expect(result.manifest.pendingDeleted).toEqual([tombstone(key)]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(key)).toBe(true);
  });

  it.each([
    { uploadSource: false, changeSource: false },
    { uploadSource: true, changeSource: false },
    { uploadSource: true, changeSource: true },
  ])('reuses a same-run hash for deletion (upload=$uploadSource, changed=$changeSource)', async ({ uploadSource, changeSource }) => {
    const f = await fixture();
    const file = await f.file('hash-proof.txt', 'first bytes');
    const source = file.entry.path;
    const { manifest } = await f.engine().run([file]);
    const original = manifest.entries[source]!;
    const old = removedVersion({ ...original, objectKey: opaqueKey(1) });
    f.objects.set(old.key, Buffer.alloc(1));
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, {
      ...manifest, entries: uploadSource ? {} : manifest.entries, pendingDeleted: [old],
    })));
    f.storage.version += 1;
    f.clock.date = new Date(start + 7 * dayMs);
    vi.mocked(createReadStream).mockClear();

    const sync = f.engine({ api: { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      const result = await f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
      if (manifest && changeSource) {
        await writeFile(source, 'other bytes');
        await utimes(source, new Date(start), new Date(start));
      }
      return result;
    } } });
    const result = await sync.run([file], undefined, f.completeScan);
    expect(result.uploaded).toBe(Number(uploadSource));
    // One planning read and, for new objects, one streaming upload.
    expect(vi.mocked(createReadStream).mock.calls.filter(([input]) => input === source)).toHaveLength(uploadSource ? 2 : 1);
    expect(f.objects.has(old.key)).toBe(changeSource);
  });

  it('publishes delete acknowledgements after another device advances the manifest', async () => {
    const f = await fixture();
    const stateA = createMemoryStateStore();
    const stateB = createMemoryStateStore();
    const syncA = f.engine({ stateStore: stateA });
    const syncB = f.engine({ stateStore: stateB });
    const key = opaqueKey(1);
    const laterKey = opaqueKey(2);
    const pendingDeleted = [
      { ...tombstone(key), path: path.join(f.root, 'deleted.txt') },
      { ...tombstone(laterKey, new Date(start + dayMs).toISOString()), path: path.join(f.root, 'deleted-later.txt') },
    ];
    const baseline: Manifest = { version: 4, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, baseline)));
    f.objects.set(key, Buffer.alloc(1));
    f.objects.set(laterKey, Buffer.alloc(1));
    f.storage.version = 1;
    f.clock.date = new Date(start + 7 * dayMs);

    expect((await syncA.run([], undefined, f.completeScan)).manifest.pendingDeleted).toEqual(pendingDeleted);
    expect((await stateA.load()).acknowledgedDeletes).toEqual({ keys: [key] });
    f.storage.serverTimeMs = null;
    const peerFile = await f.file('peer-advanced.txt', 'peer publication');
    expect((await syncB.run([peerFile])).uploaded).toBe(1);
    expect(f.storage.version).toBe(2);
    f.storage.serverTimeMs = undefined;
    expect((await syncA.run([])).manifest.pendingDeleted).toEqual([pendingDeleted[1]]);
    expect((await stateA.load()).acknowledgedDeletes).toBeUndefined();
    expect(f.storage.version).toBe(3);

    f.clock.date = new Date(start + 8 * dayMs);
    expect((await syncB.run([peerFile], undefined, f.completeScan)).failed).toEqual([]);
    expect((await stateB.load()).acknowledgedDeletes).toEqual({ keys: [laterKey] });
    f.storage.serverTimeMs = null;
    expect((await syncA.run([await f.file('owner-advanced.txt', 'owner publication')])).uploaded).toBe(1);
    expect(f.storage.version).toBe(4);
    f.storage.serverTimeMs = undefined;
    expect((await syncB.run([peerFile])).manifest.pendingDeleted).toBeUndefined();
    expect((await stateB.load()).acknowledgedDeletes).toBeUndefined();
    expect(f.storage.version).toBe(5);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([key, laterKey]);
  });

  it('keeps pending backups until the server can fence the delete against the published version', async () => {
    const f = await fixture();
    const file = await f.file('unfenced-rescue.txt', 'local backup');
    const baseline = (await f.engine().run([file])).manifest;
    const pending = removedVersion(baseline.entries[file.entry.path]!);
    const oldKey = pending.key;
    const remote = { ...baseline, entries: {}, pendingDeleted: [pending] };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
    f.storage.version += 1;
    f.clock.date = new Date(start + 7 * dayMs);
    const unfenced = f.engine({ api: { ...f.api,
      async downloadUrls(keys) {
        const urls = await f.api.downloadUrls(keys);
        delete urls.manifestDeletionEpoch;
        return urls;
      },
      async commit(uploaded, deleted, manifest, deleteBaseVersion) {
        // The legacy server accepts publications without a deletion epoch.
        return f.api.commit(uploaded, deleted, manifest && { ...manifest, deletionEpoch: 0 }, deleteBaseVersion);
      },
    } });

    const result = await unfenced.run([file], undefined, f.completeScan);
    expect(result.uploaded).toBe(1);
    expect(result.failed).toEqual([]);
    expect(result.manifest.pendingDeleted).toEqual([pending]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(oldKey)).toBe(true);

    const recovered = await f.engine().run([file], undefined, f.completeScan);
    expect(recovered.failed).toEqual([]);
    expect(f.commits.at(-1)?.deleted).toEqual([oldKey]);
    expect(f.objects.has(oldKey)).toBe(false);
  });

  it('starts a fresh rescue window when the applied manifest drops the last reference to a previously pending key', async () => {
    const f = await fixture();
    const file = await f.file('pending-reference.txt', 'older');
    const initial = await f.engine({ retentionDays: 7 }).run([file]);
    const original = initial.manifest.entries[file.entry.path];
    const key = original.objectKey;
    initial.manifest.pendingDeleted = [removedVersion(original)];
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, initial.manifest)));
    const replacement = await f.file('pending-reference.txt', 'newer content');

    const sync = f.engine({ retentionDays: 0 });
    const result = await sync.run([replacement]);
    expect(result.failed).toEqual([]);
    // The superseded key is now also kept as a recent history version (24h zero-retention grace),
    // so it is referenced again and drops out of pendingDeleted until that history itself expires.
    expect(result.manifest.pendingDeleted).toBeUndefined();
    expect(f.objects.has(key)).toBe(true);

    f.clock.date = new Date(start + dayMs + 1);
    const flushed = await sync.run([replacement]);
    expect(flushed.failed).toEqual([]);
    expect(flushed.manifest.pendingDeleted).toEqual([removedVersion(original, flushed.manifest.generatedAt)]);
    expect(f.objects.has(key)).toBe(true);
    f.clock.date = new Date(start + 8 * dayMs + 1);
    await sync.run([replacement], undefined, f.completeScan);
    expect(f.events.slice(-2)).toEqual(['manifest-applied', 'deleted']);
    expect(f.commits.filter(({ deleted }) => deleted.length).map(({ deleted }) => deleted)).toEqual([[key]]);
    expect(f.objects.has(key)).toBe(false);
  });

  it('carries deletions above the manifest limit forward without losing their keys', async () => {
    const f = await fixture();
    const entries: Manifest['entries'] = {};
    for (let index = 0; index <= 5000; index += 1) {
      const filePath = `/expired/${index}`;
      entries[filePath] = {
        path: filePath, objectKey: `expired-${index}`, size: 0, mtimeMs: 0, sha256: '0'.repeat(64),
        uploadedAt: new Date(start - 40 * dayMs).toISOString(),
        missingSince: new Date(start - 40 * dayMs + index).toISOString(),
      };
    }
    const manifest: Manifest = { version: 1, generatedAt: f.clock.date.toISOString(), entries };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    const sync = f.engine();
    const first = await sync.run([]);
    expect(first.warnings).toEqual(['pending-delete-limit']);
    expect(first.manifest.pendingDeleted).toHaveLength(5000);
    expect(Object.keys(first.manifest.entries)).toEqual(['/expired/5000']);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    f.clock.date = new Date(start + 7 * dayMs);
    const flushed = await sync.run([], undefined, f.completeScan);
    expect(Object.keys(flushed.manifest.entries)).toEqual(['/expired/5000']);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual(first.manifest.pendingDeleted?.map(({ key }) => key));
    const next = await sync.run([]);
    expect(next.manifest.entries).toEqual({});
    expect(next.manifest.pendingDeleted).toEqual([removedVersion(entries['/expired/5000'], next.manifest.generatedAt)]);
    f.clock.date = new Date(start + 14 * dayMs);
    await sync.run([], undefined, f.completeScan);
    expect(f.commits.at(-1)?.deleted).toEqual(['expired-5000']);
  });

  it('clears a full pending delete queue and processes the overflow while a new file stays locked', async () => {
    const f = await fixture();
    const firstExpired = await f.file('first-expired.txt', 'older backup');
    const nextExpired = await f.file('next-expired.txt', 'another old backup');
    const sync = f.engine({ retentionDays: 7 });
    const baseline = (await sync.run([firstExpired, nextExpired])).manifest;
    const firstEntry = baseline.entries[firstExpired.entry.path]!;
    const nextEntry = baseline.entries[nextExpired.entry.path]!;
    firstEntry.missingSince = new Date(start + dayMs).toISOString();
    nextEntry.missingSince = new Date(start + 2 * dayMs).toISOString();
    f.clock.date = new Date(start + 10 * dayMs);
    const younger = new Date(start + 4 * dayMs).toISOString();
    const pendingDeleted = Array.from({ length: 5000 }, (_, index) => {
      const key = opaqueKey(index);
      return { ...tombstone(key, index < 4999 ? undefined : younger), path: path.join(f.root, key), sha256: firstEntry.sha256 };
    });
    for (const { key } of pendingDeleted) f.objects.set(key, Buffer.alloc(1));
    const remote = { ...baseline, pendingDeleted };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
    f.storage.version += 1;

    const locked = await f.file('locked-overflow.txt', 'unreadable');
    const newFile = await f.file('upload-at-limit.txt', 'independent upload');
    await lockSource(locked.entry.path);
    const before = f.commits.length;
    const full = await sync.run([locked, newFile], undefined, f.completeScan);
    expect(full.failed).toEqual([{ path: locked.entry.path, error: 'Source is locked' }]);
    expect(full.uploaded).toBe(1);
    expect(full.warnings).toEqual(['pending-delete-limit']);
    expect(full.manifest.pendingDeleted).toEqual(pendingDeleted);
    expect(full.manifest.entries[firstExpired.entry.path]).toEqual(firstEntry);
    expect(full.manifest.entries[nextExpired.entry.path]).toEqual(nextEntry);
    expect(f.commits[before + 1]?.manifest).toBeDefined();
    expect(f.commits.slice(before).flatMap(({ deleted }) => deleted)).toEqual(pendingDeleted.slice(0, 4999).map(({ key }) => key));
    expect(f.objects.has(pendingDeleted[4999].key)).toBe(true);

    const next = await sync.run([locked, newFile], undefined, f.completeScan);
    expect(next.failed).toEqual(full.failed);
    expect(next.warnings).toBeUndefined();
    expect(Object.keys(next.manifest.entries)).toEqual([newFile.entry.path]);
    expect(next.manifest.pendingDeleted).toEqual([pendingDeleted[4999],
      removedVersion(firstEntry, next.manifest.generatedAt), removedVersion(nextEntry, next.manifest.generatedAt)]);
    f.clock.date = new Date(start + 17 * dayMs);
    await sync.run([locked, newFile], undefined, f.completeScan);
    expect(f.commits.at(-1)?.deleted).toEqual([pendingDeleted[4999].key, firstEntry.objectKey, nextEntry.objectKey]);
    expect([...f.objects.keys()].sort()).toEqual([MANIFEST_OBJECT_KEY, next.manifest.entries[newFile.entry.path].objectKey].sort());
  });

  it('uses a seven-day default grace and respects a missing marker after losing local state', async () => {
    const f = await fixture();
    const file = await f.file('grace.txt', 'grace');
    const owner = f.engine({ retentionDays: 7 });
    await owner.run([file]);
    f.clock.date = new Date(start + dayMs);
    const missing = await owner.run([]);
    expect(missing.manifest.entries[file.entry.path]?.missingSince).toBe(f.clock.date.toISOString());
    f.clock.date = new Date(start + 8 * dayMs - 1);
    const restarted = f.engine();
    expect((await restarted.run([])).manifest.entries[file.entry.path]?.missingSince).toBe(missing.manifest.entries[file.entry.path]?.missingSince);
    f.clock.date = new Date(start + 8 * dayMs);
    expect((await restarted.run([])).manifest.entries[file.entry.path]).toBeUndefined();
  });

  it('publishes uploads above 5000 pending deletes even when the delete request fails', async () => {
    const f = await fixture();
    const pendingDeleted = Array.from({ length: 5001 }, (_, index) => absentFileTombstone(f.root, opaqueKey(index)));
    const keys = pendingDeleted.map(({ key }) => key);
    f.clock.date = new Date(start + 7 * dayMs);
    const remote: Manifest = { version: 3, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
    f.storage.version = 1;
    const attemptedDeletes: string[] = [];
    let failRecovery = true;
    const api: VaultApiClient = { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      attemptedDeletes.push(...deleted);
      if (deleted.length > 0 && failRecovery) throw new Error('Delete temporarily unavailable');
      return f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
    } };
    const sync = f.engine({ api });
    const file = await f.file('backlog-recovery.txt', 'local upload');

    const published = await sync.run([file], undefined, f.completeScan);
    expect(published.uploaded).toBe(1);
    expect(published.warnings).toEqual(['pending-delete-limit', `pending-delete-failed:${keys.length}`]);
    expect(published.failed).toEqual([]);
    expect(published.manifest.pendingDeleted).toEqual(pendingDeleted);
    expect(attemptedDeletes).toEqual(keys);
    expect(f.storage.version).toBe(2);

    failRecovery = false;
    // A device without known paths can retry deletes for paths covered by its scan.
    const freshDevice = f.engine({ api });
    const recovered = await freshDevice.run([file], undefined, f.completeScan);
    expect(recovered.failed).toEqual([]);
    expect(recovered.manifest.pendingDeleted).toEqual(pendingDeleted);
    expect(recovered.manifest.entries[file.entry.path]).toEqual(published.manifest.entries[file.entry.path]);
    expect(attemptedDeletes.slice(keys.length)).toEqual(keys);
    expect((await freshDevice.run([file])).manifest.pendingDeleted).toBeUndefined();
    expect(f.storage.version).toBe(3);
  });

  it.each([5000, 5001])('waits for rescue publication before recovering %i pending deletes', async (size) => {
    const f = await fixture();
    const file = await f.file('backlogged-rescue.txt', 'old backup still local');
    const baseline = (await f.engine().run([file])).manifest;
    const pending = removedVersion(baseline.entries[file.entry.path]!);
    const oldKey = pending.key;
    const unrelated = Array.from({ length: size - 1 }, (_, index) => opaqueKey(index));
    const remote = { ...baseline, entries: {}, pendingDeleted: [pending, ...unrelated.map((key) => absentFileTombstone(f.root, key))] };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
    f.storage.version += 1;
    f.clock.date = new Date(start + 7 * dayMs);

    f.storage.failManifest = true;
    const sync = f.engine();
    const failed = await sync.run([file], undefined, f.completeScan);
    expect(failed.uploaded).toBe(0);
    expect(failed.failed).toEqual([{ path: MANIFEST_OBJECT_KEY, error: 'Manifest save failed: Manifest commit unavailable' }]);
    const pendingKeys = [oldKey, ...unrelated];
    expect(f.commits.flatMap(({ deleted }) => deleted).filter((key) => pendingKeys.includes(key))).toEqual([]);
    expect(f.objects.has(oldKey)).toBe(true);

    f.storage.failManifest = false;
    const recovered = await sync.run([file], undefined, f.completeScan);
    expect(recovered.failed).toEqual([]);
    expect(recovered.uploaded).toBe(1);
    expect(recovered.manifest.pendingDeleted).toEqual(remote.pendingDeleted);
    expect(f.events.lastIndexOf('manifest-applied')).toBeLessThan(f.events.lastIndexOf('deleted'));
    expect(f.commits.flatMap(({ deleted }) => deleted).filter((key) => pendingKeys.includes(key))).toEqual(pendingKeys);
    expect(f.objects.has(oldKey)).toBe(false);
  });

  it('migrates an oversized legacy backlog of opaque keys while publishing new files', async () => {
    const f = await fixture();
    const file = await f.file('opaque-backlog.txt', 'could be in the backlog');
    const pendingDeleted = Array.from({ length: 5001 }, (_, index) => opaqueKey(index));
    const remote = { version: 2, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
    f.storage.version = 1;

    const migrated = await f.engine().run([file]);
    expect(migrated.warnings).toEqual(['pending-delete-limit']);
    expect(migrated.manifest.version).toBe(4);
    expect(migrated.manifest.pendingDeleted).toEqual(pendingDeleted.map((key) => tombstone(key)));
    expect(migrated.uploaded).toBe(1);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
  });

  it('retries CAS and preserves uploads when the competing manifest adds more than 5000 pending deletes', async () => {
    const f = await fixture();
    const pendingDeleted = Array.from({ length: 5001 }, (_, index) => absentFileTombstone(f.root, opaqueKey(index)));
    const remote: Manifest = { version: 3, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted };
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, remote)));
      f.storage.version += 1;
    };
    const file = await f.file('peer-backlog.txt', 'local upload');
    const sync = f.engine();

    const published = await sync.run([file]);
    expect(published.warnings).toEqual(['pending-delete-limit']);
    expect(published.failed).toEqual([]);
    expect(published.uploaded).toBe(1);
    expect(published.manifest.pendingDeleted).toEqual(pendingDeleted);
    expect(f.commits.filter(({ manifest }) => manifest)).toHaveLength(2);
    expect(f.storage.version).toBe(2);
    expect(await vaultCrypto.decryptJson<Manifest>(f.key, f.objects.get(MANIFEST_OBJECT_KEY)!)).toEqual(published.manifest);
    const key = f.commits[0]!.uploaded[0]!;
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(key)).toBe(true);

    f.clock.date = new Date(start + 7 * dayMs);
    const restarted = f.engine();
    const recovered = await restarted.run([file], undefined, f.completeScan);
    expect(recovered.failed).toEqual([]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual(pendingDeleted.map(({ key }) => key));
    expect(f.objects.has(key)).toBe(true);
    expect((await restarted.run([file])).manifest.pendingDeleted).toBeUndefined();
    expect(recovered.manifest.entries[file.entry.path]?.objectKey).toBe(key);
  });

  it.each([0, 3_600_000, dayMs])('keeps history past current grace when superseded %i ms after missingSince', async (offset) => {
    const f = await fixture();
    const filePath = '/missing-with-history';
    const uploadedAt = new Date(start - dayMs).toISOString();
    const version = { size: 1, mtimeMs: 0, sha256: '0'.repeat(64), uploadedAt };
    const older = { ...version, objectKey: 'older-key', supersededAt: new Date(start - 1).toISOString() };
    const retained = { ...version, objectKey: 'retained-key', supersededAt: new Date(start + offset).toISOString() };
    const entry = {
      ...version, path: filePath, objectKey: 'current-key', missingSince: new Date(start).toISOString(),
      versions: [retained, older],
    };
    const manifest: Manifest = { version: 1, generatedAt: uploadedAt, retentionDays: 7, entries: { [filePath]: entry } };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    for (const { objectKey } of [entry, older, retained]) f.objects.set(objectKey, Buffer.alloc(1));
    const sync = f.engine();

    f.clock.date = new Date(start + 7 * dayMs);
    const graceExpired = await sync.run([]);
    expect(graceExpired.failed).toEqual([]);
    expect(graceExpired.manifest.entries[filePath]).toEqual({ ...entry, versions: [retained] });
    expect(graceExpired.manifest.pendingDeleted).toEqual([removedVersion({ ...older, path: filePath }, graceExpired.manifest.generatedAt)]);
    expect(f.objects.has(older.objectKey)).toBe(true);
    expect(f.objects.has(retained.objectKey)).toBe(true);
    expect(f.objects.has(entry.objectKey)).toBe(true);

    f.clock.date = new Date(start + 7 * dayMs + offset);
    expect((await sync.run([])).manifest.entries[filePath]?.versions).toEqual([retained]);
    f.clock.date = new Date(f.clock.date.getTime() + 1);
    const expired = await sync.run([]);
    expect(expired.failed).toEqual([]);
    expect(expired.manifest.entries[filePath]).toBeUndefined();
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(expired.manifest.pendingDeleted?.map(({ key }) => key)).toEqual([older.objectKey, retained.objectKey, entry.objectKey]);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await sync.run([], undefined, f.completeScan);
    expect(f.commits.at(-1)?.deleted).toEqual([older.objectKey, retained.objectKey, entry.objectKey]);
  });

  it('preserves the past deletion interval when the same contents reappear', async () => {
    const f = await fixture();
    const file = await f.file('reappeared.txt', 'unchanged content');
    const sync = f.engine({ retentionDays: 7 });
    await sync.run([file]);
    f.clock.date = new Date(start + dayMs);
    await sync.run([]);
    f.clock.date = new Date(start + 3 * dayMs);
    expect((await sync.run([file])).uploaded).toBe(1);
    const dest = path.join(f.root, 'restore-reappeared');
    expect((await sync.restore(dest, { asOf: new Date(start) })).restored).toBe(1);
    for (const time of [start + dayMs, start + 2 * dayMs, start + 3 * dayMs - 1]) {
      const gapDest = path.join(f.root, `restore-reappeared-${time}`);
      expect(await sync.restore(gapDest, { asOf: new Date(time) })).toEqual({
        restored: 0, skipped: [{ path: file.entry.path, reason: 'deleted-at-that-time' }],
      });
    }
    const currentDest = path.join(f.root, 'restore-reappeared-current');
    expect(await sync.restore(currentDest, { asOf: f.clock.date })).toEqual({ restored: 1 });
    expect((await sync.restore(dest, { asOf: new Date(start - 8 * dayMs) })).skipped).toEqual([
      { path: file.entry.path, reason: 'outside-retention' },
    ]);
  });

  it('restores the former contents after reappearance with a skewed legacy missing timestamp', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const file = await f.file('legacy-reappearance.txt', 'original contents');
    const filePath = file.entry.path;
    const { manifest } = await sync.run([file]);
    const original = manifest.entries[filePath];
    const legacy: Manifest = {
      ...manifest,
      version: 2,
      entries: { [filePath]: { ...original, missingSince: new Date(start - 5 * 60_000).toISOString() } },
    };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, legacy)));

    f.clock.date = new Date(start + dayMs);
    const replacement = await f.file('legacy-reappearance.txt', 'replacement contents');
    const result = await sync.run([replacement]);
    expect(result).toMatchObject({ uploaded: 1, failed: [] });
    const dest = path.join(f.root, 'restored-legacy');
    expect(await sync.restore(dest, { asOf: original.uploadedAt })).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('original contents');
    expect(result.manifest.entries[filePath].versions?.[0]).not.toHaveProperty('deletedAt');
  });

  it.each(['same content', 'replacement content'])('keeps the former version for 24 hours when a file reappears with %s at zero retention', async (contents) => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 0 });
    const file = await f.file('zero-retention-reappearance.txt', 'same content');
    const original = (await sync.run([file])).manifest.entries[file.entry.path];
    f.clock.date = new Date(start + dayMs);
    await sync.run([]);
    const dest = path.join(f.root, 'restore-zero-retention');
    expect((await sync.restore(dest, { asOf: f.clock.date })).skipped).toEqual([
      { path: file.entry.path, reason: 'deleted-at-that-time' },
    ]);

    const reappearedAt = start + 4 * dayMs;
    f.clock.date = new Date(reappearedAt);
    const replacement = await f.file('zero-retention-reappearance.txt', contents);
    const reappeared = await sync.run([replacement]);
    expect(reappeared.failed).toEqual([]);
    expect(reappeared.uploaded).toBe(1);
    const current = reappeared.manifest.entries[file.entry.path];
    expect(current.objectKey).not.toBe(original.objectKey);
    expect(current.uploadedAt).toBe(f.clock.date.toISOString());
    expect(current.missingSince).toBeUndefined();
    expect(current.versions).toMatchObject([{ objectKey: original.objectKey, supersededAt: f.clock.date.toISOString() }]);
    expect(f.objects.has(original.objectKey)).toBe(true);
    expect(await sync.restore(dest, { asOf: f.clock.date })).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, file.entry.path), 'utf8')).toBe(contents);

    f.clock.date = new Date(reappearedAt + dayMs);
    expect((await sync.run([replacement])).manifest.entries[file.entry.path].versions).toHaveLength(1);
    const formerDest = path.join(f.root, 'restore-former-zero-retention');
    expect(await sync.restore(formerDest, { asOf: new Date(start + dayMs - 1) })).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(formerDest, file.entry.path), 'utf8')).toBe('same content');
    f.clock.date = new Date(reappearedAt + dayMs + 1);
    const pruned = await sync.run([replacement]);
    expect(pruned.failed).toEqual([]);
    expect(pruned.manifest.entries[file.entry.path].versions).toBeUndefined();
    expect(f.objects.has(original.objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await sync.run([replacement], undefined, f.completeScan);
    expect(f.objects.has(original.objectKey)).toBe(false);
  });

  it('uses configured retention when explaining restore skips', async () => {
    const f = await fixture();
    const zero = f.engine({ retentionDays: 0 });
    const seven = f.engine({ retentionDays: 7 });
    const file = await f.file('configured-retention.txt', 'contents');
    const dest = path.join(f.root, 'restore-configured');
    const asOf = new Date(start - 1);
    const skipped = (reason: string) => [{ path: file.entry.path, reason }];
    await zero.run([file]);
    expect((await seven.restore(dest, { asOf })).skipped).toEqual(skipped('before-history'));
    await seven.run([file]);
    expect((await zero.restore(dest, { asOf })).skipped).toEqual(skipped('outside-retention'));
  });

  it('inherits the remote retention setting and purges all past versions when switching to zero', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const first = await f.file('option.txt', 'v1');
    await sync.run([first]);
    f.clock.date = new Date(start + dayMs);
    const second = await f.file('option.txt', 'v2 replacement');
    const nextDevice = f.engine();
    const inherited = await nextDevice.run([second]);
    expect(inherited.manifest.retentionDays).toBe(7);
    expect(inherited.retainedVersionBytes).toBe(2);
    const previousKey = inherited.manifest.entries[first.entry.path].versions![0].objectKey;
    f.clock.date = new Date(start + 2 * dayMs + 1);
    const switched = await f.engine({ retentionDays: 0 }).run([second]);
    expect(switched.manifest.retentionDays).toBe(0);
    expect(switched.manifest.entries[first.entry.path].versions).toBeUndefined();
    expect(f.objects.has(previousKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await nextDevice.run([second], undefined, f.completeScan);
    expect(f.objects.has(previousKey)).toBe(false);
    expect(f.commits.at(-1)?.deleted).toEqual([previousKey]);
    expect(() => f.engine({ retentionDays: 1 as RetentionDays })).toThrow(RangeError);
  });

  it('updates retention on an existing manifest after its last file is deleted', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 0, graceDays: 0 });
    const file = await f.file('last-file.txt', 'last file');
    await sync.run([file]);
    await sync.run([]);
    expect((await sync.run([])).manifest.entries).toEqual({});
    const version = f.storage.version;
    const before = f.commits.length;
    expect((await f.engine({ retentionDays: 7 }).run([])).manifest.retentionDays).toBe(7);
    expect(f.storage.version).toBe(version + 1);
    expect(f.commits.slice(before).filter(({ manifest }) => manifest))
      .toEqual([{ uploaded: [], deleted: [], manifest: expect.any(Object) }]);
  });

  it('keeps a deleted file restorable for the retention grace even with graceDays zero', async () => {
    const f = await fixture();
    const sync = f.engine({ graceDays: 0, retentionDays: 7 });
    const older = await f.file('deleted.txt', 'older');
    await sync.run([older]);
    f.clock.date = new Date(start + dayMs);
    const local = await f.file('deleted.txt', 'still restorable');
    const filePath = local.entry.path;
    const initial = (await sync.run([local])).manifest.entries[filePath];
    f.clock.date = new Date(start + dayMs + 1);
    const missing = await sync.run([]);
    expect(missing.manifest.entries[filePath].missingSince).toBe(f.clock.date.toISOString());
    f.clock.date = new Date(start + 8 * dayMs);
    expect((await sync.run([])).manifest.entries[filePath]).toBeDefined();
    const dest = path.join(f.root, 'restore-deleted');
    expect(await sync.restore(dest, undefined, initial.uploadedAt)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('still restorable');
    expect(await sync.restore(dest, { asOf: missing.manifest.entries[filePath]!.missingSince })).toEqual({
      restored: 0, skipped: [{ path: filePath, reason: 'deleted-at-that-time' }],
    });
    f.clock.date = new Date(start + 8 * dayMs + 1);
    expect((await sync.run([])).manifest.entries[filePath]).toBeUndefined();
    const deleted = [initial.objectKey, initial.versions![0].objectKey];
    expect(deleted.every((key) => f.objects.has(key))).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await sync.run([], undefined, f.completeScan);
    expect(f.commits.at(-1)?.deleted).toEqual(expect.arrayContaining(deleted));
    expect(deleted.every((key) => !f.objects.has(key))).toBe(true);
  });

  it('adopts the manifest, keeps superseded data for twenty-four hours in zero-day mode, then removes it', async () => {
    const f = await fixture();
    const sync = f.engine();
    const first = await f.file('zero.txt', 'first');
    const previous = (await sync.run([first])).manifest.entries[first.entry.path];
    const after = await f.file('zero.txt', 'replacement');
    const second = await sync.run([after]);
    expect(second.manifest.retentionDays).toBe(0);
    expect(second.manifest.entries[first.entry.path].versions).toHaveLength(1);
    expect(second.retainedVersionBytes).toBe(previous.size);
    expect(f.objects.has(previous.objectKey)).toBe(true);

    f.clock.date = new Date(start + dayMs + 1);
    const pruned = await sync.run([after]);
    expect(pruned.manifest.entries[first.entry.path].versions).toBeUndefined();
    expect(f.objects.has(previous.objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await sync.run([after], undefined, f.completeScan);
    expect(f.events.at(-1)).toBe('deleted');
    expect(f.objects.has(previous.objectKey)).toBe(false);
  });

  it.each(['failed commit', 'conflict limit'] as const)('preserves restorable data across a %s and retries cleanup on success', async (mode) => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 0 });
    const first = await f.file('retry.txt', 'original');
    const old = (await sync.run([first])).manifest.entries[first.entry.path];
    f.storage.failManifest = mode === 'failed commit';
    f.storage.conflicts = mode === 'conflict limit' ? 5 : 0;
    const next = await f.file('retry.txt', 'new replacement');
    const commitStart = f.commits.length;
    const failed = await sync.run([next]);
    expect(failed.failed.map(({ path }) => path)).toContain(MANIFEST_OBJECT_KEY);
    expect(failed.manifest.entries[first.entry.path].objectKey).toBe(old.objectKey);
    expect(f.commits.slice(commitStart).filter(({ manifest }) => manifest)).toHaveLength(mode === 'conflict limit' ? 5 : 1);
    const attemptedKey = f.commits[commitStart]!.uploaded[0]!;
    const abandonedStagingKey = f.commits.slice(commitStart).reverse().find(({ manifest }) => manifest)?.manifest?.stagingKey;
    expect(abandonedStagingKey).toMatch(/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(attemptedKey)).toBe(true);
    const dest = path.join(f.root, 'retry-restore');
    expect(await sync.restore(dest)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, first.entry.path), 'utf8')).toBe('original');

    f.storage.failManifest = false;
    // Keep the still-published current and recover the interrupted upload into history.
    const originalAgain = await f.file('retry.txt', 'original');
    const adopted = await sync.run([originalAgain]);
    expect(adopted.uploaded).toBe(1);
    expect(adopted.manifest.entries[originalAgain.entry.path].versions?.map(({ objectKey }) => objectKey)).toEqual([attemptedKey]);
    expect(f.objects.has(old.objectKey)).toBe(true);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([abandonedStagingKey]);
    const replacement = await f.file('retry.txt', 'new replacement');
    const recovered = await sync.run([replacement]);
    expect(recovered.failed).toEqual([]);
    expect(recovered.manifest.entries[first.entry.path].versions?.map(({ objectKey }) => objectKey)).toEqual([old.objectKey, attemptedKey]);
    expect(f.objects.has(old.objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + dayMs + 1);
    const afterAdvance = await sync.run([replacement]);
    expect(afterAdvance.failed).toEqual([]);
    expect(f.objects.has(old.objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await sync.run([replacement], undefined, f.completeScan);
    expect(f.commits.at(-1)?.deleted).toEqual([old.objectKey, attemptedKey]);
    expect(f.objects.has(old.objectKey)).toBe(false);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([abandonedStagingKey, old.objectKey, attemptedKey]);
    expect(f.objects.has(attemptedKey)).toBe(false);
    expect(f.objects.has(afterAdvance.manifest.entries[first.entry.path].objectKey)).toBe(true);
  });

  it('rechecks references on a conflict and protects keys still used by the adopted manifest', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 0 });
    const first = await f.file('conflict.txt', 'initial');
    const baseline = (await sync.run([first])).manifest;
    const old = baseline.entries[first.entry.path];
    f.clock.date = new Date(start + 7 * dayMs);
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      const other = '/other-device/moved.txt';
      const latest: Manifest = {
        ...baseline, retentionDays: 7, pendingDeleted: [removedVersion(old)],
        entries: { [other]: { ...old, path: other } },
      };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, latest)));
      f.storage.version += 1;
    };
    const second = await f.file('conflict.txt', 'updated version');
    const merged = await sync.run([second]);
    expect(merged.failed).toEqual([]);
    expect(merged.manifest.retentionDays).toBe(0);
    expect(merged.manifest.entries['/other-device/moved.txt'].objectKey).toBe(old.objectKey);
    expect(f.objects.has(old.objectKey)).toBe(true);
    expect(f.commits.every(({ deleted }) => deleted.length === 0)).toBe(true);
  });

  it('keeps expired history restorable until the pruning manifest is applied', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const first = await f.file('prune.txt', 'original');
    const old = (await sync.run([first])).manifest.entries[first.entry.path];
    f.clock.date = new Date(start + dayMs);
    const second = await f.file('prune.txt', 'replacement');
    await sync.run([second]);
    f.clock.date = new Date(start + 9 * dayMs);
    f.storage.failManifest = true;
    const failed = await sync.run([second]);
    expect(failed.failed.map(({ path }) => path)).toContain(MANIFEST_OBJECT_KEY);
    expect(failed.retainedVersionBytes).toBe(old.size);
    expect(f.commits.every(({ deleted }) => deleted.length === 0)).toBe(true);
    const dest = path.join(f.root, 'failed-prune-restore');
    expect(await sync.restore(dest, undefined, old.uploadedAt)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, first.entry.path), 'utf8')).toBe('original');

    f.storage.failManifest = false;
    expect((await sync.run([second])).retainedVersionBytes).toBe(0);
    expect(f.objects.has(old.objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await sync.run([second], undefined, f.completeScan);
    expect(f.commits.at(-1)?.deleted).toEqual([old.objectKey]);
    expect(f.objects.has(old.objectKey)).toBe(false);
  });

  it('keeps the other device’s version of the same path when rebasing an update after a conflict', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const first = await f.file('concurrent.txt', 'original');
    const filePath = first.entry.path;
    const old = (await sync.run([first])).manifest.entries[filePath];
    f.clock.date = new Date(start + dayMs);
    const local = await f.file('concurrent.txt', 'local update');
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      f.clock.date = new Date(start + 2 * dayMs);
      const remote = await f.file('concurrent.txt', 'other device update');
      expect((await f.engine().run([remote])).failed).toEqual([]);
      f.clock.date = new Date(start + 3 * dayMs);
      f.clock.monotonicMs += 2 * dayMs;
    };
    const merged = await sync.run([local]);
    expect(merged.failed).toEqual([]);
    const entry = merged.manifest.entries[filePath];
    expect(entry.versions?.map(({ size }) => size)).toEqual([Buffer.byteLength('other device update'), old.size]);
    expect(entry.versions?.[1].objectKey).toBe(old.objectKey);
    const dest = path.join(f.root, 'conflict-restore');
    expect(await sync.restore(dest, undefined, new Date(start + 2 * dayMs))).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('other device update');
    const currentDest = path.join(f.root, 'conflict-restore-current');
    expect(await sync.restore(currentDest, undefined, f.clock.date)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(currentDest, filePath), 'utf8')).toBe('local update');
  });

  it.each([0, 7] as const)('preserves a newly observed missing marker on CAS retry at %i retention days', async (retentionDays) => {
    const f = await fixture();
    const sync = f.engine({ retentionDays });
    const first = await f.file('still-in-stale-scan.txt', 'same contents');
    const filePath = first.entry.path;
    const baseline = (await sync.run([first])).manifest;
    const key = baseline.entries[filePath].objectKey;
    const additional = await f.file('additional.txt', 'another local upload');
    f.storage.conflicts = 1;
    const missingSince = new Date(start + dayMs).toISOString();
    f.storage.onConflict = async () => {
      baseline.entries[filePath].missingSince = missingSince;
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, baseline)));
      f.storage.version += 1;
    };

    const merged = await sync.run([first, additional]);
    expect(merged.failed).toEqual([]);
    expect(merged.manifest.entries[additional.entry.path]).toBeDefined();
    expect(merged.manifest.entries[filePath]).toMatchObject({ objectKey: key, missingSince });

    f.clock.date = new Date(start + 2 * dayMs + 1);
    const rescanned = await f.file('still-in-stale-scan.txt', 'same contents');
    const next = await sync.run([rescanned, additional]);
    expect(next.failed).toEqual([]);
    expect(next.manifest.entries[filePath].missingSince).toBeUndefined();
    expect(next.manifest.entries[filePath].objectKey).not.toBe(key);
    expect(next.manifest.entries[filePath].uploadedAt).toBe(f.clock.date.toISOString());
    expect(next.uploaded).toBe(1);
    expect(next.manifest.entries[filePath].versions).toMatchObject([{ objectKey: key, supersededAt: f.clock.date.toISOString() }]);
    expect(f.objects.has(key)).toBe(true);
  });

  it('uses separate device state and records unchanged paths even without a manifest write', async () => {
    const f = await fixture();
    const stateA = createMemoryStateStore();
    const stateB = createMemoryStateStore();
    const syncA = f.engine({ stateStore: stateA });
    const syncB = f.engine({ stateStore: stateB, graceDays: 1 });
    const aOnly = await f.file('a-only.txt', 'A alone');
    const shared = await f.file('shared.txt', 'confirmed by B');
    const aPath = aOnly.entry.path;
    const bPath = shared.entry.path;
    await syncA.run([shared, aOnly]);
    const commitCount = f.commits.length;
    expect(await syncB.plan([shared])).toMatchObject([{ path: bPath, action: 'unchanged' }]);
    await syncB.run([shared]);
    expect(f.commits).toHaveLength(commitCount);
    expect((await stateA.load()).knownPaths).toEqual([aPath, bPath].sort());
    expect((await stateB.load()).knownPaths).toEqual([bPath]);
    expect(await syncB.plan([])).toMatchObject([{ path: bPath, action: 'mark-missing' }]);
    const missing = await syncB.run([]);
    expect(missing.manifest.entries[aPath].missingSince).toBeUndefined();
    expect(missing.manifest.entries[bPath].missingSince).toBe(f.clock.date.toISOString());
    f.clock.date = new Date(start + 2 * dayMs);
    expect(await syncB.plan([])).toMatchObject([{ path: bPath, action: 'delete-expired' }]);
    const removed = await syncB.run([]);
    expect(removed.manifest.entries[aPath].missingSince).toBeUndefined();
    expect(removed.manifest.entries[bPath]).toBeUndefined();
    expect(f.objects.has(removed.manifest.entries[aPath].objectKey)).toBe(true);
    expect(f.objects.has(missing.manifest.entries[bPath].objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await syncB.run([], undefined, f.completeScan);
    expect(f.objects.has(missing.manifest.entries[bPath].objectKey)).toBe(false);
  });

  it('hashes an unknown path even when another device has matching size and mtime', async () => {
    const f = await fixture();
    const stateA = createMemoryStateStore();
    const stateB = createMemoryStateStore();
    const syncA = f.engine({ stateStore: stateA });
    const first = await f.file('same-shape.txt', 'device-a!');
    const sharedMtime = new Date(start);
    await utimes(first.entry.path, sharedMtime, sharedMtime);
    first.entry.mtimeMs = (await stat(first.entry.path)).mtimeMs;
    await syncA.run([first]);
    const second = await f.file('same-shape.txt', 'device-b!');
    await utimes(second.entry.path, sharedMtime, sharedMtime);
    second.entry.mtimeMs = (await stat(second.entry.path)).mtimeMs;
    const syncB = f.engine({ stateStore: stateB });
    expect(second.entry.size).toBe(first.entry.size);
    expect(second.entry.mtimeMs).toBe(first.entry.mtimeMs);
    expect(await syncB.plan([second])).toMatchObject([{ path: second.entry.path, action: 'upload' }]);
    expect((await stateB.load()).knownPaths).toEqual([]);
  });

  it('clears a missing marker after an updated file reappears and reports a state write failure nonfatally', async () => {
    const f = await fixture();
    const state = createMemoryStateStore();
    const sync = f.engine({ stateStore: state, retentionDays: 7 });
    const original = await f.file('return.txt', 'old');
    await sync.run([original]);
    expect((await sync.run([])).manifest.entries[original.entry.path].missingSince).toBeDefined();
    const updated = await f.file('return.txt', 'newly returned');
    const other = f.engine({ stateStore: {
      load: () => state.load(),
      async save(value) {
        if (!value.unpublishedUploads?.length) throw new Error('Final state save failed');
        await state.save(value);
      },
    } });
    const result = await other.run([updated]);
    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[original.entry.path].missingSince).toBeUndefined();
    expect(result.failed).toEqual([{ path: '<sync-state>', error: 'Sync state save failed' }]);
    expect(await other.restore(path.join(f.root, 'restored'))).toEqual({ restored: 1 });
  });

  it('does not treat a present non-user skip as missing, even long after the grace period', async () => {
    const f = await fixture();
    const state = createMemoryStateStore();
    const sync = f.engine({ stateStore: state, retentionDays: 0, graceDays: 0 });
    const backedUp = await f.file('classification-flap.txt', 'backed up contents');
    const initial = await sync.run([backedUp]);
    const key = initial.manifest.entries[backedUp.entry.path]!.objectKey;
    const skipped = {
      ...backedUp,
      classification: { ...backedUp.classification, verdict: 'skip' as const, reason: 'heuristic' as const },
    };

    f.clock.date = new Date(start + 40 * dayMs);
    const result = await sync.run([skipped]);
    expect(result.failed).toEqual([]);
    expect(result.uploaded).toBe(0);
    expect(result.manifest.entries[backedUp.entry.path]).toMatchObject({ objectKey: key });
    expect(result.manifest.entries[backedUp.entry.path]!.missingSince).toBeUndefined();
    expect(f.objects.has(key)).toBe(true);
    expect((await state.load()).knownPaths).toEqual([backedUp.entry.path]);
  });

  it('does not learn a skipped path backed up only by another device', async () => {
    const f = await fixture();
    const file = await f.file('other-device-only.txt', 'device B contents');
    const filePath = file.entry.path;
    const backedUp = await f.engine().run([file]);
    const stateC = createMemoryStateStore();
    const deviceC = f.engine({ stateStore: stateC, graceDays: 0 });
    const skipped = { ...file, classification: { ...file.classification, verdict: 'skip' as const, reason: 'heuristic' as const } };

    expect((await deviceC.run([skipped])).failed).toEqual([]);
    expect((await stateC.load()).knownPaths).toEqual([]);
    await rm(filePath);
    f.clock.date = new Date(start + 40 * dayMs);
    expect(await deviceC.plan([])).toEqual([]);
    const absent = await deviceC.run([]);
    expect(absent.failed).toEqual([]);
    expect(absent.manifest.entries[filePath]).toEqual(backedUp.manifest.entries[filePath]);
    expect(f.objects.has(backedUp.manifest.entries[filePath].objectKey)).toBe(true);
  });

  it('keeps explicit user exclusion deletion-eligible while protecting other skip reasons', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 0, graceDays: 0 });
    const backedUp = await f.file('explicitly-excluded.txt', 'backed up contents');
    await sync.run([backedUp]);
    const excluded = {
      ...backedUp,
      classification: { ...backedUp.classification, verdict: 'skip' as const, reason: 'user-rule' as const },
    };

    const marked = await sync.run([excluded]);
    expect(marked.manifest.entries[backedUp.entry.path]!.missingSince).toBeDefined();
    const removed = await sync.run([excluded]);
    expect(removed.manifest.entries[backedUp.entry.path]).toBeUndefined();
  });

  it('ignores an LLM skip for an already backed-up file and uploads its current contents', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 0 });
    const before = await f.file('llm-reclassification.txt', 'original contents');
    const initial = await sync.run([before]);
    const originalKey = initial.manifest.entries[before.entry.path]!.objectKey;
    const changed = await f.file('llm-reclassification.txt', 'changed contents');
    const llmSkip = {
      ...changed,
      classification: { ...changed.classification, verdict: 'skip' as const, reason: 'llm' as const, confidence: 0.99 },
    };

    const result = await sync.run([llmSkip]);
    expect(result.failed).toEqual([]);
    expect(result.uploaded).toBe(1);
    const entry = result.manifest.entries[changed.entry.path]!;
    expect(entry.objectKey).not.toBe(originalKey);
    expect(entry.versions?.map(({ objectKey }) => objectKey)).toEqual([originalKey]);
    expect(f.objects.has(originalKey)).toBe(true);
  });

  it('keeps an LLM-skipped copy from registering on a second device', async () => {
    const f = await fixture();
    const stateA = createMemoryStateStore();
    const stateB = createMemoryStateStore();
    const deviceA = f.engine({ stateStore: stateA });
    const deviceB = f.engine({ stateStore: stateB, graceDays: 0 });
    const file = await f.file('shared.blob', 'shared contents');
    const filePath = file.entry.path;
    const original = (await deviceA.run([file])).manifest.entries[filePath];
    const llmSkip = {
      ...file, classification: { ...file.classification, verdict: 'skip' as const, reason: 'llm' as const },
    };
    expect(await deviceA.run([llmSkip])).toMatchObject({ uploaded: 0, failed: [] });
    expect((await stateA.load()).knownPaths).toEqual([filePath]);
    expect(await deviceB.run([llmSkip])).toMatchObject({ uploaded: 0, failed: [] });
    expect((await stateB.load()).knownPaths).toEqual([]);
    await rm(filePath);

    expect(await deviceB.plan([], f.completeScan)).toEqual([]);
    const after = await deviceB.run([], undefined, f.completeScan);
    expect(after.manifest.entries[filePath]).toEqual(original);
    expect(f.objects.has(original.objectKey)).toBe(true);
  });

  it.each([false, true])('retains LLM-skip protection after an interrupted publication (applied: %s)', async (applied) => {
    const f = await fixture();
    const name = 'protected-peer-backup.blob';
    const original = await f.file(name, 'peer version');
    await f.engine().run([original]);
    f.clock.date = new Date(start + dayMs);
    const local = await f.file(name, 'different contents on the second device');
    const llmSkip = {
      ...local, classification: { ...local.classification, verdict: 'skip' as const, reason: 'llm' as const },
    };
    const api: VaultApiClient = {
      ...f.api,
      async commit(uploaded, deleted, manifest, ...rest) {
        if (!manifest) return f.api.commit(uploaded, deleted, manifest, ...rest);
        if (applied) await f.api.commit(uploaded, deleted, manifest, ...rest);
        throw new Error('Manifest response lost');
      },
    };
    const interrupted = f.engine({ api, stateStore: createFileStateStore(f.root, 'second-device') });
    expect((await interrupted.run([llmSkip])).failed).toMatchObject([{ path: MANIFEST_OBJECT_KEY }]);
    await rm(local.entry.path);

    const stateStore = createFileStateStore(f.root, 'second-device');
    const restarted = f.engine({ stateStore });
    const recovered = await restarted.run([], undefined, f.completeScan);
    expect(recovered).toMatchObject({ uploaded: 1, failed: [] });
    expect(recovered.manifest.entries[local.entry.path].missingSince).toBeUndefined();
    expect((await stateStore.load()).knownPaths).toEqual([]);
  });

  it('restores a peer version after rebasing with the clock from a fresh response', async () => {
    const f = await fixture();
    const name = 'clock-conflict.txt';
    const initial = await f.file(name, 'original contents');
    await f.engine().run([initial]);
    const local = await f.file(name, 'local replacement');
    const publicationStart = start + dayMs;
    const peerPublishedAt = publicationStart + 19_000;
    const rebasedAt = publicationStart + 22_000;
    f.clock.date = new Date(publicationStart);
    let firstResponse = true;
    const api: VaultApiClient = {
      ...f.api,
      async downloadUrls(keys) {
        const response = await f.api.downloadUrls(keys);
        if (firstResponse) {
          firstResponse = false;
          f.clock.date = new Date(publicationStart + 20_000);
          f.clock.monotonicMs += 20_000;
        }
        return response;
      },
    };
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      f.clock.date = new Date(peerPublishedAt);
      const peer = await f.file(name, 'peer version published during the delay');
      expect(await f.engine().run([peer])).toMatchObject({ uploaded: 1, failed: [] });
      f.clock.date = new Date(rebasedAt);
      f.clock.monotonicMs += 2_000;
    };

    const sync = f.engine({ api, retentionDays: 7 });
    const result = await sync.run([local]);
    expect(result).toMatchObject({ uploaded: 1, failed: [] });
    expect(result.manifest.entries[local.entry.path].versions?.[0]).toMatchObject({
      uploadedAt: new Date(peerPublishedAt).toISOString(),
      supersededAt: new Date(rebasedAt).toISOString(),
    });
    const destination = path.join(f.root, 'restored-peer-version');
    expect(await sync.restore(destination, { asOf: new Date(peerPublishedAt + 1) })).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(destination, local.entry.path), 'utf8'))
      .toBe('peer version published during the delay');
  });

  it('re-plans an unchanged local file as an upload when a CAS rebase reveals a manifest without it', async () => {
    const f = await fixture();
    const sync = f.engine();
    const local = await f.file('rebase-unchanged.txt', 'still local');
    const baseline = (await sync.run([local])).manifest;
    const oldKey = baseline.entries[local.entry.path]!.objectKey;
    const trigger = await f.file('rebase-trigger.txt', 'forces a manifest write');
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      const withoutLocal: Manifest = { ...baseline, entries: {} };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, withoutLocal)));
      f.storage.version += 1;
    };

    const merged = await sync.run([local, trigger]);
    expect(merged.failed).toEqual([]);
    expect(merged.manifest.entries[trigger.entry.path]).toBeDefined();
    expect(merged.manifest.entries[local.entry.path]).toBeDefined();
    expect(merged.manifest.entries[local.entry.path]!.objectKey).not.toBe(oldKey);
    expect(merged.uploaded).toBe(2);
  });

  it.each([
    { remoteContents: 'newer contents B', trigger: true, existingHistory: false, loseReply: false },
    { remoteContents: 'newer contents B', trigger: false, existingHistory: false, loseReply: false },
    { remoteContents: 'contents A', trigger: false, existingHistory: false, loseReply: false },
    { remoteContents: 'newer contents B', trigger: false, existingHistory: true, loseReply: false },
    { remoteContents: 'newer contents B', trigger: false, existingHistory: false, loseReply: true },
  ])('settles a rescue after two CAS conflicts (remote=$remoteContents, trigger=$trigger, history=$existingHistory, lost reply=$loseReply)', async ({
    remoteContents, trigger, existingHistory, loseReply,
  }) => {
    const f = await fixture();
    const peer = await fixture();
    const remoteSync = peer.engine({ key: f.key });
    const state = createMemoryStateStore();
    const sync = f.engine({ stateStore: state, api: { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      const result = await f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
      if (loseReply && result.manifest?.status === 'applied') throw new Error('Rescue publication reply lost');
      return result;
    } } });
    const local = await f.file('rescued.txt', 'contents A');
    const filePath = local.entry.path;
    const baseline = (await f.engine().run([local])).manifest;
    const original = baseline.entries[filePath]!;
    if (!trigger) {
      // An otherwise unchanged sync still attempts a CAS to upgrade the manifest format.
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, { ...baseline, version: 1 })));
    }
    expect(await sync.plan([local])).toMatchObject([{ path: filePath, action: 'unchanged' }]);
    const candidates = trigger ? [local, await f.file('rescue-trigger.txt', 'forces publication')] : [local];
    const publicationTime = start + 8 * dayMs;
    f.clock.date = new Date(publicationTime);
    if (loseReply) f.storage.serverTimeMs = publicationTime - 60 * 60 * 1000;
    peer.clock.date = new Date(publicationTime - 1);
    if (existingHistory) await remoteSync.run([await peer.file('rescued.txt', 'contents A')]);
    const remoteFile = await peer.file('rescued.txt', remoteContents);
    const remote = await remoteSync.run([remoteFile]);
    expect(remote.failed).toEqual([]);
    const remoteEntry = { ...remote.manifest.entries[remoteFile.entry.path]!, path: filePath };
    for (const { objectKey } of [remoteEntry, ...(remoteEntry.versions ?? [])]) {
      f.objects.set(objectKey, peer.objects.get(objectKey)!);
    }
    const commitStart = f.commits.length;
    f.storage.conflicts = 2;
    f.storage.onConflict = async () => {
      // Publish the peer's snapshots of the same logical path without touching the local source.
      const entries = f.storage.conflicts === 1 ? {} : { [filePath]: remoteEntry };
      const enqueuedAt = existingHistory ? undefined : new Date(publicationTime).toISOString();
      const manifest = { ...baseline, entries, pendingDeleted: [removedVersion(original, enqueuedAt)] };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
      f.storage.version += 1;
    };

    const merged = await sync.run(candidates, undefined, f.completeScan);
    const commits = f.commits.slice(commitStart);
    const uploads = commits.flatMap(({ uploaded }) => uploaded);
    expect(uploads).toHaveLength(trigger ? 2 : 1);
    const rescueKey = uploads.at(-1)!;
    const published = await vaultCrypto.decryptJson<Manifest>(f.key, f.objects.get(MANIFEST_OBJECT_KEY)!);
    const saved = published.entries[filePath]!;
    expect(saved.objectKey).toBe(remoteEntry.objectKey);
    expect(await readFile(filePath, 'utf8')).toBe('contents A');
    if (trigger) expect(published.entries[candidates[1].entry.path].objectKey).toBe(uploads[0]);

    const retained = remoteContents !== 'contents A' && !existingHistory;
    expect(commits.filter(({ manifest }) => manifest)).toHaveLength(retained ? 3 : 2);
    expect(f.objects.has(rescueKey)).toBe(retained);
    if (retained) {
      expect(published.generatedAt).toBe(new Date(f.storage.serverTimeMs ?? publicationTime).toISOString());
      expect(saved.versions).toEqual([{
        objectKey: rescueKey, sha256: original.sha256, size: original.size, mtimeMs: original.mtimeMs,
        uploadedAt: original.uploadedAt, supersededAt: published.generatedAt,
        ...(loseReply ? { supersededAtUnverified: true } : {}),
      }]);
    } else {
      expect(saved).toEqual(remoteEntry);
      expect(commits.flatMap(({ deleted }) => deleted)).toEqual(existingHistory ? [original.objectKey, rescueKey] : [rescueKey]);
    }
    expect([...f.objects.keys()].filter((key) => /^manifest-/.test(key))).toEqual([]);
    const dest = path.join(f.root, 'restore-adopted');
    expect(await sync.restore(dest, (candidatePath) => candidatePath === filePath)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe(remoteContents);

    if (loseReply) {
      expect(merged.failed).toEqual([{ path: MANIFEST_OBJECT_KEY, error: 'Manifest save failed: Rescue publication reply lost' }]);
      expect(await state.load()).toMatchObject({
        unpublishedUploads: [[rescueKey, expect.objectContaining({ path: filePath, sha256: original.sha256 })]],
        pendingManifest: commits.at(-1)!.manifest,
      });
      expect(commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    } else {
      expect(merged.failed).toEqual([]);
      expect(merged.uploaded).toBe(Number(trigger) + Number(retained));
      expect((await state.load()).knownPaths.includes(filePath)).toBe(remoteContents === 'contents A');
    }

    const restarted = f.engine({ stateStore: state });
    const remoteScan = { scope: { scannedRoots: [], unreadable: [] } };
    if (loseReply || !retained) {
      f.storage.serverTimeMs = undefined;
      const recovered = await restarted.run([], undefined, remoteScan);
      expect(recovered.failed).toEqual([]);
      expect(recovered.uploaded).toBe(loseReply ? 1 : 0);
      expect(f.objects.has(original.objectKey)).toBe(!existingHistory);
      if (loseReply && retained) expect((await state.load()).knownPaths).not.toContain(filePath);
    }
    expect((await state.load()).unpublishedUploads).toBeUndefined();
    expect((await state.load()).pendingManifest).toBeUndefined();
    if (retained) {
      expect(f.objects.has(original.objectKey)).toBe(true);
      const historyDest = path.join(f.root, 'restore-rescued-history');
      expect(await restarted.restore(historyDest, { filter: (candidatePath) => candidatePath === filePath, asOf: original.uploadedAt }))
        .toEqual({ restored: 1 });
      expect(await readFile(f.restoredPath(historyDest, filePath), 'utf8')).toBe('contents A');

      f.clock.date = new Date(publicationTime + dayMs);
      const otherDevice = f.engine();
      expect((await otherDevice.run([])).manifest.entries[filePath]!.versions?.[0].objectKey).toBe(rescueKey);
      expect(f.objects.has(rescueKey)).toBe(true);
      f.clock.date = new Date(publicationTime + dayMs + 1);
      const pruned = await otherDevice.run([]);
      expect(pruned.failed).toEqual([]);
      expect(pruned.manifest.entries[filePath]).toEqual(remoteEntry);
      expect(f.objects.has(rescueKey)).toBe(true);
      f.clock.date = new Date(publicationTime + 8 * dayMs + 1);
      await otherDevice.run([], undefined, f.completeScan);
      expect(f.objects.has(rescueKey)).toBe(false);
      expect(f.objects.has(remoteEntry.objectKey)).toBe(true);
    }
    f.clock.date = new Date(publicationTime + 8 * dayMs + 1);
    await restarted.run([], undefined, remoteScan);
    if (!existingHistory && !retained) expect(f.objects.has(original.objectKey)).toBe(true);
    await restarted.run([], undefined, { scope: { scannedRoots: [f.root], unreadable: [] } });
    expect(f.objects.has(original.objectKey)).toBe(false);
  });

  it('keeps the old A backup if rescue fails and the competing manifest publishes B', async () => {
    const f = await fixture();
    const local = await f.file('failed-rescue.txt', 'A');
    const unrelated = await f.file('unrelated-pending.txt', 'obsolete backup');
    const baseline = (await f.engine().run([local, unrelated])).manifest;
    const removedA = removedVersion(baseline.entries[local.entry.path]);
    const removedOther = removedVersion(baseline.entries[unrelated.entry.path]);
    const peer = await fixture();
    const peerFile = await peer.file('failed-rescue.txt', 'B');
    const peerBackup = await peer.engine({ key: f.key }).run([peerFile]);
    const remoteB = { ...peerBackup.manifest.entries[peerFile.entry.path], path: local.entry.path };
    f.objects.set(remoteB.objectKey, peer.objects.get(remoteB.objectKey)!);
    f.clock.date = new Date(start + 7 * dayMs);
    f.storage.conflicts = 2;
    f.storage.onConflict = async () => {
      const entries = f.storage.conflicts === 1 ? {} : { [local.entry.path]: remoteB };
      const manifest = { ...baseline, entries, pendingDeleted: [removedA, removedOther] };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
      f.storage.version += 1;
    };
    const sync = f.engine({ api: { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      const result = await f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
      return uploaded.length > 0 && f.storage.conflicts === 1 ? { ...result, rejectedObjectKeys: uploaded } : result;
    } } });
    const trigger = await f.file('failed-rescue-trigger.txt', 'independent upload');

    const result = await sync.run([local, trigger], undefined, f.completeScan);
    expect(result.failed).toEqual([{ path: local.entry.path, error: 'Uploaded object was rejected by the server' }]);
    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[local.entry.path]).toEqual(remoteB);
    const deleted = f.commits.flatMap((commit) => commit.deleted);
    expect(deleted).not.toContain(removedA.key);
    expect(deleted).toContain(removedOther.key);
    expect(f.objects.has(removedA.key)).toBe(true);
    expect(f.objects.has(removedOther.key)).toBe(false);
    expect(f.objects.has(remoteB.objectKey)).toBe(true);
  });

  it.each([false, true])(
    'uses a new publication time or defers a metadata-identical rescue with different bytes (peer current: %s)', async (hasPeer) => {
      const f = await fixture();
      const stateStore = createMemoryStateStore();
      const sync = f.engine({ stateStore });
      const local = await f.file('changed-during-rescue.txt', 'A');
      const filePath = local.entry.path;
      const fixedMtime = new Date(start - dayMs);
      await utimes(filePath, fixedMtime, fixedMtime);
      local.entry.mtimeMs = (await stat(filePath)).mtimeMs;
      const baseline = (await sync.run([local])).manifest;
      const original = baseline.entries[filePath];
      const pending = removedVersion(original);
      const peer = await fixture();
      const peerFile = await peer.file('changed-during-rescue.txt', 'B');
      await utimes(peerFile.entry.path, fixedMtime, fixedMtime);
      peerFile.entry.mtimeMs = (await stat(peerFile.entry.path)).mtimeMs;
      const peerBackup = await peer.engine({ key: f.key }).run([peerFile]);
      const remote = { ...peerBackup.manifest.entries[peerFile.entry.path], path: filePath };
      f.objects.set(remote.objectKey, peer.objects.get(remote.objectKey)!);
      f.clock.date = new Date(start + 7 * dayMs);
      const trigger = await f.file('changed-during-rescue-trigger.txt', 'independent upload');
      f.storage.conflicts = hasPeer ? 2 : 1;
      let conflict = 0;
      f.storage.onConflict = async () => {
        conflict += 1;
        if (conflict === 1) {
          await writeFile(filePath, 'C');
          await utimes(filePath, fixedMtime, fixedMtime);
          expect(await stat(filePath)).toMatchObject({ size: original.size, mtimeMs: original.mtimeMs });
        }
        const entries = conflict === 1 ? {} : { [filePath]: remote };
        const manifest = { ...baseline, entries, pendingDeleted: [pending] };
        f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
        f.storage.version += 1;
      };
      const before = f.commits.length;

      const result = await sync.run([local, trigger]);
      const entry = result.manifest.entries[filePath];
      const attempted = f.commits.slice(before).flatMap(({ uploaded }) => uploaded).at(-1)!;
      if (hasPeer) {
        expect(result.uploaded).toBe(1);
        expect(result.failed).toEqual([{ path: filePath, error: 'Rescue history deferred: original upload time is unavailable' }]);
        expect(entry).toEqual(remote);
        expect(f.objects.has(pending.key)).toBe(true);
        expect(f.objects.has(attempted)).toBe(true);
        const sha256 = createHash('sha256').update('C').digest('hex');
        const createdAt = f.clock.date.toISOString();
        expect((await stateStore.load()).unpublishedUploads).toEqual([[attempted, {
          path: filePath, sha256, size: 1, mtimeMs: local.entry.mtimeMs, createdAt,
        }]]);
        expect(await sync.plan([local, trigger])).toContainEqual(expect.objectContaining({ path: filePath, action: 'upload' }));
        f.clock.date = new Date(f.clock.date.getTime() + 1_000);
        const retry = await f.engine({ stateStore }).run([local, trigger], undefined, f.completeScan);
        expect(retry.failed).toEqual([]);
        expect(retry.uploaded).toBe(1);
        expect(retry.manifest.entries[filePath]).toEqual({ ...remote, versions: [{
          objectKey: attempted, sha256, size: 1, mtimeMs: local.entry.mtimeMs,
          uploadedAt: createdAt, supersededAt: retry.manifest.generatedAt,
        }] });
        expect((await stateStore.load()).unpublishedUploads).toBeUndefined();
        expect(f.objects.has(pending.key)).toBe(false);
      } else {
        expect(result.uploaded).toBe(2);
        expect(result.failed).toEqual([]);
        expect(entry.objectKey).toBe(attempted);
        expect(entry.sha256).not.toBe(original.sha256);
        expect(entry.uploadedAt).toBe(result.manifest.generatedAt);
        expect(entry.uploadedAt).not.toBe(original.uploadedAt);
        const dest = path.join(f.root, 'restore-changed-rescue');
        expect(await sync.restore(dest, (candidatePath) => candidatePath === filePath)).toEqual({ restored: 1 });
        expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('C');
      }
    },
  );

  it('keeps a peer publication and journals a rescue with no original upload time', async () => {
    const f = await fixture();
    const statePath = path.join(f.root, 'rescue-state.json');
    const stateStore = createFileStateStore(statePath);
    const newer = await f.file('no-rescue-origin.txt', 'newer peer version');
    const filePath = newer.entry.path;
    const peer = (await f.engine().run([newer])).manifest;
    const remoteEntry = peer.entries[filePath]!;
    const pendingKey = 'pending-during-deferred-rescue';
    peer.pendingDeleted = [tombstone(pendingKey)];
    f.clock.date = new Date(start + 7 * dayMs);
    f.objects.set(pendingKey, Buffer.alloc(1));
    const missing = { ...peer, entries: {} };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, missing)));
    const local = await f.file('no-rescue-origin.txt', 'older local version');
    const trigger = await f.file('no-rescue-origin-trigger.txt', 'independent upload');
    const commitStart = f.commits.length;
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, peer)));
      f.storage.version += 1;
    };

    const result = await f.engine({ stateStore }).run([local, trigger]);
    const commits = f.commits.slice(commitStart);
    const uploads = commits.flatMap(({ uploaded }) => uploaded);
    const triggerKey = result.manifest.entries[trigger.entry.path]?.objectKey;
    const rescueKey = uploads.find((key) => key !== triggerKey);
    expect(uploads).toHaveLength(2);
    expect(uploads).toContain(triggerKey);
    expect(rescueKey).toBeDefined();
    expect(result.uploaded).toBe(1);
    expect(result.failed).toEqual([{ path: filePath, error: 'Rescue history deferred: original upload time is unavailable' }]);
    expect(result.manifest.entries[filePath]).toEqual(remoteEntry);
    const published = await vaultCrypto.decryptJson<Manifest>(f.key, f.objects.get(MANIFEST_OBJECT_KEY)!);
    expect(published.entries[filePath]).toEqual(remoteEntry);
    expect(commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(pendingKey)).toBe(true);
    expect(f.objects.has(rescueKey!)).toBe(true);
    const journal = [[rescueKey, {
      path: filePath, sha256: createHash('sha256').update('older local version').digest('hex'),
      size: local.entry.size, mtimeMs: local.entry.mtimeMs, createdAt: f.clock.date.toISOString(),
    }]];
    expect((await stateStore.load()).unpublishedUploads).toEqual(journal);

    const restartedStore = createFileStateStore(statePath);
    const restarted = f.engine({ stateStore: restartedStore });
    await restarted.cleanupPendingUploads();
    expect(f.objects.has(rescueKey!)).toBe(true);
    expect((await restartedStore.load()).unpublishedUploads).toEqual(journal);

    // Losing the local journal leaves an orphan but gives cleanup no key to delete.
    await f.engine({ stateStore: createFileStateStore(path.join(f.root, 'lost-state.json')) }).cleanupPendingUploads();
    expect(f.objects.has(rescueKey!)).toBe(true);

    f.clock.date = new Date(f.clock.date.getTime() + 1_000);
    await lockSource(filePath);
    f.storage.failManifest = true;
    const failed = await restarted.run([local, trigger]);
    expect(failed.failed).toEqual([
      { path: filePath, error: 'Source is locked' },
      { path: MANIFEST_OBJECT_KEY, error: 'Manifest save failed: Manifest commit unavailable' },
    ]);
    expect(failed.manifest.entries[filePath]).toEqual(remoteEntry);
    expect(f.objects.has(rescueKey!)).toBe(true);
    expect((await restartedStore.load()).unpublishedUploads).toEqual(journal);

    f.storage.failManifest = false;
    const recovered = await f.engine({ stateStore: createFileStateStore(statePath) }).run([local, trigger]);
    expect(recovered.uploaded).toBe(1);
    expect(recovered.failed).toEqual([{ path: filePath, error: 'Source is locked' }]);
    expect(recovered.manifest.entries[filePath]).toEqual({ ...remoteEntry, versions: [{
      objectKey: rescueKey, sha256: createHash('sha256').update('older local version').digest('hex'),
      size: local.entry.size, mtimeMs: local.entry.mtimeMs,
      uploadedAt: new Date(start + 7 * dayMs).toISOString(), supersededAt: recovered.manifest.generatedAt,
    }] });
    expect(f.objects.has(rescueKey!)).toBe(true);
    expect(f.objects.has(remoteEntry.objectKey)).toBe(true);
    expect((await stateStore.load()).unpublishedUploads).toBeUndefined();
    const dest = path.join(f.root, 'restore-deferred-rescue');
    const asOf = new Date(start + 7 * dayMs);
    expect(await restarted.restore(dest, { asOf, filter: (source) => source === filePath })).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('older local version');
  });

  it.each([undefined, 2] as const)('holds legacy numeric journal entries even in journal format %s', async (journalVersion) => {
    const f = await fixture();
    const key = opaqueKey(1);
    f.objects.set(key, Buffer.alloc(1));
    const stateStore = createMemoryStateStore({
      version: 1, knownPaths: [], updatedAt: f.clock.date.toISOString(), unpublishedUploads: [[key, 1]],
      unpublishedJournalVersion: journalVersion,
    });
    await f.engine({ stateStore }).cleanupPendingUploads();
    expect((await stateStore.load()).unpublishedUploads).toEqual([[key, 'legacy-rescue-unknown']]);
    const recovered = await f.engine({ stateStore }).run([]);
    expect(recovered.failed).toEqual([]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(key)).toBe(true);
  });

  it.each([
    { lostDataReply: false, locked: false },
    { lostDataReply: false, locked: true },
    { lostDataReply: true, locked: true },
  ])('recovers an upload after a conflict and failed reload (lost data reply=$lostDataReply, locked=$locked)', async ({ lostDataReply, locked }) => {
    const f = await fixture();
    const original = await f.file('conflict-reload.txt', 'original contents');
    const baseline = (await f.engine().run([original])).manifest;
    const filePath = original.entry.path;
    f.clock.date = new Date(start + 3000);
    const fixedMtime = new Date(start);
    const peerFile = await f.file('conflict-reload.txt', 'BBBB');
    await utimes(filePath, fixedMtime, fixedMtime);
    peerFile.entry.mtimeMs = (await stat(filePath)).mtimeMs;
    const peer = (await f.engine().run([peerFile])).manifest;
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, baseline)));
    f.storage.version = 1;
    f.clock.date = new Date(start + 2000);
    const contents = 'AAAA';
    const local = await f.file('conflict-reload.txt', contents);
    await utimes(filePath, fixedMtime, fixedMtime);
    local.entry.mtimeMs = (await stat(filePath)).mtimeMs;
    expect(peer.entries[filePath]).toMatchObject({ size: local.entry.size, mtimeMs: local.entry.mtimeMs });
    const statePath = path.join(f.root, 'conflict-reload-state.json');
    const stateStore = createFileStateStore(statePath);
    const commitStart = f.commits.length;
    const journal = {
      path: filePath, sha256: createHash('sha256').update(contents).digest('hex'),
      size: local.entry.size, mtimeMs: local.entry.mtimeMs, createdAt: f.clock.date.toISOString(),
    };
    let readFails = false;
    let loseReply = lostDataReply;
    const api: VaultApiClient = { ...f.api,
      async commit(uploaded, deleted, manifest, deleteBaseVersion) {
        const result = await f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
        if (loseReply && uploaded.length > 0) {
          loseReply = false;
          expect((await stateStore.load()).unpublishedUploads).toEqual([[uploaded[0], { ...journal, dataCommitPending: true }]]);
          throw new Error('Data commit reply lost');
        }
        return result;
      },
      async downloadUrls(keys) {
        if (readFails) {
          readFails = false;
          throw new Error('Failed to reload after conflict');
        }
        return f.api.downloadUrls(keys);
      },
    };
    const interrupted = f.engine({ api, stateStore });
    if (lostDataReply) {
      const result = await interrupted.run([local]);
      expect(result.failed).toEqual([{ path: filePath, error: 'Commit failed: Data commit reply lost' }]);
    }
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      if (f.storage.version !== 1) return;
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, peer)));
      f.storage.version += 1;
      readFails = true;
    };
    const failed = await interrupted.run([local]);
    expect(failed.failed).toEqual([{ path: MANIFEST_OBJECT_KEY, error: 'Manifest save failed: Failed to reload after conflict' }]);
    const uploadKey = f.commits[commitStart].uploaded[0];
    expect((await stateStore.load()).unpublishedUploads).toEqual([[uploadKey, journal]]);
    const dataPuts = f.putKeys.filter((key) => !key.startsWith('manifest-'));

    f.clock.date = new Date(start + 4000);
    if (locked) await lockSource(filePath);
    const restartedStore = createFileStateStore(statePath);
    const restarted = f.engine({ stateStore: restartedStore });
    await restarted.cleanupPendingUploads();
    const recovered = await restarted.run([local]);
    expect(recovered.failed).toEqual(locked ? [{ path: filePath, error: 'Source is locked' }] : []);
    expect(recovered.uploaded).toBe(1);
    expect(recovered.manifest.entries[filePath].objectKey).toBe(peer.entries[filePath].objectKey);
    expect(recovered.manifest.entries[filePath].versions).toContainEqual({
      objectKey: uploadKey, size: journal.size, mtimeMs: journal.mtimeMs, sha256: journal.sha256,
      uploadedAt: journal.createdAt, supersededAt: recovered.manifest.generatedAt,
    });
    expect(f.putKeys.filter((key) => !key.startsWith('manifest-'))).toEqual(dataPuts);
    expect(f.commits.flatMap(({ deleted }) => deleted)).not.toContain(uploadKey);
    expect(f.objects.has(uploadKey)).toBe(true);
    expect((await restartedStore.load()).unpublishedUploads).toBeUndefined();
    const dest = path.join(f.root, 'conflict-reload-restore');
    expect(await restarted.restore(dest, { asOf: journal.createdAt })).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe(contents);

    vi.mocked(open).mockReset();
    f.clock.date = new Date(start + 5000);
    const next = await restarted.run([local]);
    expect(next).toMatchObject({ uploaded: 1, failed: [] });
    expect(next.manifest.entries[filePath].sha256).toBe(journal.sha256);
  });

  it('recovers the new owner’s committed upload after both owners stop before publication', async () => {
    const f = await fixture();
    const first = await f.file('first-owner.txt', 'first backup');
    const second = await f.file('next-owner.txt', 'second backup');
    const statePath = path.join(f.root, 'sync.json');
    const store = () => createFileStateStore(statePath);
    const ageLock = () => {
      const stale = new Date(Date.now() - 601_000);
      return utimes(`${statePath}.lock`, stale, stale);
    };
    let firstKey: string | undefined;
    function pauseAfterCommit(match: (key: string) => boolean) {
      let markCommitted!: (key: string) => void;
      const committed = new Promise<string>((resolve) => { markCommitted = resolve; });
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => { resume = resolve; });
      const api: VaultApiClient = { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
        const receipt = await f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
        if (uploaded.length === 1 && match(uploaded[0])) {
          markCommitted(uploaded[0]);
          await paused;
        }
        return receipt;
      } };
      return { committed, resume, api };
    }
    const firstPause = pauseAfterCommit(() => true);
    const secondPause = pauseAfterCommit((key) => key !== firstKey);
    const runA = f.engine({ api: firstPause.api, stateStore: store() }).run([first]);
    let runB: typeof runA | undefined;
    try {
      firstKey = await Promise.race([firstPause.committed, runA.then(() => { throw new Error('First owner did not pause'); })]);
      await ageLock();
      runB = f.engine({ api: secondPause.api, stateStore: store() }).run([second]);
      const secondKey = await Promise.race([secondPause.committed, runB.then(() => { throw new Error('Second owner did not pause'); })]);
      const journal = await store().load();
      expect(journal.unpublishedUploads).toEqual([
        [firstKey, expect.objectContaining({ path: first.entry.path })],
        [secondKey, expect.objectContaining({ path: second.entry.path, dataCommitPending: true })],
      ]);

      firstPause.resume();
      await expect(runA).rejects.toThrow('Sync state lock was lost');
      expect(await store().load()).toEqual(journal);
      expect(f.storage.version).toBe(0);
      expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);

      await rm(second.entry.path);
      await ageLock();
      const recovery = f.engine({ stateStore: store() });
      const result = await recovery.run([first], undefined, f.completeScan);
      expect(result).toMatchObject({ uploaded: 2, failed: [] });
      expect(result.manifest.entries[second.entry.path]?.objectKey).toBe(secondKey);
      expect(f.putKeys.filter((key) => !key.startsWith('manifest-'))).toEqual([firstKey, secondKey]);
      expect((await store().load()).unpublishedUploads).toBeUndefined();
      const dest = path.join(f.root, 'restored-second-owner');
      expect(await recovery.restore(dest)).toEqual({ restored: 2 });
      expect(await readFile(f.restoredPath(dest, second.entry.path), 'utf8')).toBe('second backup');

      secondPause.resume();
      await expect(runB).rejects.toThrow('Sync state lock was lost');
      expect((await store().load()).unpublishedUploads).toBeUndefined();
    } finally {
      firstPause.resume();
      secondPause.resume();
      await Promise.allSettled(runB ? [runA, runB] : [runA]);
    }
  });

  it.each(['deleted', 'user rule'] as const)('publishes a recovered initial upload with missing grace when its source is %s', async (scenario) => {
    const f = await fixture();
    const file = await f.file('initial-upload.txt', 'backup before the source was removed');
    const statePath = path.join(f.root, 'sync.json');
    const stateStore = createFileStateStore(statePath);
    f.storage.failManifest = true;
    expect(await f.engine({ stateStore, retentionDays: 7 }).run([file], undefined, f.completeScan))
      .toMatchObject({ uploaded: 0, failed: [{ path: MANIFEST_OBJECT_KEY }] });
    const objectKey = f.commits.find(({ uploaded }) => uploaded.length)?.uploaded[0];
    expect(f.objects.has(objectKey!)).toBe(true);
    expect(f.storage.version).toBe(0);

    if (scenario === 'deleted') await rm(file.entry.path);
    const scan = scenario === 'deleted' ? [] : [{
      ...file, classification: { ...file.classification, verdict: 'skip' as const, reason: 'user-rule' as const },
    }];
    f.storage.failManifest = false;
    f.clock.date = new Date(start + dayMs);
    const restartedStore = createFileStateStore(statePath);
    const restarted = f.engine({ stateStore: restartedStore, retentionDays: 7 });
    const taken = await restarted.run(scan, undefined, f.completeScan);
    expect(taken).toMatchObject({ uploaded: 1, failed: [] });
    const missingSince = f.clock.date.toISOString();
    expect(taken.manifest.entries[file.entry.path]).toMatchObject({ objectKey, missingSince });
    expect(await restartedStore.load()).toMatchObject({ knownPaths: [file.entry.path] });
    expect((await restartedStore.load()).unpublishedUploads).toBeUndefined();

    f.clock.date = new Date(start + 8 * dayMs - 1);
    const duringGrace = await restarted.run(scan, undefined, f.completeScan);
    expect(duringGrace.manifest.entries[file.entry.path]?.missingSince).toBe(missingSince);
    f.clock.date = new Date(start + 8 * dayMs);
    const afterGrace = await restarted.run(scan, undefined, f.completeScan);
    expect(afterGrace.manifest.entries[file.entry.path]).toBeUndefined();
    expect(afterGrace.manifest.pendingDeleted).toEqual([removedVersion(taken.manifest.entries[file.entry.path], f.clock.date.toISOString())]);
    expect(f.objects.has(objectKey!)).toBe(true);
  });

  it('sorts multiple recovered versions by superseded time and then by upload time', async () => {
    const f = await fixture();
    const prior = await f.file('history-order.txt', 'previous contents');
    const filePath = prior.entry.path;
    const stateStore = createMemoryStateStore();
    const engine = f.engine({ stateStore, retentionDays: 7 });
    f.clock.date = new Date(start + 5000);
    const initial = await engine.run([prior], undefined, f.completeScan);
    const priorKey = initial.manifest.entries[filePath].objectKey;
    f.clock.date = new Date(start + 6000);
    const file = await f.file('history-order.txt', 'current contents');
    const updated = await engine.run([file], undefined, f.completeScan);
    const [newerKey, olderKey] = [opaqueKey(1), opaqueKey(2)];
    for (const [index, key] of [olderKey, newerKey].entries()) {
      const contents = Buffer.from(`unpublished version ${index}`);
      const journal = {
        path: filePath, sha256: createHash('sha256').update(contents).digest('hex'), size: contents.length,
        mtimeMs: start, createdAt: new Date(start + (index + 1) * 1000).toISOString(),
      };
      f.objects.set(key, contents);
      const state = await stateStore.load();
      await stateStore.save({ ...state, unpublishedUploads: [...(state.unpublishedUploads ?? []), [key, journal]] });
    }
    f.clock.date = new Date(start + 9000);
    const result = await engine.run([file], undefined, f.completeScan);
    expect(result).toMatchObject({ uploaded: 2, failed: [] });
    expect(result.manifest.entries[filePath].versions?.map(({ objectKey, supersededAt }) => [objectKey, supersededAt]))
      .toEqual([[newerKey, result.manifest.generatedAt], [olderKey, result.manifest.generatedAt], [priorKey, updated.manifest.generatedAt]]);
  });

  it.each(['readable', 'locked', 'absent'] as const)('forgets a swept uncommitted upload when the local source is %s', async (source) => {
    const f = await fixture();
    const file = await f.file('uncommitted.txt', 'local backup fixture');
    const statePath = path.join(f.root, 'uncommitted-state.json');
    const stateStore = createFileStateStore(statePath);
    const interrupted = f.engine({ stateStore, api: { ...f.api, async commit() {
      throw new Error('Disconnected before data commit');
    } } });
    const failed = await interrupted.run([file]);
    expect(failed.failed).toEqual([{ path: file.entry.path, error: 'Commit failed: Disconnected before data commit' }]);
    const oldKey = f.putKeys[0];
    expect((await stateStore.load()).unpublishedUploads).toEqual([[oldKey, expect.objectContaining({
      path: file.entry.path, dataCommitPending: true,
    })]]);
    expect(f.objects.has(oldKey)).toBe(true);

    f.clock.date = new Date(start + 60 * 60 * 1000 + 1);
    f.objects.delete(oldKey); // The fake server sweeps the expired, uncommitted reservation.
    if (source === 'locked') await lockSource(file.entry.path);
    if (source === 'absent') await rm(file.entry.path);
    const restartedStore = createFileStateStore(statePath);
    let missingReceipts = 0;
    const restarted = f.engine({ stateStore: restartedStore, api: { ...f.api, async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      if (uploaded.includes(oldKey)) {
        expect(uploaded).toEqual([oldKey]);
        missingReceipts += 1;
        return { usage: { bytesUsed: 0, quotaBytes: 0 }, missingObjectKeys: [oldKey] };
      }
      return f.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
    } } });
    const recovered = await restarted.run(source === 'absent' ? [] : [file]);
    if (source === 'readable') {
      expect(recovered.failed).toEqual([]);
      expect(recovered.uploaded).toBe(1);
      expect(recovered.manifest.entries[file.entry.path].objectKey).not.toBe(oldKey);
      expect(f.objects.has(recovered.manifest.entries[file.entry.path].objectKey)).toBe(true);
    } else {
      expect(recovered.uploaded).toBe(0);
      expect(recovered.failed).toEqual([{ path: file.entry.path, error: source === 'locked'
        ? 'Source is locked' : 'Previous upload is unavailable and its local source could not be scanned' }]);
    }
    expect((await restartedStore.load()).unpublishedUploads).toBeUndefined();
    expect((await restarted.run([])).failed).toEqual([]);
    expect(missingReceipts).toBe(1);
  });

  it.each([false, true])('retries a dropped LLM skip and reports it if the source disappears (%s)', async (sourceDisappears) => {
    const f = await fixture();
    const sync = f.engine();
    const local = await f.file('rebase-llm-skip.txt', 'still local');
    const filePath = local.entry.path;
    const baseline = (await sync.run([local])).manifest;
    const oldKey = baseline.entries[filePath]!.objectKey;
    const llmSkip = {
      ...local,
      classification: { ...local.classification, verdict: 'skip' as const, reason: 'llm' as const },
    };
    const trigger = await f.file('rebase-llm-trigger.txt', 'forces a manifest write');
    const commitStart = f.commits.length;
    f.storage.conflicts = 2;
    f.storage.onConflict = async () => {
      if (f.storage.conflicts !== 1) return;
      const withoutLocal: Manifest = { ...baseline, entries: {}, pendingDeleted: [removedVersion(baseline.entries[filePath])] };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, withoutLocal)));
      f.storage.version += 1;
      if (sourceDisappears) await rm(filePath);
    };

    const merged = await sync.run([llmSkip, trigger]);
    expect(merged.manifest.entries[trigger.entry.path]).toBeDefined();
    const dataCommits = f.commits.slice(commitStart).flatMap(({ uploaded }) => uploaded);
    if (sourceDisappears) {
      expect(merged.failed).toEqual([{ path: filePath, error: expect.any(String) }]);
      expect(merged.manifest.entries[filePath]).toBeUndefined();
      expect(merged.uploaded).toBe(1);
      expect(dataCommits).toHaveLength(1);
    } else {
      expect(merged.failed).toEqual([]);
      const entry = merged.manifest.entries[filePath]!;
      expect(entry.objectKey).not.toBe(oldKey);
      expect(merged.uploaded).toBe(2);
      expect(dataCommits).toHaveLength(2);
      expect(dataCommits).toContain(entry.objectKey);
    }
  });

  it('uses server time near the grace boundary instead of a fast client clock', async () => {
    const f = await fixture();
    const filePath = '/server-time-grace.txt';
    const missingSince = new Date(start).toISOString();
    const manifest: Manifest = {
      version: 1,
      generatedAt: missingSince,
      retentionDays: 7,
      entries: { [filePath]: {
        path: filePath, objectKey: 'server-time-key', size: 1, mtimeMs: 0, sha256: '0'.repeat(64), uploadedAt: missingSince, missingSince,
      } },
    };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.objects.set('server-time-key', Buffer.alloc(1));
    f.clock.date = new Date(start + 7 * dayMs);
    f.storage.serverTimeMs = start + 7 * dayMs - 5 * 60 * 1000;

    const result = await f.engine({ retentionDays: 7 }).run([]);
    expect(result.manifest.entries[filePath]).toBeDefined();
    expect(f.objects.has('server-time-key')).toBe(true);
    expect(result.warnings).toBeUndefined();
  });

  it('pauses expiry deletion but continues backup when server time is unavailable', async () => {
    const f = await fixture();
    const filePath = '/missing-server-time.txt';
    const missingSince = new Date(start - 40 * dayMs).toISOString();
    const manifest: Manifest = {
      version: 1,
      generatedAt: missingSince,
      retentionDays: 7,
      entries: { [filePath]: {
        path: filePath, objectKey: 'no-server-time-key', size: 1, mtimeMs: 0, sha256: '0'.repeat(64), uploadedAt: missingSince, missingSince,
      } },
    };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.objects.set('no-server-time-key', Buffer.alloc(1));
    const api: VaultApiClient = { ...f.api, async downloadUrls(keys) {
      const result = await f.api.downloadUrls(keys);
      delete result.serverTimeMs;
      return result;
    } };
    const local = await f.file('backup-continues.txt', 'new local backup');

    const result = await f.engine({ api, retentionDays: 7 }).run([local]);
    expect(result.warnings).toEqual(['deletion-paused-untrusted-clock']);
    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[filePath]).toBeDefined();
    expect(result.manifest.entries[local.entry.path]).toBeDefined();
    expect(f.objects.has('no-server-time-key')).toBe(true);
  });

  it.each(['2026-01-09', '2026-02-30T00:00:00Z', 123])('pauses expiry and records an unverified marker when serverTime is %j', async (serverTime) => {
    const f = await fixture();
    const state = createMemoryStateStore();
    const initial = f.engine({ stateStore: state, retentionDays: 0, graceDays: 1 });
    const alreadyGone = await f.file('previously-missing.txt', 'original');
    const nowGone = await f.file('recently-missing.txt', 'original');
    await initial.run([alreadyGone, nowGone]);
    await rm(alreadyGone.entry.path);
    await initial.run([nowGone]);
    f.clock.date = new Date(start + 8 * dayMs);
    await rm(nowGone.entry.path);
    const client = createApiClient({
      baseUrl: 'https://vault.test', homeDir: f.root, token: 'placeholder',
      async fetch() {
        return Response.json({
          manifestVersion: f.storage.version,
          manifestDeletionEpoch: f.storage.deletionEpoch,
          serverTime,
          urls: [{ objectKey: MANIFEST_OBJECT_KEY, url: `get:${MANIFEST_OBJECT_KEY}`, expiresAt: new Date(start + 9 * dayMs).toISOString() }],
        }, { headers: { date: f.clock.date.toUTCString() } });
      },
    });
    const sync = f.engine({ stateStore: state, graceDays: 1, api: { ...f.api, downloadUrls: client.downloadUrls } });

    const result = await sync.run([]);
    expect(result.failed).toEqual([]);
    expect(result.warnings).toEqual(['deletion-paused-untrusted-clock']);
    expect(result.manifest.entries[alreadyGone.entry.path].missingSince).toBe(new Date(start).toISOString());
    expect(result.manifest.entries[nowGone.entry.path]).toMatchObject({
      missingSince: f.clock.date.toISOString(), missingSinceUnverified: true,
    });
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
  });

  it.each([null, start + 9 * dayMs])('restores referenced history without a retention horizon when server time is unavailable or skewed (%s)', async (serverTimeMs) => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const original = await f.file('restore-history.txt', 'earlier content');
    await sync.run([original]);
    f.clock.date = new Date(start + dayMs);
    const replacement = await f.file('restore-history.txt', 'new content');
    const newFile = await f.file('restore-no-history.txt', 'first publication');
    await sync.run([replacement, newFile]);
    f.clock.date = new Date(start + 10 * dayMs);
    f.storage.serverTimeMs = serverTimeMs;

    const destination = path.join(f.root, 'restore-untrusted-clock');
    expect(await sync.restore(destination, { asOf: new Date(start) })).toEqual({
      restored: 1, skipped: [{ path: newFile.entry.path, reason: 'before-history' }],
    });
    expect(await readFile(f.restoredPath(destination, original.entry.path), 'utf8')).toBe('earlier content');
  });

  it('starts missing-file grace at the first server time even when a different device performs the next sync', async () => {
    const f = await fixture();
    const sync = f.engine();
    const local = await f.file('unverified-missing.txt', 'backed up contents');
    const filePath = local.entry.path;
    const before = await sync.run([local]);
    const objectKey = before.manifest.entries[filePath]!.objectKey;
    await rm(filePath);

    f.clock.date = new Date(start + dayMs - 60 * dayMs);
    f.storage.serverTimeMs = null;
    const marked = await sync.run([]);
    expect(marked.manifest.entries[filePath]).toMatchObject({
      missingSince: f.clock.date.toISOString(), missingSinceUnverified: true,
    });

    const verifiedAt = start + 2 * dayMs;
    f.clock.date = new Date(verifiedAt);
    f.storage.serverTimeMs = verifiedAt;
    const otherDevice = f.engine();
    expect(await otherDevice.plan([])).toEqual([{ path: filePath, action: 'mark-missing', size: local.entry.size }]);
    const verified = await otherDevice.run([]);
    expect(verified.failed).toEqual([]);
    expect(verified.manifest.entries[filePath]!.missingSince).toBe(f.clock.date.toISOString());
    expect(verified.manifest.entries[filePath]).not.toHaveProperty('missingSinceUnverified');
    expect(f.objects.has(objectKey)).toBe(true);

    f.storage.serverTimeMs = undefined;
    f.clock.date = new Date(verifiedAt + 30 * dayMs - 1);
    expect((await otherDevice.run([])).manifest.entries[filePath]).toBeDefined();
    expect(f.objects.has(objectKey)).toBe(true);
    f.clock.date = new Date(verifiedAt + 30 * dayMs + 1);
    const expired = await otherDevice.run([]);
    expect(expired.failed).toEqual([]);
    expect(expired.manifest.entries[filePath]).toBeUndefined();
    expect(f.objects.has(objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await otherDevice.run([], undefined, f.completeScan);
    expect(f.objects.has(objectKey)).toBe(false);
  });

  it.each([0, 7] as const)('starts %i-day history retention at the first server time on a different device', async (retentionDays) => {
    const f = await fixture();
    const sync = f.engine({ retentionDays });
    const original = await f.file('unverified-history.txt', 'original contents');
    const filePath = original.entry.path;
    const before = await sync.run([original]);
    const objectKey = before.manifest.entries[filePath]!.objectKey;
    const replacement = await f.file('unverified-history.txt', 'replacement contents');

    f.clock.date = new Date(start + dayMs - 60 * dayMs);
    f.storage.serverTimeMs = null;
    const updated = await sync.run([replacement]);
    expect(updated.manifest.entries[filePath]!.versions).toMatchObject([
      { objectKey, supersededAt: before.manifest.entries[filePath].uploadedAt, supersededAtUnverified: true },
    ]);

    const verifiedAt = start + 2 * dayMs;
    f.clock.date = new Date(verifiedAt);
    f.storage.serverTimeMs = undefined;
    const otherDevice = f.engine();
    const verified = await otherDevice.run([replacement]);
    expect(verified.failed).toEqual([]);
    expect(verified.uploaded).toBe(0);
    const history = verified.manifest.entries[filePath]!.versions;
    expect(history).toMatchObject([{ objectKey, supersededAt: f.clock.date.toISOString() }]);
    expect(history?.[0]).not.toHaveProperty('supersededAtUnverified');
    expect(f.objects.has(objectKey)).toBe(true);

    f.clock.date = new Date(verifiedAt + (retentionDays || 1) * dayMs);
    expect((await otherDevice.run([replacement])).manifest.entries[filePath]!.versions).toHaveLength(1);
    expect(f.objects.has(objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 1);
    const expired = await otherDevice.run([replacement]);
    expect(expired.failed).toEqual([]);
    expect(expired.manifest.entries[filePath]).not.toHaveProperty('versions');
    expect(f.objects.has(objectKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await otherDevice.run([replacement], undefined, f.completeScan);
    expect(f.objects.has(objectKey)).toBe(false);
  });

  it.each([false, true])('starts history retention at reappearance (server time available: %s)', async (serverTimeAvailable) => {
    const f = await fixture();
    const sync = f.engine();
    const original = await f.file('unverified-reappearance.txt', 'original contents');
    const filePath = original.entry.path;
    const objectKey = (await sync.run([original])).manifest.entries[filePath]!.objectKey;
    f.clock.date = new Date(start - 59 * dayMs);
    f.storage.serverTimeMs = null;
    await rm(filePath);
    const marked = await sync.run([]);
    expect(marked.manifest.entries[filePath]).toMatchObject({
      missingSince: new Date(start - 59 * dayMs).toISOString(), missingSinceUnverified: true,
    });

    f.clock.date = new Date(start + 2 * dayMs);
    if (serverTimeAvailable) f.storage.serverTimeMs = undefined;
    const restored = await f.file('unverified-reappearance.txt', 'replacement contents');
    const result = await sync.run([restored]);
    const current = result.manifest.entries[filePath]!;
    expect(result.failed).toEqual([]);
    expect(current).not.toHaveProperty('missingSince');
    expect(current).not.toHaveProperty('missingSinceUnverified');
    expect(current.versions).toMatchObject([{ objectKey, supersededAt: f.clock.date.toISOString() }]);
    if (serverTimeAvailable) expect(current.versions?.[0]).not.toHaveProperty('supersededAtUnverified');
    else expect(current.versions?.[0]).toHaveProperty('supersededAtUnverified', true);
    expect(f.objects.has(objectKey)).toBe(true);
  });

  it('keeps advancing server-based timestamps when the wall clock rolls back during backup', async () => {
    const f = await fixture();
    let trackElapsed = false;
    const sync = f.engine({ async fetch(input, init) {
      if (trackElapsed && String(input) === `get:${MANIFEST_OBJECT_KEY}`) f.clock.monotonicMs += 1_000;
      return f.fetch(input, init);
    } });
    const vanished = await f.file('wall-clock-missing.txt', 'vanishing content');
    const initial = await f.file('wall-clock-update.txt', 'original content');
    expect((await sync.run([vanished, initial])).failed).toEqual([]);
    await rm(vanished.entry.path);
    const replacement = await f.file('wall-clock-update.txt', 'replacement content');

    const serverTime = start + dayMs;
    f.clock.date = new Date(serverTime);
    trackElapsed = true;
    const result = await sync.run([replacement], (_done, _total, filePath) => {
      if (filePath !== replacement.entry.path) return;
      f.clock.date = new Date(serverTime - dayMs);
      f.clock.monotonicMs += 2_000;
    });
    const expected = new Date(serverTime + 3_000).toISOString();
    expect(result.failed).toEqual([]);
    expect(result.warnings).toBeUndefined();
    expect(result.manifest.entries[vanished.entry.path].missingSince).toBe(expected);
    expect(result.manifest.entries[replacement.entry.path].versions).toMatchObject([{ supersededAt: expected }]);
    expect(result.manifest.generatedAt).toBe(expected);
  });

  it('writes unverified expiry markers when skew pauses eligible deletions', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const missing = await f.file('skewed-new-missing.txt', 'missing contents');
    const absent = await f.file('skewed-old-missing.txt', 'older missing contents');
    const changing = await f.file('skewed-new-history.txt', 'original contents');
    const before = await sync.run([missing, absent, changing]);
    const absentKey = before.manifest.entries[absent.entry.path]!.objectKey;
    await rm(absent.entry.path);
    await sync.run([missing, changing]);

    await rm(missing.entry.path);
    const changed = await f.file('skewed-new-history.txt', 'replacement contents');
    f.storage.serverTimeMs = start + 8 * dayMs;
    f.clock.date = new Date(start - 52 * dayMs);
    const result = await sync.run([changed]);
    const serverTime = new Date(f.storage.serverTimeMs).toISOString();
    expect(result.failed).toEqual([]);
    expect(result.warnings).toEqual(['deletion-paused-untrusted-clock']);
    expect(f.objects.has(absentKey)).toBe(true);
    expect(result.manifest.entries[absent.entry.path]!.missingSince).toBe(new Date(start).toISOString());
    expect(result.manifest.entries[missing.entry.path]).toMatchObject({ missingSince: serverTime, missingSinceUnverified: true });
    expect(result.manifest.entries[changed.entry.path]!.versions).toMatchObject([{ supersededAt: serverTime, supersededAtUnverified: true }]);
  });

  it('starts the full deletion grace and history retention after a server clock eight days behind recovers', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const missing = await f.file('skew-recovery-missing.txt', 'missing contents');
    const original = await f.file('skew-recovery-history.txt', 'original contents');
    const { manifest: initial } = await sync.run([missing, original]);
    const missingKey = initial.entries[missing.entry.path]!.objectKey;
    const historyKey = initial.entries[original.entry.path]!.objectKey;
    await rm(missing.entry.path);
    const changed = await f.file('skew-recovery-history.txt', 'replacement contents');

    f.clock.date = new Date(start + dayMs);
    f.storage.serverTimeMs = f.clock.date.getTime() - 8 * dayMs;
    const unverified = new Date(f.storage.serverTimeMs).toISOString();
    const skewed = await sync.run([changed]);
    expect(skewed.failed).toEqual([]);
    expect(skewed.warnings).toEqual(['deletion-paused-untrusted-clock']);

    f.storage.serverTimeMs += 60 * 60 * 1000;
    const stillSkewed = await sync.run([changed]);
    expect(stillSkewed.failed).toEqual([]);
    expect(stillSkewed.manifest.entries[missing.entry.path]).toMatchObject({ missingSince: unverified, missingSinceUnverified: true });
    expect(stillSkewed.manifest.entries[changed.entry.path]!.versions).toMatchObject([
      { objectKey: historyKey, supersededAt: initial.entries[original.entry.path].uploadedAt, supersededAtUnverified: true },
    ]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);

    const verifiedAt = start + 2 * dayMs;
    f.clock.date = new Date(verifiedAt);
    f.storage.serverTimeMs = undefined;
    const recovered = await sync.run([changed]);
    expect(recovered.failed).toEqual([]);
    const missingEntry = recovered.manifest.entries[missing.entry.path]!;
    const history = recovered.manifest.entries[changed.entry.path]!.versions!;
    expect(missingEntry.missingSince).toBe(f.clock.date.toISOString());
    expect(missingEntry).not.toHaveProperty('missingSinceUnverified');
    expect(history).toMatchObject([{ objectKey: historyKey, supersededAt: f.clock.date.toISOString() }]);
    expect(history[0]).not.toHaveProperty('supersededAtUnverified');

    f.clock.date = new Date(verifiedAt + 7 * dayMs - 1);
    await sync.run([changed]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(missingKey)).toBe(true);
    expect(f.objects.has(historyKey)).toBe(true);
    f.clock.date = new Date(verifiedAt + 7 * dayMs + 1);
    const expired = await sync.run([changed]);
    expect(expired.failed).toEqual([]);
    expect(expired.manifest.entries[missing.entry.path]).toBeUndefined();
    expect(expired.manifest.entries[changed.entry.path]!.versions).toBeUndefined();
    expect(f.objects.has(missingKey)).toBe(true);
    expect(f.objects.has(historyKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await sync.run([changed], undefined, f.completeScan);
    expect(f.objects.has(missingKey)).toBe(false);
    expect(f.objects.has(historyKey)).toBe(false);
  });

  it('pauses expiry deletion when the client clock differs from server time by more than ten minutes', async () => {
    const f = await fixture();
    const filePath = '/skewed-clock.txt';
    const missingSince = new Date(start).toISOString();
    const metadata = { size: 1, mtimeMs: 0, sha256: '0'.repeat(64), uploadedAt: missingSince };
    const manifest: Manifest = {
      version: 1,
      generatedAt: missingSince,
      retentionDays: 7,
      entries: { [filePath]: {
        path: filePath, objectKey: 'skewed-current', ...metadata, missingSince,
        versions: [{ objectKey: 'skewed-history', ...metadata, supersededAt: missingSince }],
      } },
    };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.objects.set('skewed-current', Buffer.alloc(1));
    f.objects.set('skewed-history', Buffer.alloc(1));
    f.clock.date = new Date(start + 8 * dayMs);
    f.storage.serverTimeMs = start + dayMs;

    const result = await f.engine({ retentionDays: 7 }).run([]);
    expect(result.warnings).toEqual(['deletion-paused-untrusted-clock']);
    expect(result.manifest.entries[filePath]).toBeDefined();
    expect(result.manifest.entries[filePath]!.versions).toHaveLength(1);
    expect(f.objects.has('skewed-current')).toBe(true);
    expect(f.objects.has('skewed-history')).toBe(true);
  });

  it('keeps a same-path version replaced by another device for twenty-four hours at zero retention', async () => {
    const f = await fixture();
    const stateA = createMemoryStateStore();
    const stateB = createMemoryStateStore();
    const deviceA = f.engine({ stateStore: stateA, retentionDays: 0 });
    const deviceB = f.engine({ stateStore: stateB, retentionDays: 0 });
    const original = await f.file('shared-path.txt', 'device A contents');
    const filePath = original.entry.path;
    const first = await deviceA.run([original]);
    const oldKey = first.manifest.entries[filePath]!.objectKey;

    f.clock.date = new Date(start + 60 * 60 * 1000);
    const replacement = await f.file('shared-path.txt', 'device B contents');
    const replaced = await deviceB.run([replacement]);
    const entry = replaced.manifest.entries[filePath]!;
    expect(entry.versions?.map(({ objectKey }) => objectKey)).toEqual([oldKey]);
    expect(f.objects.has(oldKey)).toBe(true);

    f.clock.date = new Date(start + 25 * 60 * 60 * 1000 + 1);
    const pruned = await deviceB.run([replacement]);
    expect(pruned.manifest.entries[filePath]!.versions).toBeUndefined();
    expect(f.objects.has(oldKey)).toBe(true);
    f.clock.date = new Date(f.clock.date.getTime() + 7 * dayMs);
    await deviceB.run([replacement], undefined, f.completeScan);
    expect(f.objects.has(oldKey)).toBe(false);
  });
});

describe('strict remote manifest loading', () => {
  it.each([1, 2])('upgrades a v%i manifest and its legacy pending keys exactly once with no other changes', async (version) => {
    const f = await fixture();
    const sync = f.engine();
    const local = await f.file('legacy.txt', 'legacy backup');
    const original = await sync.run([local]);
    expect(original.manifest.version).toBe(4);
    const pendingKey = opaqueKey(1);
    f.objects.set(pendingKey, Buffer.alloc(1));
    const legacy = { ...original.manifest, version, pendingDeleted: [pendingKey, pendingKey] };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, legacy)));

    expect(await sync.plan([local])).toMatchObject([{ path: local.entry.path, action: 'unchanged' }]);
    expect(await sync.restore(path.join(f.root, 'restore-v1'))).toEqual({ restored: 1 });
    expect(f.storage.version).toBe(1);
    const commitStart = f.commits.length;
    f.clock.date = new Date(start + dayMs);
    const updated = await sync.run([local]);
    expect(updated.failed).toEqual([]);
    expect(updated.uploaded).toBe(0);
    expect(updated.manifest).toEqual({ ...legacy, version: 4, generatedAt: f.clock.date.toISOString(),
      pendingDeleted: [tombstone(pendingKey, f.clock.date.toISOString())] });
    expect(await vaultCrypto.decryptJson<Manifest>(f.key, f.objects.get(MANIFEST_OBJECT_KEY)!)).toEqual(updated.manifest);
    expect(f.storage.version).toBe(2);
    expect((await sync.run([local])).manifest).toEqual(updated.manifest);
    expect(f.storage.version).toBe(2);
    expect(f.commits.slice(commitStart)).toEqual([{ uploaded: [], deleted: [], manifest: expect.objectContaining({ baseVersion: 1 }) }]);
    expect(f.objects.has(pendingKey)).toBe(true);
  });

  it('starts the full rescue window at the first trusted publication after migrating with an untrusted clock', async () => {
    const f = await fixture();
    const key = opaqueKey(1);
    const legacy = { version: 2, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted: [key] };
    f.objects.set(key, Buffer.alloc(1));
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, legacy)));
    f.storage.version = 1;
    f.storage.serverTimeMs = start - 8 * dayMs;

    const migrated = await f.engine().run([]);
    expect(migrated.manifest.version).toBe(4);
    expect(migrated.warnings).toEqual(['deletion-paused-untrusted-clock']);
    expect(migrated.manifest.pendingDeleted).toEqual([
      { ...tombstone(key, new Date(start - 8 * dayMs).toISOString()), enqueuedAtUnverified: true },
    ]);
    expect(f.objects.has(key)).toBe(true);

    f.storage.serverTimeMs = undefined;
    const verifiedAt = start + 8 * dayMs;
    f.clock.date = new Date(verifiedAt);
    const peer = f.engine();
    const verified = await peer.run([]);
    expect(verified.manifest.pendingDeleted).toEqual([tombstone(key, f.clock.date.toISOString())]);
    expect(f.commits.at(-1)?.manifest).toBeDefined();
    expect(f.objects.has(key)).toBe(true);
    f.clock.date = new Date(verifiedAt + 7 * dayMs - 1);
    const target = await f.file('verify-legacy-window.txt', 'current file');
    expect((await peer.run([target], undefined, f.completeScan)).warnings).toBeUndefined();
    expect(f.objects.has(key)).toBe(true);
    f.clock.date = new Date(verifiedAt + 7 * dayMs);
    const expired = await f.engine().run([target], undefined, f.completeScan);
    expect(expired.warnings).toEqual(['pending-delete-protected:1']);
    expect(expired.manifest.pendingDeleted).toEqual([tombstone(key, new Date(verifiedAt).toISOString())]);
    expect(f.commits.flatMap(({ deleted }) => deleted)).toEqual([]);
    expect(f.objects.has(key)).toBe(true);
  });

  it.each([
    ['legacy string in v3', [opaqueKey(1)]],
    ['reserved key', [tombstone(MANIFEST_OBJECT_KEY)]],
    ['bad hash', [{ ...tombstone(opaqueKey(1)), sha256: 'invalid' }]],
    ['bad path', [{ ...tombstone(opaqueKey(1)), path: '/bad\0path' }]],
    ['bad time', [{ ...tombstone(opaqueKey(1)), enqueuedAt: '2026-02-29T00:00:00Z' }]],
    ['bad flag', [{ ...tombstone(opaqueKey(1)), enqueuedAtUnverified: 'true' }]],
    ['duplicate keys', [tombstone(opaqueKey(1)), tombstone(opaqueKey(1))]],
  ])('rejects a malformed tombstone list (%s) before writing', async (_, pendingDeleted) => {
    const f = await fixture();
    const manifest = { version: 3, generatedAt: f.clock.date.toISOString(), entries: {}, pendingDeleted };
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    f.storage.version = 1;
    await expect(f.engine().run([await f.file('malformed-tombstone.txt', 'local file')])).rejects.toThrow(/invalid pending deletes/);
    expect(f.commits).toEqual([]);
    expect(f.putKeys).toEqual([]);
  });

  it('reads false and orphaned timestamp flags and omits them when writing the manifest', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 7 });
    const withHistory = await f.file('normalize-history.txt', 'original contents');
    const withoutMissingTime = await f.file('normalize-orphan.txt', 'orphan marker');
    await sync.run([withHistory, withoutMissingTime]);
    f.clock.date = new Date(start + dayMs);
    const changed = await f.file('normalize-history.txt', 'replacement contents');
    const { manifest } = await sync.run([changed, withoutMissingTime]);
    const missing = manifest.entries[changed.entry.path];
    const orphan = manifest.entries[withoutMissingTime.entry.path];
    const timestamp = f.clock.date.toISOString();
    Object.assign(missing, { missingSince: timestamp, missingSinceUnverified: false });
    Object.assign(missing.versions![0], { supersededAtUnverified: false });
    Object.assign(orphan, { missingSinceUnverified: true });
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));

    expect(await sync.restore(path.join(f.root, 'restore-normalized'))).toEqual({ restored: 2 });
    const result = await sync.run([withoutMissingTime, await f.file('normalize-trigger.txt', 'forces publication')]);
    expect(result.failed).toEqual([]);
    const published = await vaultCrypto.decryptJson<Manifest>(f.key, f.objects.get(MANIFEST_OBJECT_KEY)!);
    expect(published.entries[missing.path].missingSince).toBe(timestamp);
    expect(published.entries[missing.path]).not.toHaveProperty('missingSinceUnverified');
    expect(published.entries[missing.path].versions?.[0]).toMatchObject({ supersededAt: timestamp });
    expect(published.entries[missing.path].versions?.[0]).not.toHaveProperty('supersededAtUnverified');
    expect(published.entries[orphan.path]).not.toHaveProperty('missingSince');
    expect(published.entries[orphan.path]).not.toHaveProperty('missingSinceUnverified');
  });

  it.each([
    '2026-01-01',
    '2026-01-01T00:00:00',
    '2026-02-29T00:00:00Z',
    '2026-01-01T00:00:00+24:00',
    '2026-01-01T00:00:00+09:60',
    '2026-01-01T00:00:00Z ',
  ])('rejects asOf %j before requesting the manifest', async (asOf) => {
    const f = await fixture();
    const sync = f.engine({ api: { ...f.api, async downloadUrls() {
      throw new Error('Unexpected manifest request');
    } } });
    await expect(sync.restore(path.join(f.root, 'invalid-as-of'), { asOf })).rejects.toThrow(RangeError);
  });

  it.each([
    ['generatedAt', '2026-01-01'],
    ['uploadedAt', '2026-01-01T00:00:00'],
    ['historical uploadedAt', '2026-01-01T00:00:00-24:00'],
    ['supersededAt', '2026-02-29T00:00:00Z'],
    ['deletedAt', '2026-02-29T00:00:00Z'],
    ['missingSince', '2026-01-01T00:00:00+09:60'],
    ['missingSinceUnverified', 'true'],
    ['supersededAtUnverified', 'true'],
    ['current and historical duplicate', 'current-key'],
    ['historical duplicate', 'history-key'],
    ['cross-entry duplicate', 'history-key'],
  ])('rejects malformed %s before side effects', async (field, value) => {
    const f = await fixture();
    const timestamp = new Date(start).toISOString();
    const metadata = { size: 1, mtimeMs: 0, sha256: 'a'.repeat(64), uploadedAt: timestamp };
    const historical = { ...metadata, objectKey: 'history-key', supersededAt: timestamp };
    const entry = { ...metadata, path: '/first', objectKey: 'current-key', versions: [historical], missingSince: timestamp };
    const manifest: Omit<Manifest, 'pendingDeleted'> & { pendingDeleted: string[] } = {
      version: 1, generatedAt: timestamp, entries: { [entry.path]: entry }, pendingDeleted: ['unreferenced-key'],
    };
    switch (field) {
      case 'generatedAt': manifest.generatedAt = value; break;
      case 'uploadedAt': entry.uploadedAt = value; break;
      case 'historical uploadedAt': historical.uploadedAt = value; break;
      case 'supersededAt': historical.supersededAt = value; break;
      case 'deletedAt': Object.assign(historical, { deletedAt: value }); break;
      case 'missingSince': entry.missingSince = value; break;
      case 'missingSinceUnverified': Object.assign(entry, { missingSinceUnverified: value }); break;
      case 'supersededAtUnverified': Object.assign(historical, { supersededAtUnverified: value }); break;
      case 'current and historical duplicate': historical.objectKey = value; break;
      case 'historical duplicate': entry.versions.push({ ...historical, objectKey: value }); break;
      case 'cross-entry duplicate': manifest.entries['/second'] = { ...metadata, path: '/second', objectKey: value }; break;
    }
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, manifest)));
    const sync = f.engine();
    const candidate = await f.file('must-not-commit.txt', 'local content');
    const dest = path.join(f.root, 'invalid-manifest-output');
    const error = field.endsWith('duplicate') ? /duplicate objectKey/ : /invalid/;

    await expect(sync.plan([candidate])).rejects.toThrow(error);
    await expect(sync.run([candidate])).rejects.toThrow(error);
    await expect(sync.restore(dest)).rejects.toThrow(error);
    await expect(stat(dest)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.putKeys).toEqual([]);
    expect(f.commits).toEqual([]);
  });

  const invalidCases = [
    ['download-urls 503', /HTTP 503/],
    ['download-urls network', /network unavailable/],
    ['manifest URL missing', /manifest download URL is missing/],
    ['manifest GET 503', /manifest download failed with HTTP 503/i],
    ['manifest GET 404', /manifest download failed with HTTP 404/i],
    ['manifest GET network', /network unavailable/],
    ['decryption', /JSON|ciphertext/i],
    ['JSON', SyntaxError],
    ['schema', /invalid shape/],
    ['version 5', /invalid shape/],
    ['retention', /invalid shape/],
    ['version metadata', /invalid version metadata/],
    ['invalid date', /invalid shape/],
  ] as const;

  it.each(invalidCases)('aborts plan, run and restore before writing on %s', async (mode, error) => {
    const f = await fixture();
    const api = createApiClient({
      baseUrl: 'https://vault.test', homeDir: f.root, token: 'placeholder', sleep: async () => {},
      async fetch(input) {
        const url = String(input);
        expect(url).toContain('/v1/storage/download-urls');
        if (mode === 'download-urls 503') return new Response(null, { status: 503 });
        if (mode === 'download-urls network') throw new Error('network unavailable');
        return Response.json({
          manifestVersion: 1,
          urls: mode === 'manifest URL missing' ? [] : [{
            objectKey: MANIFEST_OBJECT_KEY, url: 'get:manifest.enc', expiresAt: new Date(start + dayMs).toISOString(),
          }],
        });
      },
    });
    const generatedAt = mode === 'invalid date' ? 'January 1, 2026' : new Date(start).toISOString();
    const entries = mode === 'version metadata' ? { '/bad': {
      path: '/bad', objectKey: 'valid-key', size: 1, mtimeMs: 0, sha256: 'a'.repeat(64), uploadedAt: generatedAt,
      versions: [{ objectKey: 'bad/key', size: 1, mtimeMs: 0, sha256: 'a'.repeat(64), uploadedAt: generatedAt, supersededAt: generatedAt }],
    } } : {};
    const payload = mode === 'decryption' ? Buffer.from('invalid ciphertext') : await vaultCrypto.encryptJson(f.key, {
      version: mode === 'schema' ? 99 : mode === 'version 5' ? 5 : 1, generatedAt, retentionDays: mode === 'retention' ? 1 : 7, entries,
    });
    f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(payload));
    const sync = f.engine({
      api,
      stateStore: {
        async load() { return { version: 1, knownPaths: [], updatedAt: new Date(start).toISOString() }; },
        async save() { throw new Error('Unexpected state write'); },
      },
      crypto: mode === 'JSON' ? { ...vaultCrypto, async decryptJson() { return JSON.parse('{') as never; } } : vaultCrypto,
      async fetch(input, init) {
        expect(init?.method).toBe('GET');
        if (mode === 'manifest GET 503') return new Response(null, { status: 503 });
        if (mode === 'manifest GET 404') return new Response(null, { status: 404 });
        if (mode === 'manifest GET network') throw new Error('network unavailable');
        return f.fetch(input, init);
      },
    });
    const local = await f.file('must-not-upload.txt', 'local changes');
    await expect(sync.plan([local])).rejects.toThrow(error);
    await expect(sync.run([local])).rejects.toThrow(error);
    await expect(sync.restore(path.join(f.root, 'dest'))).rejects.toThrow(error);
    expect(f.putKeys).toEqual([]);
    expect(f.commits).toEqual([]);
  });

  it('starts empty only from a missing URL at version zero', async () => {
    const f = await fixture();
    const initial = await f.engine().run([await f.file('first.txt', 'first')]);
    expect(initial.failed).toEqual([]);
    expect(initial.uploaded).toBe(1);
    expect(f.storage.version).toBe(1);
    expect(f.commits.at(-1)?.manifest?.baseVersion).toBe(0);
  });

  it('stops sending manifest commits when reloading after a conflict fails', async () => {
    const f = await fixture();
    const sync = f.engine();
    const local = await f.file('retry.txt', 'first');
    const initial = await sync.run([local]);
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => { f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from('broken remote ciphertext')); };
    const count = f.commits.length;
    const updated = await f.file('retry.txt', 'replacement');
    const result = await sync.run([updated]);
    expect(result.failed.map(({ path }) => path)).toContain(MANIFEST_OBJECT_KEY);
    expect(f.commits.slice(count).map(({ uploaded, manifest, deleted }) => [uploaded.length, Boolean(manifest), deleted.length]))
      .toEqual([[1, false, 0], [0, true, 0]]);
    expect(f.objects.has(initial.manifest.entries[local.entry.path].objectKey)).toBe(true);
  });
});
