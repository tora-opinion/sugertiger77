import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MANIFEST_OBJECT_KEY, MULTIPART_THRESHOLD_BYTES, type Manifest } from 'r2-vault-contracts';
import { createSyncEngine, openDiskDestination, readVaultVersions, selectDiskVault, vaultCrypto } from '../../src/index.js';
import { DISK_FREE_RESERVE, DISK_LOCK_STALE_MS } from '../../src/sync/disk-files.js';
import { createFileStateStore, createMemoryStateStore } from '../../src/sync/state-store.js';

const witnessList = vi.hoisted(() => ({ afterRead: undefined as (() => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: vi.fn(actual.rename),
    async readdir(...args: Parameters<typeof actual.readdir>) {
      const entries = await actual.readdir(...args);
      if (basename(String(args[0])) === evidenceDirectory && witnessList.afterRead) {
        const afterRead = witnessList.afterRead;
        witnessList.afterRead = undefined;
        await afterRead();
      }
      return entries;
    },
  };
});

const owner = { userId: 'local-user', accountId: 'a'.repeat(64) };
const stageA = `manifest-${'a'.repeat(24)}.enc`;
const stageB = `manifest-${'b'.repeat(24)}.enc`;
const stageC = `manifest-${'c'.repeat(24)}.enc`;
const versionKey = 'd'.repeat(43);
const tempPaths: string[] = [];
const sizing = { partSize: () => 4, partCount: (size: number) => Math.ceil(size / 4) };
const evidenceDirectory = '.published-manifests';
const day = 86_400_000;

async function fixture(options?: Parameters<typeof openDiskDestination>[2]) {
  const parent = await mkdtemp(join(tmpdir(), 'r2-vault-disk-'));
  tempPaths.push(parent);
  const selected = join(parent, 'selected');
  await mkdir(selected);
  const identity = await selectDiskVault(selected, owner);
  const root = join(selected, 'r2-vault-backup', owner.userId);
  const objects = join(root, 'objects');
  const key = options?.manifestKey ?? randomBytes(32);
  const disk = await openDiskDestination(selected, identity, { ...options, manifestKey: key });
  return { parent, selected, root, objects, identity, disk, key };
}

function put(fetch: typeof globalThis.fetch, url: string, contents: string, size = Buffer.byteLength(contents)) {
  return fetch(url, { method: 'PUT', body: contents, headers: { 'content-length': String(size) } });
}

async function upload(disk: Awaited<ReturnType<typeof openDiskDestination>>, objectKey: string, contents: string) {
  const urls = await disk.api.uploadUrls([{ objectKey, size: Buffer.byteLength(contents) }]);
  expect((await put(disk.fetch, urls.get(objectKey)!, contents)).ok).toBe(true);
}

async function uploadManifest(
  disk: Awaited<ReturnType<typeof openDiskDestination>>, key: Uint8Array, stagingKey: string,
  fields: Partial<Pick<Manifest, 'entries' | 'pendingDeleted'>> = {},
) {
  const manifest: Manifest = { version: 4, generatedAt: new Date().toISOString(), entries: {}, ...fields };
  const encrypted = Buffer.from(await vaultCrypto.encryptJson(key, manifest));
  const url = (await disk.api.uploadUrls([{ objectKey: stagingKey, size: encrypted.length }])).get(stagingKey)!;
  expect((await disk.fetch(url, {
    method: 'PUT', body: encrypted, headers: { 'content-length': String(encrypted.length) },
  })).ok).toBe(true);
  return encrypted;
}

const pendingName = (objectKey: string) => `.uncommitted-${objectKey}`;

afterEach(async () => {
  witnessList.afterRead = undefined;
  vi.mocked(rename).mockReset();
  vi.restoreAllMocks();
  await Promise.all(tempPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function keepFile(path: string) {
  const stat = await lstat(path);
  return {
    entry: { path, size: stat.size, mtimeMs: stat.mtimeMs, isSymlink: false },
    classification: { path, verdict: 'keep' as const, reason: 'user-rule' as const, detail: '', confidence: 1, sensitive: false },
  };
}

describe('disk storage adapter', () => {
  it('uses CAS and deletion epochs, preserves the active manifest, and replays old adoption receipts', async () => {
    const { disk, objects, key } = await fixture();
    await disk.withWriteLock(async () => {
      const first = await uploadManifest(disk, key, stageA);
      await upload(disk, versionKey, 'data');
      await disk.api.commit([versionKey], []);
      const create = { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 };
      expect((await disk.api.commit([], [], create)).manifest).toEqual({ status: 'applied', version: 1 });
      await upload(disk, 'legacy-data', 'preserved');
      await disk.api.commit(['legacy-data'], []);
      await upload(disk, stageB, 'stale');
      await expect(disk.api.commit([], ['legacy-data'], { ...create, stagingKey: stageB, baseVersion: 1 }))
        .rejects.toMatchObject({ status: 409 });
      expect(await readFile(join(objects, 'legacy-data'), 'utf8')).toBe('preserved');
      expect((await disk.api.commit([], [], { ...create, stagingKey: stageB })).manifest)
        .toEqual({ status: 'conflict', version: 1 });
      await expect(lstat(join(objects, stageB))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(disk.api.commit([], [versionKey], undefined, 0)).rejects.toMatchObject({ status: 409 });
      await disk.api.commit([], [stageA], undefined, 1);
      await expect(disk.api.commit([], [versionKey])).rejects.toMatchObject({ status: 409 });
      await disk.api.commit([], [versionKey], undefined, 1);
      await disk.api.commit([], [versionKey], undefined, 1);
      const lookup = await disk.api.downloadUrls([MANIFEST_OBJECT_KEY]);
      expect(lookup.manifestDeletionEpoch).toBe(1);
      expect(Buffer.from(await (await disk.fetch(lookup.get(MANIFEST_OBJECT_KEY)!)).arrayBuffer())).toEqual(first);
      await upload(disk, stageB, 'wrong epoch');
      await expect(disk.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 0 })).rejects.toMatchObject({ status: 409 });
      await uploadManifest(disk, key, stageC);
      expect((await disk.api.commit([], [], { stagingKey: stageC, baseVersion: 1, deletionEpoch: 1 })).manifest)
        .toEqual({ status: 'applied', version: 2 });
      expect((await disk.api.commit([], [], create)).manifest).toEqual({ status: 'applied', version: 1 });
      expect((await disk.api.commit(['missing'], [])).missingObjectKeys).toEqual(['missing']);
      await expect(lstat(join(objects, versionKey))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('selects an intact newer slot when the older state is corrupt', async () => {
    const { disk, root, selected, identity, key } = await fixture();
    await disk.withWriteLock(async () => {
      await uploadManifest(disk, key, stageA);
      await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 });
    });
    await writeFile(join(root, 'manifest-state-a.json'), '{');
    const reopened = await openDiskDestination(selected, identity, { manifestKey: key });
    expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestVersion).toBe(1);
    await reopened.withWriteLock(async () => {
      await uploadManifest(reopened, key, stageB);
      expect((await reopened.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 0 })).manifest)
        .toEqual({ status: 'applied', version: 2 });
    });
  });

  it.each(['before slot', 'before witness', 'after witness'] as const)('reopens after interruption %s', async (point) => {
    const { disk, objects, selected, identity, key } = await fixture();
    const reader = await openDiskDestination(selected, identity);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const expected = point === 'before slot' ? 0 : 1;
    const evidence = join(objects, evidenceDirectory);
    let checkedReader = false;

    await disk.withWriteLock(async () => {
      const first = await uploadManifest(disk, key, stageA);
      vi.mocked(rename).mockImplementation(async (from, to) => {
        const name = basename(String(to));
        const boundary = point === 'before slot' ? name === 'manifest-state-b.json' : name.startsWith('1-0-');
        if (!boundary) return actual.rename(from, to);
        if (point === 'after witness') await actual.rename(from, to);
        // This reader holds no lock and runs while the writer is paused at the boundary.
        const snapshot = await reader.api.downloadUrls([MANIFEST_OBJECT_KEY]);
        expect(snapshot.manifestVersion).toBe(expected);
        if (expected) expect(Buffer.from(await (await reader.fetch(snapshot.get(MANIFEST_OBJECT_KEY)!)).arrayBuffer())).toEqual(first);
        checkedReader = true;
        throw Object.assign(new Error('interrupted state write'), { code: 'EIO' });
      });
      await expect(disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 }))
        .rejects.toMatchObject({ code: 'destination_unavailable' });
    });
    expect(checkedReader).toBe(true);
    vi.mocked(rename).mockReset();
    expect((await readdir(evidence)).some((name) => name.startsWith('1-0-'))).toBe(point === 'after witness');
    const reopened = await openDiskDestination(selected, identity, { manifestKey: key });
    expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestVersion).toBe(expected);
    await reopened.withWriteLock(async () => {
      if (expected) expect((await readdir(evidence)).some((name) => name.startsWith('1-0-'))).toBe(true);
      expect((await reopened.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 })).manifest)
        .toEqual({ status: 'applied', version: 1 });
    });
  });

  it('retries when a reader saw old witnesses and both slots have since advanced', async () => {
    const { disk, selected, identity, key } = await fixture();
    const reader = await openDiskDestination(selected, identity);
    let second: Buffer | undefined;
    witnessList.afterRead = () => disk.withWriteLock(async () => {
      await uploadManifest(disk, key, stageA);
      await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 });
      second = await uploadManifest(disk, key, stageB);
      await disk.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 0 });
    });
    const snapshot = await reader.api.downloadUrls([MANIFEST_OBJECT_KEY]);
    expect(snapshot.manifestVersion).toBe(2);
    expect(Buffer.from(await (await reader.fetch(snapshot.get(MANIFEST_OBJECT_KEY)!)).arrayBuffer())).toEqual(second);
  });

  it.each(['writer finishes', 'writer times out'] as const)('handles an inconsistent snapshot when the %s', async (outcome) => {
    const { disk, selected, identity, key } = await fixture();
    const reader = await openDiskDestination(selected, identity);
    let releaseWriter!: () => void;
    const holdWriter = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let invalidateSnapshot!: () => void;
    let failWriter!: (error: unknown) => void;
    const invalidated = new Promise<void>((resolve, reject) => { invalidateSnapshot = resolve; failWriter = reject; });
    let writer: Promise<void> | undefined;
    witnessList.afterRead = () => {
      writer = disk.withWriteLock(async () => {
        await uploadManifest(disk, key, stageA);
        await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 });
        await uploadManifest(disk, key, stageB);
        await disk.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 0 });
        if (outcome === 'writer times out') vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 31_000);
        invalidateSnapshot();
        await holdWriter;
        await uploadManifest(disk, key, stageC);
        await disk.api.commit([], [], { stagingKey: stageC, baseVersion: 2, deletionEpoch: 0 });
      });
      void writer.catch(failWriter);
      return invalidated;
    };
    const read = reader.api.downloadUrls([MANIFEST_OBJECT_KEY]);
    try {
      if (outcome === 'writer times out') {
        await expect(read).rejects.toMatchObject({ code: 'busy' });
      } else {
        await invalidated;
        await expect(Promise.race([read.then(() => 'returned'), delay(125, 'waiting')])).resolves.toBe('waiting');
      }
    } finally {
      releaseWriter();
      await writer;
    }
    if (outcome === 'writer finishes') expect((await read).manifestVersion).toBe(3);
    expect((await reader.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestVersion).toBe(3);
  });

  it.each(['deletion', 'publication'] as const)('stops when both valid slots roll back behind %s evidence', async (change) => {
    const { disk, root, objects, selected, identity, key } = await fixture();
    const slots = ['manifest-state-a.json', 'manifest-state-b.json'].map((name) => join(root, name));
    let previous: Buffer[] = [];
    await disk.withWriteLock(async () => {
      await upload(disk, versionKey, 'ciphertext');
      await disk.api.commit([versionKey], []);
      await uploadManifest(disk, key, stageA);
      await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 });
      previous = await Promise.all(slots.map((path) => readFile(path)));
      if (change === 'deletion') {
        await upload(disk, stageB, 'pending');
        await disk.api.commit([], [versionKey], undefined, 1);
      } else {
        await uploadManifest(disk, key, stageB);
        await disk.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 0 });
      }
    });
    const staged = await readFile(join(objects, stageB));
    await Promise.all(slots.map((path, index) => writeFile(path, previous[index]!)));
    const reopened = await openDiskDestination(selected, identity);
    await expect(reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).rejects.toMatchObject({ code: 'destination_state_corrupt' });
    await expect(reopened.withWriteLock(() => reopened.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 0 })))
      .rejects.toMatchObject({ code: 'destination_state_corrupt' });
    expect(await readFile(join(objects, stageB))).toEqual(staged);
    if (change === 'deletion') await expect(lstat(join(objects, versionKey))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses to resume if the legacy file reappears alongside a migrated state', async () => {
    const { disk, root } = await fixture();
    await writeFile(join(root, 'manifest-state.json'), JSON.stringify({ adopted: [], deletionEpoch: 0, retiredCount: 0 }));
    await expect(disk.withWriteLock(async () => undefined)).rejects.toMatchObject({ code: 'destination_state_corrupt' });
  });

  it('reads a T49 vault and fences its pending stages when migrating it for writes', async () => {
    const { selected, identity, root, objects } = await fixture();
    for (const slot of ['manifest-state-a.json', 'manifest-state-b.json']) await rm(join(root, slot));
    await rm(join(objects, evidenceDirectory), { recursive: true });
    await writeFile(join(root, 'manifest-state.json'), JSON.stringify({ adopted: [stageA], deletionEpoch: 2, retiredCount: 0 }));
    await writeFile(join(objects, stageA), 'legacy version');
    await writeFile(join(objects, stageB), 'legacy pending stage');
    const disk = await openDiskDestination(selected, identity);
    const snapshot = await disk.api.downloadUrls([MANIFEST_OBJECT_KEY]);
    expect(snapshot.manifestVersion).toBe(1);
    expect(snapshot.manifestDeletionEpoch).toBe(2);
    expect(await (await disk.fetch(snapshot.get(MANIFEST_OBJECT_KEY)!)).text()).toBe('legacy version');
    await disk.withWriteLock(async () => {
      expect((await disk.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestDeletionEpoch).toBe(3);
      await expect(disk.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 2 })).rejects.toMatchObject({ status: 409 });
      expect((await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 })).manifest)
        .toEqual({ status: 'applied', version: 1 });
    });
    expect(await readFile(join(root, 'manifest-state.legacy.json'), 'utf8')).toContain(stageA);
    await expect(lstat(join(root, 'manifest-state.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['before second slot', 'before archive', 'after archive'] as const)('resumes legacy migration %s', async (point) => {
    const { selected, identity, root, objects, disk } = await fixture();
    for (const slot of ['manifest-state-a.json', 'manifest-state-b.json']) await rm(join(root, slot));
    await rm(join(objects, evidenceDirectory), { recursive: true });
    const legacy = join(root, 'manifest-state.json');
    const archive = join(root, 'manifest-state.legacy.json');
    const original = JSON.stringify({ adopted: [stageA], deletionEpoch: 2, retiredCount: 0 });
    await writeFile(legacy, original);
    await writeFile(join(objects, stageA), 'legacy version');
    const reader = await openDiskDestination(selected, identity);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let checkedReader = false;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      const boundary = point === 'before second slot' ? 'manifest-state-b.json' : basename(archive);
      if (basename(String(to)) !== boundary) return actual.rename(from, to);
      if (point === 'after archive') await actual.rename(from, to);
      expect(await readFile(point === 'after archive' ? archive : legacy, 'utf8')).toBe(original);
      const snapshot = await reader.api.downloadUrls([MANIFEST_OBJECT_KEY]);
      expect(snapshot.manifestVersion).toBe(1);
      expect(snapshot.manifestDeletionEpoch).toBe(point === 'after archive' ? 3 : 2);
      expect(await (await reader.fetch(snapshot.get(MANIFEST_OBJECT_KEY)!)).text()).toBe('legacy version');
      checkedReader = true;
      throw Object.assign(new Error('interrupted migration'), { code: 'EIO' });
    });
    await expect(disk.withWriteLock(async () => undefined)).rejects.toMatchObject({ code: 'destination_unavailable' });
    expect(checkedReader).toBe(true);
    vi.mocked(rename).mockReset();
    const reopened = await openDiskDestination(selected, identity);
    expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestVersion).toBe(1);
    await reopened.withWriteLock(async () => {
      expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestDeletionEpoch).toBe(3);
    });
    expect(await readFile(archive, 'utf8')).toBe(original);
    await expect(lstat(legacy)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reclaims temporary files, incomplete parts, uncommitted ciphertext and legacy reservations after 24 hours', async () => {
    const { disk, root, objects, selected, identity, key } = await fixture({ multipartSizing: sizing });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const temp = '.tmp-00000000-0000-0000-0000-000000000000';
    const parts = join(root, 'parts');
    const incomplete = [join(root, temp), join(parts, temp), join(objects, temp),
      join(objects, 'abandoned.tmp'), join(objects, evidenceDirectory, temp)];
    await disk.withWriteLock(async () => {
      for (const name of ['live', 'historical', 'deletion-pending', 'abandoned', 'fresh']) await upload(disk, name, 'encrypted');
      await disk.api.commit(['live', 'historical', 'deletion-pending'], []);
      await uploadManifest(disk, key, stageA);
      await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 });
      await uploadManifest(disk, key, stageB);
      await disk.api.commit([], [], { stagingKey: stageB, baseVersion: 1, deletionEpoch: 0 });
      await upload(disk, stageC, 'pending publication');
      const { uploadId } = await disk.api.multipartCreate('abandoned-multi', 4);
      const contender = await openDiskDestination(selected, identity);
      await expect(contender.withWriteLock(async () => undefined)).rejects.toMatchObject({ code: 'busy' });
      const urls = await disk.api.multipartPartUrls('abandoned-multi', uploadId, [1]);
      await put(disk.fetch, urls.get(1)!, 'part');
      incomplete.push(join(parts, `${uploadId}.1`));
    });
    for (const name of ['live', 'historical', 'deletion-pending', 'abandoned', 'untracked', stageC]) {
      await writeFile(join(root, `.reserve-${name}`), 'null');
      await utimes(join(root, `.reserve-${name}`), new Date(now), new Date(now));
    }
    await writeFile(join(objects, 'untracked'), 'encrypted');
    for (const path of incomplete.slice(0, -1)) await writeFile(path, 'partial');
    incomplete.push(join(objects, pendingName('abandoned')));
    for (const path of incomplete) await utimes(path, new Date(now), new Date(now));
    await utimes(join(objects, pendingName('fresh')), new Date(now + day), new Date(now + day));
    const reopened = await openDiskDestination(selected, identity);
    await reopened.withWriteLock(async () => {
      for (const path of incomplete) await expect(lstat(path)).resolves.toBeDefined();
    });
    clock.mockReturnValue(now + day + 1_000);
    await writeFile(join(objects, 'fresh.tmp'), 'partial');
    await utimes(join(objects, 'fresh.tmp'), new Date(now + day), new Date(now + day));
    await reopened.withWriteLock(async () => {
      expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestDeletionEpoch).toBe(0);
      for (const path of incomplete) await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    expect((await readdir(objects)).sort()).toEqual([
      evidenceDirectory, 'deletion-pending', pendingName('fresh'), 'fresh.tmp', 'historical', 'live', stageA, stageB, stageC, 'untracked',
    ].sort());
    expect((await readdir(root)).filter((name) => name.startsWith('.reserve-'))).toEqual([]);
  });

  it.each(['current', 'historical'] as const)('rejects a manifest with uncommitted %s ciphertext', async (reference) => {
    const { disk, objects, key } = await fixture();
    const filePath = 'example.txt';
    const uploadedAt = new Date().toISOString();
    const data = { objectKey: 'current', size: 4, mtimeMs: 0, sha256: 'a'.repeat(64), uploadedAt };
    const history = { ...data, objectKey: 'historical', supersededAt: uploadedAt };
    await disk.withWriteLock(async () => {
      await upload(disk, data.objectKey, 'data');
      await upload(disk, history.objectKey, 'past');
      await disk.api.commit([reference === 'current' ? history.objectKey : data.objectKey], []);
      await uploadManifest(disk, key, stageA, { entries: { [filePath]: { ...data, path: filePath, versions: [history] } } });
      const operation = { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 };
      await expect(disk.api.commit([], [], operation)).rejects.toMatchObject({ status: 409 });
      expect((await disk.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestVersion).toBe(0);
      await expect(readFile(join(objects, pendingName(reference)), 'utf8')).resolves.toBe(reference === 'current' ? 'data' : 'past');
      await disk.api.commit([reference], []);
      expect((await disk.api.commit([], [], operation)).manifest).toEqual({ status: 'applied', version: 1 });
    });
  });

  it('confirms a data commit after the rename succeeded but its receipt was lost', async () => {
    const { disk, selected, identity, objects } = await fixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    await disk.withWriteLock(async () => {
      await upload(disk, 'kept', 'ciphertext');
      await utimes(join(objects, pendingName('kept')), new Date(now), new Date(now));
      vi.mocked(rename).mockImplementationOnce(async (from, to) => {
        await actual.rename(from, to);
        throw Object.assign(new Error('interrupted data commit'), { code: 'EIO' });
      });
      await expect(disk.api.commit(['kept'], [])).rejects.toMatchObject({ code: 'destination_unavailable' });
    });
    clock.mockReturnValue(now + day + 1_000);
    const reopened = await openDiskDestination(selected, identity);
    await reopened.withWriteLock(async () => {
      expect(await reopened.api.commit(['kept'], [])).not.toHaveProperty('missingObjectKeys');
      await expect(readFile(join(objects, 'kept'), 'utf8')).resolves.toBe('ciphertext');
      expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestDeletionEpoch).toBe(0);
    });
  });

  it('excludes a second writer, keeps a fresh abandoned lock, and reclaims it when stale', async () => {
    const { disk, root, selected, identity } = await fixture();
    const second = await openDiskDestination(selected, identity);
    await disk.withWriteLock(async () => {
      await expect(second.withWriteLock(async () => undefined)).rejects.toMatchObject({ code: 'busy' });
    });
    await expect(second.withWriteLock(async () => 'acquired')).resolves.toBe('acquired');
    const stale = join(root, '.write-0000000000000000-42-12345678-1234-1234-1234-123456789012.lock');
    await writeFile(stale, '');
    await expect(second.withWriteLock(async () => undefined)).rejects.toMatchObject({ code: 'busy' });
    const past = new Date(Date.now() - DISK_LOCK_STALE_MS - 5_000);
    await utimes(stale, past, past);
    await expect(second.withWriteLock(async () => 'recovered')).resolves.toBe('recovered');
    await expect(lstat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('publishes only complete writes and rejects traversal, invalid Windows names and a data overwrite', async () => {
    const { disk, objects } = await fixture();
    await disk.withWriteLock(async () => {
      for (const objectKey of ['..', '../outside', '..\\outside', 'C:outside', 'a/b', 'NUL.enc', 'abc\n']) {
        await expect(disk.api.uploadUrls([{ objectKey, size: 1 }])).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(disk.api.downloadUrls([objectKey])).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(disk.api.commit([], [objectKey], undefined, 0)).rejects.toMatchObject({ code: 'invalid_request' });
      }
      await expect(disk.fetch('https://disk.invalid/get/../get/a')).rejects.toMatchObject({ code: 'invalid_request' });
      const urls = await disk.api.uploadUrls([{ objectKey: 'atomic', size: 5 }]);
      const url = urls.get('atomic')!;
      await expect(put(disk.fetch, url, 'part', 5)).rejects.toMatchObject({ code: 'invalid_request' });
      expect(await readdir(objects)).toEqual([evidenceDirectory]);
      await put(disk.fetch, url, 'whole');
      await expect(disk.api.uploadUrls([{ objectKey: 'atomic', size: 3 }])).rejects.toMatchObject({ status: 409 });
      expect(await readFile(join(objects, pendingName('atomic')), 'utf8')).toBe('whole');
      await disk.api.commit(['atomic'], []);
      expect((await readdir(objects)).sort()).toEqual([evidenceDirectory, 'atomic']);
      expect(await readFile(join(objects, 'atomic'), 'utf8')).toBe('whole');
    });
  });

  it('atomically replaces parts, validates ETags and content on completion, and cleans up aborts', async () => {
    const { disk, objects, root } = await fixture({ multipartSizing: sizing });
    await disk.withWriteLock(async () => {
      const { uploadId } = await disk.api.multipartCreate('multi', 6);
      const urls = await disk.api.multipartPartUrls('multi', uploadId, [1, 2]);
      const p1 = await put(disk.fetch, urls.get(1)!, 'abcd');
      const p2 = await put(disk.fetch, urls.get(2)!, 'ef');
      await expect(put(disk.fetch, urls.get(1)!, 'bad', 4)).rejects.toMatchObject({ code: 'invalid_request' });
      const replaced = await put(disk.fetch, urls.get(1)!, 'ABCD');
      const last = { partNumber: 2, etag: p2.headers.get('etag')! };
      await expect(disk.api.multipartComplete('multi', uploadId, [{ partNumber: 1, etag: p1.headers.get('etag')! }, last]))
        .rejects.toMatchObject({ code: 'invalid_request' });
      const parts = [{ partNumber: 1, etag: replaced.headers.get('etag')! }, last];
      await writeFile(join(root, 'parts', `${uploadId}.2`), 'xx');
      await expect(disk.api.multipartComplete('multi', uploadId, parts)).rejects.toMatchObject({ code: 'invalid_request' });
      expect(await readdir(objects)).toEqual([evidenceDirectory]);
      await put(disk.fetch, urls.get(2)!, 'ef');
      await expect(disk.api.multipartComplete('multi', uploadId, parts)).resolves.toEqual({ size: 6 });
      expect(await readFile(join(objects, pendingName('multi')), 'utf8')).toBe('ABCDef');
      await disk.api.commit(['multi'], []);
      expect(await readFile(join(objects, 'multi'), 'utf8')).toBe('ABCDef');
      const aborted = await disk.api.multipartCreate('other', 6);
      const abortUrls = await disk.api.multipartPartUrls('other', aborted.uploadId, [1]);
      await put(disk.fetch, abortUrls.get(1)!, 'part');
      await disk.api.multipartAbort('other', aborted.uploadId);
      expect(await readdir(join(root, 'parts'))).toEqual([]);
      expect((await readdir(objects)).sort()).toEqual([evidenceDirectory, 'multi']);
    });
  });

  it('discards partial assembly on cancellation and allows a fresh multipart upload', async () => {
    const controller = new AbortController();
    let interruptAssembly = false;
    const { disk, root, objects, selected, identity } = await fixture({
      multipartSizing: sizing,
      signal: controller.signal,
      async freeBytes(vaultRoot) {
        if (interruptAssembly) {
          const directory = join(vaultRoot, 'parts');
          const temporary = (await readdir(directory)).find((name) => name.startsWith('.tmp-'));
          if (temporary && (await lstat(join(directory, temporary))).size > 0) controller.abort();
        }
        return BigInt(DISK_FREE_RESERVE + 1024);
      },
    });
    const uploadParts = async (destination: typeof disk) => {
      const { uploadId } = await destination.api.multipartCreate('multi', 10);
      const contents = ['abcd', 'efgh', 'ij'];
      const numbers = [1, 2, 3];
      const urls = await destination.api.multipartPartUrls('multi', uploadId, numbers);
      const parts = await Promise.all(numbers.map(async (partNumber) => {
        const response = await put(destination.fetch, urls.get(partNumber)!, contents[partNumber - 1]!);
        return { partNumber, etag: response.headers.get('etag')! };
      }));
      return { uploadId, parts };
    };
    await disk.withWriteLock(async () => {
      const { uploadId, parts } = await uploadParts(disk);
      interruptAssembly = true;
      await expect(disk.api.multipartComplete('multi', uploadId, parts)).rejects.toMatchObject({ name: 'AbortError' });
      expect(await readdir(objects)).toEqual([evidenceDirectory]);
      expect(await readdir(join(root, 'parts'))).toEqual([`${uploadId}.3`]);
      await disk.api.multipartAbort('multi', uploadId);
      expect(await readdir(join(root, 'parts'))).toEqual([]);
    });
    const reopened = await openDiskDestination(selected, identity, { multipartSizing: sizing });
    await reopened.withWriteLock(async () => {
      const { uploadId, parts } = await uploadParts(reopened);
      await reopened.api.multipartComplete('multi', uploadId, parts);
      await reopened.api.commit(['multi'], []);
      expect(await readFile(join(objects, 'multi'), 'utf8')).toBe('abcdefghij');
    });
  });

  it('keeps a 1 GiB reserve and allows already written data to be committed after a full error', async () => {
    let available = BigInt(DISK_FREE_RESERVE + 10);
    const { disk, objects, key } = await fixture({ freeBytes: async () => available });
    await disk.withWriteLock(async () => {
      await upload(disk, 'kept', 'yes');
      const url = (await disk.api.uploadUrls([{ objectKey: 'too-large', size: 12 }])).get('too-large')!;
      await expect(put(disk.fetch, url, '123456789012')).rejects.toMatchObject({ code: 'destination_full' });
      expect(await disk.api.commit(['kept'], [])).not.toHaveProperty('missingObjectKeys');
      expect((await readdir(objects)).sort()).toEqual([evidenceDirectory, 'kept']);
      // The manifest can still use available bytes even though new data writes are stopped.
      available += 4096n;
      await uploadManifest(disk, key, stageA);
      expect((await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 })).manifest?.status).toBe('applied');
    });
    await expect(disk.verify()).rejects.toMatchObject({ code: 'destination_full' });
  });

  it('refuses a removed vault, a different marker, and an objects-directory link', async () => {
    const { disk, selected, identity, root, objects, parent } = await fixture();
    await disk.withWriteLock(async () => {
      await upload(disk, 'kept', 'safe');
      await disk.api.commit(['kept'], []);
    });
    await expect(openDiskDestination(selected, { ...identity, vaultId: '00112233-4455-6677-8899-aabbccddeeff' }))
      .rejects.toMatchObject({ code: 'destination_unavailable' });
    const moved = join(parent, 'moved');
    await rename(root, moved);
    await expect(disk.api.downloadUrls(['kept'])).rejects.toMatchObject({ code: 'destination_unavailable' });
    await expect(openDiskDestination(selected, identity)).rejects.toMatchObject({ code: 'destination_unavailable' });
    expect(await readFile(join(moved, 'objects', 'kept'), 'utf8')).toBe('safe');
    await expect(lstat(objects)).rejects.toMatchObject({ code: 'ENOENT' });
    await rename(moved, root);
    const other = join(parent, 'other-objects');
    await rename(objects, other);
    await symlink(other, objects, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(openDiskDestination(selected, identity)).rejects.toMatchObject({ code: 'destination_unavailable' });
  });

  it('does not publish a PUT if the marker changes after writing starts', async () => {
    const { disk, root, objects } = await fixture();
    await disk.withWriteLock(async () => {
      await upload(disk, 'previous', 'unchanged');
      await disk.api.commit(['previous'], []);
      const url = (await disk.api.uploadUrls([{ objectKey: 'interrupted', size: 6 }])).get('interrupted')!;
      const body = Readable.from((async function* () {
        yield Buffer.from('one');
        await writeFile(join(root, 'vault.json'), '{}');
        yield Buffer.from('two');
      })());
      await expect(disk.fetch(url, {
        method: 'PUT', body: body as unknown as BodyInit, duplex: 'half', headers: { 'content-length': '6' },
      } as RequestInit)).rejects.toMatchObject({ code: 'destination_unavailable' });
      expect((await readdir(objects)).sort()).toEqual([evidenceDirectory, 'previous']);
      expect(await readFile(join(objects, 'previous'), 'utf8')).toBe('unchanged');
    });
    await expect(disk.verify()).rejects.toMatchObject({ code: 'destination_unavailable' });
  });
});

