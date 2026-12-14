import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFileStateStore,
  createMemoryStateStore,
  emptySyncState,
  type SyncState,
} from '../../src/sync/state-store.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), open: vi.fn(actual.open), readFile: vi.fn(actual.readFile), rename: vi.fn(actual.rename) };
});

const tempDirs: string[] = [];
const updatedAt = '2026-12-11T00:00:00.000Z';

async function makeTempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'r2-vault-state-'));
  tempDirs.push(directory);
  return directory;
}

function makeState(...knownPaths: string[]): SyncState {
  return { version: 1, knownPaths, updatedAt };
}

function expectEmptyState(state: SyncState): void {
  expect(state).toEqual({ version: 1, knownPaths: [], updatedAt: expect.any(String) });
  expect(new Date(state.updatedAt).toISOString()).toBe(state.updatedAt);
}

afterEach(async () => {
  vi.mocked(mkdir).mockClear();
  vi.mocked(rename).mockReset();
  vi.mocked(open).mockReset();
  vi.mocked(readFile).mockReset();
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('emptySyncState', () => {
  it('uses the supplied time or defaults to the current time', () => {
    expect(emptySyncState(new Date(updatedAt))).toEqual(makeState());
    const before = Date.now();
    const state = emptySyncState();
    expectEmptyState(state);
    expect(Date.parse(state.updatedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(state.updatedAt)).toBeLessThanOrEqual(Date.now());
  });
});

describe('createMemoryStateStore', () => {
  it('normalizes and copies initial, saved, and returned state', async () => {
    const initial = makeState('z', 'a', 'z');
    const store = createMemoryStateStore(initial);
    initial.knownPaths.push('extra');
    initial.updatedAt = 'changed';
    expect(await store.load()).toEqual(makeState('a', 'z'));

    const input = makeState('y', 'b', 'b');
    const save = store.save(input);
    input.knownPaths.reverse().push('extra');
    input.updatedAt = 'changed';
    await save;

    const output = await store.load();
    expect(output).toEqual(makeState('b', 'y'));
    output.knownPaths.length = 0;
    output.updatedAt = 'changed';
    expect(await store.load()).toEqual(makeState('b', 'y'));
  });

  it('round-trips an unpublished manifest staging key and pending publication', async () => {
    const store = createMemoryStateStore();
    const stagingKey = 'manifest-abcdefghijklmnop.enc';
    const state: SyncState = {
      ...makeState(),
      unpublishedUploads: [[stagingKey, null]],
      pendingManifest: { stagingKey, baseVersion: 0, deletionEpoch: 0, planFingerprint: '0'.repeat(64) },
    };

    await store.save(state);

    expect(await store.load()).toEqual(state);
  });
});

describe('createFileStateStore', () => {
  it('loads a legacy delete receipt and saves the keys independently of its manifest version', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const keys = ['deleted-a', 'deleted-b'];
    await writeFile(filePath, JSON.stringify({
      ...makeState('known/path'),
      acknowledgedDeletes: { manifestVersion: 42, keys: [...keys, keys[0]] },
    }));
    const store = createFileStateStore(filePath);
    const state = await store.load();
    const expected = { ...makeState('known/path'), acknowledgedDeletes: { keys } };
    expect(state).toEqual(expected);
    await store.save(state);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual(expected);
  });

  it('creates missing parents and round-trips state in lexicographic order without duplicates', async () => {
    const filePath = join(await makeTempDir(), 'nested', 'state', 'sync.json');
    const store = createFileStateStore(filePath);
    expectEmptyState(await store.load());

    await store.save(makeState('a', 'z', 'A', 'a'));
    const expected = makeState('A', 'a', 'z');
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual(expected);
    expect(await createFileStateStore(filePath).load()).toEqual(expected);
    if (process.platform !== 'win32') expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  });

  it('normalizes valid state already on disk', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    await writeFile(filePath, JSON.stringify(makeState('z', 'a', 'z')));
    expect(await createFileStateStore(filePath).load()).toEqual(makeState('a', 'z'));
  });

  it('aborts when the state path cannot be read as a file', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    await mkdir(filePath);
    await expect(createFileStateStore(filePath).load()).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it.each([
    ['broken JSON', '{'],
    ['empty file', ''],
    ['wrong shape', JSON.stringify({ ...makeState(), knownPaths: 'path' })],
    ['older version', JSON.stringify({ ...makeState('keep'), version: 0 })],
    ['newer version', JSON.stringify({ ...makeState('keep'), version: 2 })],
    ['non-string path', JSON.stringify({ ...makeState(), knownPaths: ['keep', 42] })],
    ['control character in path', JSON.stringify(makeState('keep', 'bad\u0085path'))],
    ['invalid timestamp', JSON.stringify({ ...makeState('keep'), updatedAt: 'invalid' })],
    ['numeric-like timestamp', JSON.stringify({ ...makeState('keep'), updatedAt: '0' })],
    ['impossible calendar date', JSON.stringify({ ...makeState('keep'), updatedAt: '2026-02-30T00:00:00.000Z' })],
    ['non-ISO timestamp', JSON.stringify({ ...makeState('keep'), updatedAt: '12/11/2026' })],
    ['out-of-range hour', JSON.stringify({ ...makeState('keep'), updatedAt: '2026-12-11T24:00:00.000Z' })],
  ])('returns empty state for %s', async (_label, contents) => {
    const filePath = join(await makeTempDir(), 'sync.json');
    await writeFile(filePath, contents);
    const store = createFileStateStore(filePath);
    const { recovered, recoveryReason, ...state } = await store.load();
    expectEmptyState(state);
    expect(recovered).toBe(true);
    expect(recoveryReason).toBe(['broken JSON', 'empty file'].includes(_label) ? 'invalid-json' : 'invalid-schema');
    const quarantined = await readdir(dirname(filePath));
    expect(quarantined).toEqual([expect.stringMatching(/^sync\.json\.corrupt-\d+-/)]);
    expect(await readFile(join(dirname(filePath), quarantined[0]!), 'utf8')).toBe(contents);
    expectEmptyState(await store.load());
  });

  it('returns empty state for invalid UTF-8 that would otherwise parse after replacement', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const contents = Buffer.concat([
      Buffer.from('{"version":1,"knownPaths":["bad'),
      Buffer.from([0xff]),
      Buffer.from(`path"],"updatedAt":"${updatedAt}"}`),
    ]);
    await writeFile(filePath, contents);
    expect(await createFileStateStore(filePath).load()).toMatchObject({ knownPaths: [], recovered: true, recoveryReason: 'invalid-json' });
  });

  it('accepts an ISO timestamp with an offset', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const state = { ...makeState('keep'), updatedAt: '2026-12-11T09:00:00+09:00' };
    await writeFile(filePath, JSON.stringify(state));
    expect(await createFileStateStore(filePath).load()).toEqual(state);
  });

  it('accepts and preserves fractional seconds beyond millisecond precision', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const state = { ...makeState('keep'), updatedAt: '2026-12-11T00:00:00.123456Z' };
    const store = createFileStateStore(filePath);
    await store.save(state);
    expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual(state);
    expect(await store.load()).toEqual(state);
  });

  it.each([10_000, -1])('round-trips the expanded year %i produced by toISOString', async (year) => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const state = { ...makeState('keep'), updatedAt: emptySyncState(new Date(Date.UTC(year, 0, 1))).updatedAt };
    const memoryStore = createMemoryStateStore();
    await memoryStore.save(state);
    expect(await memoryStore.load()).toEqual(state);

    const fileStore = createFileStateStore(filePath);
    await fileStore.save(state);
    expect(await fileStore.load()).toEqual(state);
  });

  it.each(['\u0000', '\n', '\u007f', '\u0085'])('rejects a path containing %j on save', async (character) => {
    const directory = await makeTempDir();
    const store = createFileStateStore(join(directory, 'sync.json'));
    await expect(store.save(makeState(`bad${character}path`))).rejects.toThrow(TypeError);
    expect(await readdir(directory)).toEqual([]);
  });

  it.each([
    ['wrong shape', { ...makeState(), knownPaths: 'path' }],
    ['wrong version', { ...makeState(), version: 2 }],
    ['non-string path', { ...makeState(), knownPaths: [42] }],
    ['invalid timestamp', { ...makeState(), updatedAt: 'invalid' }],
    ['numeric-like timestamp', { ...makeState(), updatedAt: '0' }],
    ['impossible calendar date', { ...makeState(), updatedAt: '2026-02-30T00:00:00.000Z' }],
    ['non-ISO timestamp', { ...makeState(), updatedAt: '12/11/2026' }],
    ['out-of-range hour', { ...makeState(), updatedAt: '2026-12-11T24:00:00.000Z' }],
  ])('rejects %s on save without replacing the previous state', async (_label, invalidState) => {
    const store = createFileStateStore(join(await makeTempDir(), 'sync.json'));
    await store.save(makeState('keep'));
    await expect(store.save(invalidState as unknown as SyncState)).rejects.toThrow(TypeError);
    expect(await store.load()).toEqual(makeState('keep'));
  });

  it('syncs and closes the temporary file before renaming it', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const events: string[] = [];
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args);
      if (args[0] === `${filePath}.lock.reclaim`) return handle;
      const directory = args[1] === 'r';
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation((...params) => {
        events.push('write');
        return write(...params);
      });
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        events.push(directory ? 'sync-dir' : 'sync-file');
        await sync();
      });
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        events.push(directory ? 'close-dir' : 'close-file');
        await close();
      });
      return handle;
    });
    vi.mocked(rename).mockImplementationOnce(async (...args) => {
      events.push('rename');
      await actual.rename(...args);
    });
    await createFileStateStore(filePath).save(makeState('keep'));
    expect(events).toEqual([
      'write', 'sync-file', 'close-file', 'rename',
      ...(process.platform === 'win32' ? [] : ['sync-dir', 'close-dir']),
    ]);
  });

  it('propagates a transient read error without quarantining the file', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const failure = Object.assign(new Error('busy'), { code: 'EBUSY' });
    await writeFile(filePath, JSON.stringify(makeState('keep')));
    vi.mocked(readFile).mockRejectedValueOnce(failure);
    const store = createFileStateStore(filePath);
    await expect(store.load()).rejects.toBe(failure);
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
    expect(await store.load()).toEqual(makeState('keep'));
  });

  it('allows one lock owner, recovers stale locks and releases the acquired lock', async () => {
    const directory = await makeTempDir();
    const filePath = join(directory, 'sync.json');
    const lockPath = `${filePath}.lock`;
    const first = createFileStateStore(filePath);
    const second = createFileStateStore(filePath);
    const release = (await first.acquireLock!());
    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({
      pid: process.pid, timestamp: expect.any(Number), token: expect.any(String),
    });
    await expect(second.acquireLock!()).rejects.toThrow('locked');
    await release();

    const stale = new Date(Date.now() - 11 * 60_000);
    await writeFile(lockPath, JSON.stringify({ pid: 1, timestamp: stale.getTime() }));
    await utimes(lockPath, stale, stale);
    const contenders = await Promise.allSettled([first.acquireLock!(), second.acquireLock!()]);
    const owners = contenders.filter((result) => result.status === 'fulfilled');
    expect(owners).toHaveLength(1);
    await owners[0]!.value();
    expect(await readdir(directory)).toEqual([]);
  });

  it('serializes the ownership read and removal against stale reclamation', async () => {
    const directory = await makeTempDir();
    const filePath = join(directory, 'sync.json');
    const lockPath = `${filePath}.lock`;
    const first = createFileStateStore(filePath);
    const second = createFileStateStore(filePath);
    const release = await first.acquireLock!();
    const stale = new Date(Date.now() - 11 * 60_000);
    await utimes(lockPath, stale, stale);
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readFile).mockImplementationOnce(async () => {
      const contents = await fs.readFile(lockPath, 'utf8');
      await expect(second.acquireLock!()).rejects.toThrow('locked');
      return contents;
    });

    await release();
    const releaseNext = await second.acquireLock!();
    await releaseNext();
    expect(await readdir(directory)).toEqual([]);
  });

  it('releases without error during reclaim contention and lets the idle lease expire', async () => {
    const directory = await makeTempDir();
    const filePath = join(directory, 'sync.json');
    const lockPath = filePath + '.lock';
    const reclaimPath = lockPath + '.reclaim';
    const store = createFileStateStore(filePath);
    const release = await store.acquireLock!();
    const owner = await readFile(lockPath, 'utf8');
    await writeFile(reclaimPath, 'competing reclaimer');

    await expect(release()).resolves.toBeUndefined();
    expect(await readFile(lockPath, 'utf8')).toBe(owner);
    expect(await readFile(reclaimPath, 'utf8')).toBe('competing reclaimer');
    const stale = new Date(Date.now() - 11 * 60_000);
    await utimes(lockPath, stale, stale);
    await utimes(reclaimPath, stale, stale);
    const releaseNext = await store.acquireLock!();
    await releaseNext();
    expect(await readdir(directory)).toEqual([]);
  });

  it('keeps the new owner’s lock when a reclaimed owner releases its lease', async () => {
    const directory = await makeTempDir();
    const filePath = join(directory, 'sync.json');
    const lockPath = `${filePath}.lock`;
    const release = await createFileStateStore(filePath).acquireLock!();
    const stale = new Date(Date.now() - 11 * 60_000);
    await utimes(lockPath, stale, stale);
    const releaseNext = await createFileStateStore(filePath).acquireLock!();
    const nextOwner = await readFile(lockPath, 'utf8');
    try {
      await release();
      expect(await readFile(lockPath, 'utf8')).toBe(nextOwner);
    } finally {
      await releaseNext();
    }
    expect(await readdir(directory)).toEqual([]);
  });

  it('merges journal records written since load and drops only resolved keys', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const first = createFileStateStore(filePath);
    const second = createFileStateStore(filePath);
    const resolvedKey = 'a'.repeat(43);
    const deferredKey = 'b'.repeat(43);
    const uploadKey = 'c'.repeat(43);
    const upload = { path: 'peer-file', sha256: '0'.repeat(64), size: 1, mtimeMs: 1, createdAt: updatedAt };
    await first.save({ ...makeState(), unpublishedUploads: [[resolvedKey, null]] });
    const stale = await first.load();
    await second.save({ ...stale, unpublishedUploads: [
      [resolvedKey, null], [deferredKey, 'legacy-rescue-unknown'], [uploadKey, upload],
    ] });

    const release = await first.acquireLock!();
    try {
      await first.save({ ...stale, unpublishedUploads: [] }, new Set([resolvedKey]));
      expect((await first.load()).unpublishedUploads).toEqual([[deferredKey, 'legacy-rescue-unknown'], [uploadKey, upload]]);
    } finally {
      await release();
    }
  });

  it('checks ownership again after writing the temporary state and before replacing it', async () => {
    const directory = await makeTempDir();
    const filePath = join(directory, 'sync.json');
    const lockPath = `${filePath}.lock`;
    const store = createFileStateStore(filePath);
    await store.save(makeState('previous'));
    const release = await store.acquireLock!();
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementation(async (...args) => {
      if (String(args[0]).endsWith('.tmp')) {
        await actual.writeFile(lockPath, JSON.stringify({ token: 'replacement-owner' }));
      }
      return actual.open(...args);
    });
    vi.mocked(rename).mockClear();

    try {
      await expect(store.save(makeState('stale'))).rejects.toThrow('Sync state lock was lost');
      expect(rename).not.toHaveBeenCalled();
      expect(await store.load()).toEqual(makeState('previous'));
      expect(await readdir(directory)).toEqual(['sync.json', 'sync.json.lock']);
    } finally {
      await release();
    }
  });

  it('keeps the previous state and removes the staged file if rename fails', async () => {
    const directory = await makeTempDir();
    const filePath = join(directory, 'sync.json');
    const store = createFileStateStore(filePath);
    await store.save(makeState('previous'));

    const failure = new Error('rename failed');
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      expect(dirname(String(from))).toBe(directory);
      expect(from).not.toBe(filePath);
      expect(to).toBe(filePath);
      expect(JSON.parse(await readFile(from, 'utf8'))).toEqual(makeState('staged'));
      throw failure;
    });

    await expect(store.save(makeState('staged'))).rejects.toBe(failure);
    expect(await store.load()).toEqual(makeState('previous'));
    expect(await readdir(directory)).toEqual(['sync.json']);
    await store.save(makeState('retry'));
    expect(await store.load()).toEqual(makeState('retry'));
  });

  it('completes concurrent saves in invocation order and persists the last snapshot', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const store = createFileStateStore(filePath);
    const { rename: actualRename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let releaseFirstRename = () => {};
    const firstRenameGate = new Promise<void>((resolve) => { releaseFirstRename = resolve; });
    let signalFirstRename = () => {};
    const firstRenameStarted = new Promise<void>((resolve) => { signalFirstRename = resolve; });
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      signalFirstRename();
      await firstRenameGate;
      await actualRename(from, to);
    });

    const completionOrder: string[] = [];
    const lastState = makeState('last');
    const saves = [makeState('first'), makeState('second'), lastState].map((state) => {
      const label = state.knownPaths[0];
      return store.save(state).then(() => { completionOrder.push(label); });
    });
    lastState.knownPaths.push('mutated');
    try {
      await Promise.race([firstRenameStarted, Promise.all(saves)]);
      expect(mkdir).toHaveBeenCalledTimes(1);
      expectEmptyState(await store.load());
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      releaseFirstRename();
      await Promise.all(saves);
    }
    expect(completionOrder).toEqual(['first', 'second', 'last']);
    expect(await store.load()).toEqual(makeState('last'));
  });

  it('serializes concurrent saves across stores opened for the same file', async () => {
    const filePath = join(await makeTempDir(), 'sync.json');
    const firstStore = createFileStateStore(filePath);
    const secondStore = createFileStateStore(filePath);
    await firstStore.save(makeState('previous'));

    const { rename: actualRename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let releaseFirstRename = () => {};
    const firstRenameGate = new Promise<void>((resolve) => { releaseFirstRename = resolve; });
    let signalFirstRename = () => {};
    const firstRenameStarted = new Promise<void>((resolve) => { signalFirstRename = resolve; });
    vi.mocked(mkdir).mockClear();
    vi.mocked(rename).mockClear();
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      signalFirstRename();
      await firstRenameGate;
      await actualRename(from, to);
    });

    const firstSave = firstStore.save(makeState('first'));
    let secondSave: Promise<void> | undefined;
    try {
      await firstRenameStarted;
      expect(await firstStore.load()).toEqual(makeState('previous'));
      expect(mkdir).toHaveBeenCalledTimes(1);
      secondSave = secondStore.save(makeState('last'));
      await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      expect(mkdir).toHaveBeenCalledTimes(1);
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      releaseFirstRename();
      await Promise.all(secondSave === undefined ? [firstSave] : [firstSave, secondSave]);
    }
    expect(await firstStore.load()).toEqual(makeState('last'));
    expect(await secondStore.load()).toEqual(makeState('last'));
  });

  it('saves and loads 100,000 paths in under five seconds', async () => {
    const store = createFileStateStore(join(await makeTempDir(), 'sync.json'));
    const paths = Array.from({ length: 100_000 }, (_, index) => `files/${String(index).padStart(6, '0')}`);
    const shuffled = [...paths];
    let seed = 123_456_789;
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      seed = (seed * 1_103_515_245 + 12_345) >>> 0;
      const swapIndex = seed % (index + 1);
      [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
    }
    const state: SyncState = { version: 1, knownPaths: shuffled, updatedAt };
    const startedAt = performance.now();
    await store.save(state);
    const loaded = await store.load();
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    expect(loaded.knownPaths).toEqual(paths);
  }, 10_000);
});
