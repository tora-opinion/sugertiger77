import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MANIFEST_OBJECT_KEY, type Classification, type CommitRequest, type Manifest, type RetentionDays } from 'r2-vault-contracts';
import { vaultCrypto } from '../../src/crypto/index.js';
import { createApiClient, createSyncEngine, listVersions, type SyncEngineOptions, type VaultApiClient } from '../../src/sync/index.js';
import { createMemoryStateStore } from '../../src/sync/state-store.js';

const tempDirs: string[] = [];
const dayMs = 86_400_000;
const start = Date.UTC(2026, 0, 1);

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'r2-vault-retention-'));
  tempDirs.push(root);
  const key = randomBytes(32);
  const objects = new Map<string, Buffer>();
  const putKeys: string[] = [];
  const commits: CommitRequest[] = [];
  const events: string[] = [];
  const storage = { version: 0, failManifest: false, conflicts: 0, onConflict: async () => {} };
  const clock = { date: new Date(start) };
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected multipart or classify request'); };
  const api: VaultApiClient = {
    async uploadUrls(request) {
      events.push('upload-urls');
      return new Map(request.map(({ objectKey }) => [objectKey, `put:${objectKey}`]));
    },
    async downloadUrls(keys) {
      const urls = new Map(keys.filter((key) => objects.has(key)).map((key) => [key, `get:${key}`]));
      return Object.assign(urls, { manifestVersion: storage.version });
    },
    async commit(uploaded, deleted, manifest) {
      commits.push({ uploaded, deleted, ...(manifest ? { manifest } : {}) });
      const usage = { bytesUsed: 0, quotaBytes: 0 };
      if (manifest) {
        expect(uploaded).toEqual([]);
        expect(deleted).toEqual([]);
        if (storage.failManifest) throw new Error('Manifest commit unavailable');
        if (storage.conflicts > 0 || manifest.baseVersion !== storage.version) {
          storage.conflicts -= 1;
          objects.delete(manifest.stagingKey);
          await storage.onConflict();
          return { usage, manifest: { status: 'conflict', version: storage.version } };
        }
        const staged = objects.get(manifest.stagingKey);
        if (!staged) throw new Error('Missing staged manifest');
        objects.set(MANIFEST_OBJECT_KEY, staged);
        objects.delete(manifest.stagingKey);
        storage.version += 1;
        events.push('manifest-applied');
        return { usage, manifest: { status: 'applied', version: storage.version } };
      }
      expect(uploaded.length).toBeLessThanOrEqual(500);
      expect(deleted.length).toBeLessThanOrEqual(500);
      expect(uploaded.length === 0 || deleted.length === 0).toBe(true);
      const adopted = objects.get(MANIFEST_OBJECT_KEY);
      if (deleted.length > 0) {
        events.push('deleted');
        if (!adopted) throw new Error('Delete occurred without an applied manifest');
        const manifest = await vaultCrypto.decryptJson<Manifest>(key, adopted);
        const references = Object.values(manifest.entries).flatMap((entry) => [
          entry.objectKey, ...(entry.versions ?? []).map((version) => version.objectKey),
        ]);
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
    api, fetch, key, crypto: vaultCrypto, now: () => clock.date, ...overrides,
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
  return { root, key, objects, putKeys, commits, events, storage, clock, api, fetch, engine, file, restoredPath };
}

describe('sync retention', () => {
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
      restored: 0, skipped: [{ path: filePath, reason: 'not-existing-at-asOf' }],
    });
    await expect(sync.restore(dest, undefined, 'invalid')).rejects.toThrow(RangeError);
    await expect(sync.restore(dest, undefined, new Date(NaN))).rejects.toThrow(RangeError);

    f.clock.date = new Date(start + 8 * dayMs);
    expect((await sync.run([after])).retainedVersionBytes).toBe(original.size);
    f.clock.date = new Date(start + 8 * dayMs + 1);
    const pruned = await sync.run([after]);
    expect(pruned.manifest.entries[filePath].versions).toBeUndefined();
    expect(pruned.retainedVersionBytes).toBe(0);
    expect(f.objects.has(original.objectKey)).toBe(false);
    expect(f.events.slice(-2)).toEqual(['manifest-applied', 'deleted']);
    expect(f.commits.at(-1)?.deleted).toEqual([original.objectKey]);
    expect(latest.versions).toHaveLength(1);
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
    const switched = await f.engine({ retentionDays: 0 }).run([second]);
    expect(switched.manifest.retentionDays).toBe(0);
    expect(switched.manifest.entries[first.entry.path].versions).toBeUndefined();
    expect(f.objects.has(previousKey)).toBe(false);
    expect(f.commits.at(-1)?.deleted).toEqual([previousKey]);
    expect(() => f.engine({ retentionDays: 1 as RetentionDays })).toThrow(RangeError);
  });

  it('commits a metadata-only change when there are no files or old versions', async () => {
    const f = await fixture();
    await f.engine({ retentionDays: 7 }).run([]);
    const version = f.storage.version;
    expect((await f.engine({ retentionDays: 0 }).run([])).manifest.retentionDays).toBe(0);
    expect(f.storage.version).toBe(version + 1);
    expect(f.commits).toHaveLength(2);
    expect(f.commits.every(({ manifest, uploaded, deleted }) => manifest && !uploaded.length && !deleted.length)).toBe(true);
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
    const missing = await sync.run([]);
    expect(missing.manifest.entries[filePath].missingSince).toBe(f.clock.date.toISOString());
    f.clock.date = new Date(start + 8 * dayMs - 1);
    expect((await sync.run([])).manifest.entries[filePath]).toBeDefined();
    const dest = path.join(f.root, 'restore-deleted');
    expect(await sync.restore(dest, undefined, initial.uploadedAt)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('still restorable');
    f.clock.date = new Date(start + 8 * dayMs + 1);
    expect((await sync.run([])).manifest.entries[filePath]).toBeUndefined();
    const deleted = [initial.objectKey, initial.versions![0].objectKey];
    expect(f.commits.at(-1)?.deleted).toEqual(expect.arrayContaining(deleted));
    expect(deleted.every((key) => !f.objects.has(key))).toBe(true);
  });

  it('commits uploaded data, adopts the manifest, then removes the superseded data in zero-day mode', async () => {
    const f = await fixture();
    const sync = f.engine();
    const first = await f.file('zero.txt', 'first');
    const previous = (await sync.run([first])).manifest.entries[first.entry.path];
    const after = await f.file('zero.txt', 'replacement');
    const second = await sync.run([after]);
    expect(second.manifest.retentionDays).toBe(0);
    expect(second.manifest.entries[first.entry.path].versions).toBeUndefined();
    expect(second.retainedVersionBytes).toBe(0);
    expect(f.events.slice(-4)).toEqual(['uploaded', 'upload-urls', 'manifest-applied', 'deleted']);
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
    expect(f.commits.every(({ deleted }) => deleted.length === 0)).toBe(true);
    const dest = path.join(f.root, 'retry-restore');
    expect(await sync.restore(dest)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, first.entry.path), 'utf8')).toBe('original');

    f.storage.failManifest = false;
    // A no-change sync must not send a delete that was computed for the failed commit.
    const originalAgain = await f.file('retry.txt', 'original');
    await sync.run([originalAgain]);
    expect(f.objects.has(old.objectKey)).toBe(true);
    expect(f.commits.every(({ deleted }) => deleted.length === 0)).toBe(true);
    const replacement = await f.file('retry.txt', 'new replacement');
    const recovered = await sync.run([replacement]);
    expect(recovered.failed).toEqual([]);
    expect(f.commits.at(-1)?.deleted).toEqual([old.objectKey]);
    expect(f.objects.has(old.objectKey)).toBe(false);
  });

  it('rechecks references on a conflict and protects keys still used by the adopted manifest', async () => {
    const f = await fixture();
    const sync = f.engine({ retentionDays: 0 });
    const first = await f.file('conflict.txt', 'initial');
    const baseline = (await sync.run([first])).manifest;
    const old = baseline.entries[first.entry.path];
    f.storage.conflicts = 1;
    f.storage.onConflict = async () => {
      const other = '/other-device/legacy-alias.txt';
      const latest: Manifest = { ...baseline, retentionDays: 7, entries: { ...baseline.entries, [other]: { ...old, path: other } } };
      f.objects.set(MANIFEST_OBJECT_KEY, Buffer.from(await vaultCrypto.encryptJson(f.key, latest)));
      f.storage.version += 1;
    };
    const second = await f.file('conflict.txt', 'updated version');
    const merged = await sync.run([second]);
    expect(merged.failed).toEqual([]);
    expect(merged.manifest.retentionDays).toBe(0);
    expect(merged.manifest.entries['/other-device/legacy-alias.txt'].objectKey).toBe(old.objectKey);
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
    };
    const merged = await sync.run([local]);
    expect(merged.failed).toEqual([]);
    const entry = merged.manifest.entries[filePath];
    expect(entry.versions?.map(({ size }) => size)).toEqual([Buffer.byteLength('other device update'), old.size]);
    expect(entry.versions?.[1].objectKey).toBe(old.objectKey);
    const dest = path.join(f.root, 'conflict-restore');
    expect(await sync.restore(dest, undefined, new Date(start + 2 * dayMs))).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('other device update');
    expect(await sync.restore(dest, undefined, f.clock.date)).toEqual({ restored: 1 });
    expect(await readFile(f.restoredPath(dest, filePath), 'utf8')).toBe('local update');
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
    const other = f.engine({ stateStore: { load: () => state.load(), async save() { throw new Error('state is read-only'); } } });
    const result = await other.run([updated]);
    expect(result.uploaded).toBe(1);
    expect(result.manifest.entries[original.entry.path].missingSince).toBeUndefined();
    expect(result.failed).toEqual([{ path: '<sync-state>', error: 'state is read-only' }]);
    expect(await other.restore(path.join(f.root, 'restored'))).toEqual({ restored: 1 });
  });
});

describe('strict remote manifest loading', () => {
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
      version: mode === 'schema' ? 99 : 1, generatedAt, retentionDays: mode === 'retention' ? 1 : 7, entries,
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