it.each([
  ['a peer publication', false],
  ['a peer publication', true],
  ['a peer deletion', false],
  ['a peer deletion', true],
] as const)('recovers committed data after %s (stage lost: %s)', async (change, loseStage) => {
  const now = Date.now();
  let clock = now;
  const serverTimeMs = () => clock;
  const { parent, selected, identity, objects, disk, key } = await fixture({ serverTimeMs });
  const filePath = join(parent, 'interrupted.txt');
  const scope = { scannedRoots: [parent], unreadable: [] };
  const statePath = join(parent, 'device-a.json');
  const stateStore = createFileStateStore(statePath);
  const engineOptions = { crypto: vaultCrypto, key, now: () => new Date(clock), monotonicNow: () => 0 };
  const peerDeletes = change === 'a peer deletion';
  if (peerDeletes) {
    await disk.withWriteLock(async () => {
      await upload(disk, versionKey, 'expired ciphertext');
      await disk.api.commit([versionKey], []);
      await uploadManifest(disk, key, stageA, { pendingDeleted: [
        { key: versionKey, path: join(parent, 'removed.txt'), enqueuedAt: new Date(now - 8 * day).toISOString() },
      ] });
      await disk.api.commit([], [], { stagingKey: stageA, baseVersion: 0, deletionEpoch: 0 });
    });
  }

  await writeFile(filePath, 'device A version');
  const interrupted = createSyncEngine({ ...disk, ...engineOptions, stateStore, api: {
    ...disk.api,
    async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      if (manifest) throw new Error('interrupted before publication');
      return disk.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
    },
  } });
  const candidate = await keepFile(filePath);
  expect((await disk.withWriteLock(() => interrupted.run([candidate], undefined, { scope }))).failed)
    .toEqual([{ path: MANIFEST_OBJECT_KEY, error: 'Manifest save failed: interrupted before publication' }]);
  const journal = await stateStore.load();
  const [[ciphertext, uploadRecord]] = journal.unpublishedUploads!;
  expect(uploadRecord).toMatchObject({ path: filePath });
  expect(uploadRecord).not.toHaveProperty('dataCommitPending');
  expect(journal.pendingManifest).toMatchObject({ baseVersion: peerDeletes ? 1 : 0, deletionEpoch: 0 });
  const staged = join(objects, journal.pendingManifest!.stagingKey);
  await expect(lstat(staged)).resolves.toBeDefined();
  await expect(lstat(join(objects, ciphertext))).resolves.toBeDefined();
  await rm(filePath);

  clock += 60_000;
  const peerDisk = await openDiskDestination(selected, identity, { manifestKey: key, serverTimeMs });
  const peer = createSyncEngine({ ...peerDisk, ...engineOptions, stateStore: createFileStateStore(join(parent, 'device-b.json')) });
  if (!peerDeletes) await writeFile(filePath, 'device B version');
  const peerCandidates = peerDeletes ? [] : [await keepFile(filePath)];
  const peerResult = await peerDisk.withWriteLock(() => peer.run(peerCandidates, undefined, { scope }));
  expect(peerResult.failed).toEqual([]);
  const peerKey = peerResult.manifest.entries[filePath]?.objectKey;
  if (peerDeletes) {
    expect(peerResult.manifest.pendingDeleted?.map(({ key }) => key)).toEqual([versionKey]);
    await expect(lstat(join(objects, versionKey))).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    expect(peerKey).toEqual(expect.any(String));
    await rm(filePath);
  }
  expect(await peerDisk.api.downloadUrls([MANIFEST_OBJECT_KEY])).toMatchObject({
    manifestVersion: 1, manifestDeletionEpoch: peerDeletes ? 1 : 0,
  });
  if (loseStage) await rm(staged);

  clock += 60_000;
  const reopened = await openDiskDestination(selected, identity, { manifestKey: key, serverTimeMs });
  const restartedStore = createFileStateStore(statePath);
  const restarted = createSyncEngine({ ...reopened, ...engineOptions, stateStore: restartedStore });
  const recovered = await reopened.withWriteLock(() => restarted.run([], undefined, { scope }));
  expect(recovered.failed).toEqual([]);
  expect(recovered.uploaded).toBe(1);
  expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestVersion).toBe(2);
  expect((await restartedStore.load()).unpublishedUploads).toBeUndefined();
  await expect(lstat(join(objects, ciphertext))).resolves.toBeDefined();
  await expect(lstat(staged)).rejects.toMatchObject({ code: 'ENOENT' });
  const entry = recovered.manifest.entries[filePath];
  if (peerDeletes) expect(entry?.objectKey).toBe(ciphertext);
  else {
    expect(entry?.objectKey).toBe(peerKey);
    expect(entry?.versions?.[0]?.objectKey).toBe(ciphertext);
  }
  const restore = async (name: string, asOf?: Date) => {
    const destination = join(parent, name);
    expect(await restarted.restore(destination, { asOf })).toEqual({ restored: 1 });
    const file = (await readdir(destination, { recursive: true })).find((path) => basename(path) === basename(filePath));
    return readFile(join(destination, file!), 'utf8');
  };
  if (!peerDeletes) expect(await restore('peer-restore')).toBe('device B version');
  expect(await restore('interrupted-restore', peerDeletes ? undefined : new Date(now))).toBe('device A version');
});

it('collects a completed upload interrupted before commit and uploads the original again', async () => {
  const { parent, selected, objects, identity, disk, key } = await fixture();
  const now = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  const filePath = join(parent, 'retry.txt');
  const statePath = join(parent, 'device-state.json');
  const stateStore = createFileStateStore(statePath);
  const engineOptions = { crypto: vaultCrypto, key, now: () => new Date(Date.now()) };
  const interrupted = createSyncEngine({ ...disk, ...engineOptions, stateStore, api: {
    ...disk.api,
    async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      if (uploaded.length) throw new Error('interrupted before data commit');
      return disk.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
    },
  } });
  await writeFile(filePath, 'source still available');
  const candidate = await keepFile(filePath);
  expect((await disk.withWriteLock(() => interrupted.run([candidate]))).failed)
    .toContainEqual({ path: filePath, error: 'Commit failed: interrupted before data commit' });
  const [[original, record]] = (await stateStore.load()).unpublishedUploads!;
  expect(record).toMatchObject({ path: filePath, dataCommitPending: true });
  const uncommitted = join(objects, pendingName(original));
  await expect(lstat(uncommitted)).resolves.toBeDefined();
  await expect(lstat(join(objects, original))).rejects.toMatchObject({ code: 'ENOENT' });
  await utimes(uncommitted, new Date(now), new Date(now));
  time.mockReturnValue(now + day + 1_000);

  const reopened = await openDiskDestination(selected, identity, { manifestKey: key });
  const restartedStore = createFileStateStore(statePath);
  const restarted = createSyncEngine({ ...reopened, ...engineOptions, stateStore: restartedStore });
  const result = await reopened.withWriteLock(async () => {
    expect(await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).toMatchObject({ manifestVersion: 0, manifestDeletionEpoch: 0 });
    await expect(lstat(uncommitted)).rejects.toMatchObject({ code: 'ENOENT' });
    return restarted.run([candidate]);
  });
  expect(result.failed).toEqual([]);
  expect(result.uploaded).toBe(1);
  expect(result.manifest.entries[filePath]?.objectKey).not.toBe(original);
  expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestDeletionEpoch).toBe(0);
  expect((await restartedStore.load()).unpublishedUploads).toBeUndefined();
  const destination = join(parent, 'restored');
  expect(await restarted.restore(destination)).toEqual({ restored: 1 });
  const file = (await readdir(destination, { recursive: true })).find((path) => basename(path) === basename(filePath));
  expect(await readFile(join(destination, file!), 'utf8')).toBe('source still available');
});

it.each([0, 1])('publishes a journaled manifest at base version %i after 24 hours with the source gone', async (baseVersion) => {
  const { parent, selected, root, objects, identity, disk, key } = await fixture();
  const now = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  const filePath = join(parent, 'interrupted.txt');
  const statePath = join(parent, 'device-state.json');
  const stateStore = createFileStateStore(statePath);
  const engineOptions = { crypto: vaultCrypto, key, stateStore, now: () => new Date(Date.now()), retentionDays: 7 as const };
  if (baseVersion) {
    const earlier = join(parent, 'earlier.txt');
    await writeFile(earlier, 'already published');
    const engine = createSyncEngine({ ...disk, ...engineOptions });
    const candidate = await keepFile(earlier);
    expect((await disk.withWriteLock(() => engine.run([candidate]))).failed).toEqual([]);
  }
  await writeFile(filePath, 'backup before interruption');
  const candidate = await keepFile(filePath);
  const interrupted = createSyncEngine({ ...disk, ...engineOptions, api: {
    ...disk.api,
    async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      if (!manifest) return disk.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
      throw new Error('publication interrupted');
    },
  } });
  expect((await disk.withWriteLock(() => interrupted.run([candidate]))).failed)
    .toEqual([{ path: MANIFEST_OBJECT_KEY, error: 'Manifest save failed: publication interrupted' }]);
  expect((await disk.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestVersion).toBe(baseVersion);
  const journal = await stateStore.load();
  expect(journal.pendingManifest).toMatchObject({ baseVersion, deletionEpoch: 0 });
  expect(journal.unpublishedUploads).toEqual([[expect.any(String), expect.objectContaining({ path: candidate.entry.path, sha256: expect.any(String) })]]);
  const staged = journal.pendingManifest!.stagingKey;
  const [[ciphertext]] = journal.unpublishedUploads!;
  await disk.withWriteLock(() => upload(disk, 'unrelated', 'old unused bytes'));
  await utimes(join(objects, pendingName('unrelated')), new Date(now), new Date(now));
  for (const name of [ciphertext, staged, 'unrelated']) {
    // Simulate reservation files left by an earlier version of the adapter.
    await writeFile(join(root, `.reserve-${name}`), 'null');
    await utimes(join(root, `.reserve-${name}`), new Date(now), new Date(now));
  }
  const partial = join(objects, 'unrelated.tmp');
  await writeFile(partial, 'incomplete bytes');
  await utimes(partial, new Date(now), new Date(now));
  await rm(filePath);
  time.mockReturnValue(now + 25 * 60 * 60_000);

  const reopened = await openDiskDestination(selected, identity, { manifestKey: key });
  const restartedStore = createFileStateStore(statePath);
  const restarted = createSyncEngine({ ...reopened, ...engineOptions, stateStore: restartedStore });
  const result = await reopened.withWriteLock(() => restarted.run([], undefined, { scope: { scannedRoots: [], unreadable: [] } }));
  expect(result.failed).toEqual([]);
  expect(result.manifest.entries[filePath]?.objectKey).toBe(ciphertext);
  const snapshot = await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY]);
  expect(snapshot.manifestVersion).toBe(baseVersion + 1);
  expect(snapshot.manifestDeletionEpoch).toBe(0);
  expect(snapshot.get(MANIFEST_OBJECT_KEY)).toMatch(new RegExp(`${staged}$`, 'u'));
  await expect(lstat(join(objects, ciphertext))).resolves.toBeDefined();
  await expect(lstat(join(objects, pendingName('unrelated')))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(lstat(partial)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await restartedStore.load()).pendingManifest).toBeUndefined();
  const restored = join(parent, 'restored');
  expect(await restarted.restore(restored, { filter: (path) => path === filePath })).toEqual({ restored: 1 });
  const output = (await readdir(restored, { recursive: true })).find((name) => name.endsWith('interrupted.txt'));
  expect(await readFile(join(restored, output!), 'utf8')).toBe('backup before interruption');
});

it('keeps a deferred rescue past 24 hours and publishes it from the disk journal alone', async () => {
  const { parent, selected, root, objects, identity, disk, key } = await fixture();
  const now = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  const filePath = join(parent, 'rescue.txt');
  const statePath = join(parent, 'device-state.json');
  const stateStore = createFileStateStore(statePath);
  const engineOptions = { crypto: vaultCrypto, key, now: () => new Date(Date.now()), retentionDays: 7 as const };
  const peer = createSyncEngine({ ...disk, ...engineOptions, now: () => new Date(now + 60_000), stateStore: createMemoryStateStore() });
  let peerPublished = false;
  const engine = createSyncEngine({ ...disk, ...engineOptions, stateStore, api: {
    ...disk.api,
    async commit(uploaded, deleted, manifest, deleteBaseVersion) {
      if (manifest && !peerPublished) {
        peerPublished = true;
        await writeFile(filePath, 'peer version');
        const result = await peer.run([await keepFile(filePath)]);
        expect(result.failed).toEqual([]);
      }
      return disk.api.commit(uploaded, deleted, manifest, deleteBaseVersion);
    },
  } });
  await writeFile(filePath, 'rescued version');
  const candidate = await keepFile(filePath);
  const result = await disk.withWriteLock(() => engine.run([candidate]));
  expect(result.failed).toEqual([{ path: filePath, error: 'Rescue history deferred: original upload time is unavailable' }]);
  const journal = await stateStore.load();
  expect(journal.unpublishedUploads).toEqual([[expect.any(String), expect.objectContaining({ path: filePath })]]);
  expect(journal.pendingManifest).toBeUndefined();
  const [[ciphertext]] = journal.unpublishedUploads!;
  await writeFile(join(root, `.reserve-${ciphertext}`), 'null');
  await utimes(join(root, `.reserve-${ciphertext}`), new Date(now), new Date(now));
  await rm(filePath);
  time.mockReturnValue(now + 25 * 60 * 60_000);

  const reopened = await openDiskDestination(selected, identity, { manifestKey: key });
  const restartedStore = createFileStateStore(statePath);
  const restarted = createSyncEngine({ ...reopened, ...engineOptions, stateStore: restartedStore });
  const recovered = await reopened.withWriteLock(async () => {
    await expect(lstat(join(objects, ciphertext))).resolves.toBeDefined();
    expect((await reopened.api.downloadUrls([MANIFEST_OBJECT_KEY])).manifestDeletionEpoch).toBe(0);
    return restarted.run([]);
  });
  expect(recovered.failed).toEqual([]);
  expect(recovered.manifest.entries[filePath]?.versions?.[0]?.objectKey).toBe(ciphertext);
  expect((await restartedStore.load()).unpublishedUploads).toBeUndefined();
  const restored = join(parent, 'restored');
  // The historical version becomes available when the saved rescue was written, even after the original is removed.
  expect(await restarted.restore(restored, { asOf: new Date(now) })).toEqual({ restored: 1 });
  const output = (await readdir(restored, { recursive: true })).find((name) => name.endsWith('rescue.txt'));
  expect(await readFile(join(restored, output!), 'utf8')).toBe('rescued version');
});

it('backs up and restores a multipart file with room for one copy and the free space reserve', async () => {
  const payload = Buffer.alloc(MULTIPART_THRESHOLD_BYTES + 1024, 0x5a);
  const encryptedSize = vaultCrypto.ciphertextSize(payload.byteLength);
  // Leave a little room for the manifest, well under the cost of duplicating even one full part.
  const capacity = BigInt(DISK_FREE_RESERVE + encryptedSize + 64 * 1024);
  const { parent, disk, root, key } = await fixture({
    async freeBytes(vaultRoot) {
      let used = 0n;
      for (const name of await readdir(vaultRoot, { recursive: true })) {
        const info = await lstat(join(vaultRoot, name), { bigint: true });
        if (info.isFile()) used += info.size;
      }
      return capacity - used;
    },
  });
  const source = join(parent, 'multipart.bin');
  await writeFile(source, payload);
  const engine = createSyncEngine({ ...disk, crypto: vaultCrypto, key, stateStore: createMemoryStateStore() });
  const candidate = await keepFile(source);
  const result = await disk.withWriteLock(() => engine.run([candidate]));
  expect(result.failed).toEqual([]);
  expect(result.uploaded).toBe(1);
  expect(await readdir(join(root, 'parts'))).toEqual([]);
  const restored = join(parent, 'restored');
  expect(await engine.restore(restored)).toEqual({ restored: 1 });
  const output = (await readdir(restored, { recursive: true })).find((name) => name.endsWith('multipart.bin'));
  expect((await readFile(join(restored, output!))).equals(payload)).toBe(true);
}, 30_000);

it('round-trips encrypted files, skips rewrites, keeps generations, and later collects expired deletions', async () => {
  const { parent, selected, objects, identity } = await fixture();
  const source = join(parent, 'source');
  await mkdir(source);
  const changed = join(source, 'changed.txt');
  const removed = join(source, 'removed.txt');
  await writeFile(changed, 'original version');
  await writeFile(removed, 'deleted version');
  const key = randomBytes(32);
  const stateStore = createMemoryStateStore();
  const start = Date.parse('2026-01-01T00:00:00Z');
  let clock = start;
  let online = true;
  const scope = { scannedRoots: [source], unreadable: [] };
  const run = async (paths: string[]) => {
    const disk = await openDiskDestination(selected, identity, { manifestKey: key, serverTimeMs: () => online ? clock : undefined });
    const engine = createSyncEngine({ ...disk, crypto: vaultCrypto, key, stateStore, now: () => new Date(clock), retentionDays: 7 });
    const candidates = await Promise.all(paths.map(keepFile));
    const result = await disk.withWriteLock(() => engine.run(candidates, undefined, { scope }));
    expect(result.failed).toEqual([]);
    return { disk, engine, result };
  };
  const first = await run([changed, removed]);
  expect(first.result.uploaded).toBe(2);
  const knownObjects = (await readdir(objects)).sort();
  expect(await readFile(join(objects, first.result.manifest.entries[changed]!.objectKey), 'utf8')).not.toContain('original version');
  const firstRestore = join(parent, 'first-restore');
  expect((await first.engine.restore(firstRestore)).restored).toBe(2);
  const restoredChanged = async (root: string) => {
    const entry = (await readdir(root, { recursive: true })).find((name) => name.endsWith('changed.txt'));
    return readFile(join(root, entry!), 'utf8');
  };
  expect(await restoredChanged(firstRestore)).toBe('original version');
  expect((await run([changed, removed])).result.uploaded).toBe(0);
  expect((await readdir(objects)).sort()).toEqual(knownObjects);

  clock += day;
  online = false;
  await writeFile(changed, 'updated and longer version');
  await rm(removed);
  const offline = await run([changed]);
  expect(offline.result.warnings).toContain('deletion-paused-untrusted-clock');
  expect(offline.result.manifest.entries[removed]?.missingSinceUnverified).toBe(true);
  expect(offline.result.manifest.entries[changed]?.versions?.[0]?.supersededAtUnverified).toBe(true);
  const versionList = await readVaultVersions(offline.disk.api, offline.disk.fetch, vaultCrypto, key);
  expect(versionList.find((file) => file.path === changed)?.versions).toHaveLength(2);
  const historical = join(parent, 'historic-restore');
  expect((await offline.engine.restore(historical, { asOf: new Date(start + 60_000) })).restored).toBe(2);
  expect(await restoredChanged(historical)).toBe('original version');

  clock += 40 * day;
  online = true;
  const anchored = await run([changed]);
  expect(anchored.result.manifest.entries[removed]?.missingSinceUnverified).toBeUndefined();
  expect(anchored.result.manifest.entries[changed]?.versions).toHaveLength(1);
  clock += 8 * day;
  const expired = await run([changed]);
  expect(expired.result.manifest.entries[removed]).toBeUndefined();
  expect(expired.result.manifest.entries[changed]?.versions ?? []).toHaveLength(0);
  const outdated = first.result.manifest.entries[changed]!.objectKey;
  // Tombstones wait out the 7-day rescue window before their objects are removed.
  await run([changed]);
  await expect(lstat(join(objects, outdated))).resolves.toBeDefined();
  clock += 7 * day + 1;
  await run([changed]);
  await expect(lstat(join(objects, outdated))).rejects.toMatchObject({ code: 'ENOENT' });
  const latest = join(parent, 'latest-restore');
  expect((await expired.engine.restore(latest)).restored).toBe(1);
  expect(await restoredChanged(latest)).toBe('updated and longer version');
});
