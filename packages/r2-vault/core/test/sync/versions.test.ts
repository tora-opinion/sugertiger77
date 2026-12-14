import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { Manifest, ManifestEntry, ManifestVersion, RetentionDays } from 'r2-vault-contracts';
import {
  listVersions,
  newVersionObjectKey,
  pruneExpiredVersions,
  retainedVersionBytes,
  selectVersionAsOf,
  selectVersionAsOfDetailed,
  supersedeCurrent,
} from '../../src/sync/versions.js';

const oldest: ManifestVersion = {
  objectKey: 'oldest',
  size: 10,
  mtimeMs: 1000,
  sha256: 'a'.repeat(64),
  uploadedAt: '2026-01-01T12:00:00.000Z',
  supersededAt: '2026-01-02T12:00:00.000Z',
};
const previous: ManifestVersion = {
  objectKey: 'previous',
  size: 20,
  mtimeMs: 2000,
  sha256: 'b'.repeat(64),
  uploadedAt: oldest.supersededAt,
  supersededAt: '2026-01-03T12:00:00.000Z',
};
const current: ManifestEntry = {
  path: 'documents/sample.txt',
  objectKey: 'current',
  size: 30,
  mtimeMs: 3000,
  sha256: 'c'.repeat(64),
  uploadedAt: previous.supersededAt,
};
const entry: ManifestEntry = { ...current, versions: [previous, oldest] };
const updateAt = new Date('2026-01-04T12:00:00.000Z');
const replacement = {
  objectKey: 'replacement',
  size: 40,
  mtimeMs: 4000,
  sha256: 'd'.repeat(64),
  uploadedAt: updateAt.toISOString(),
};

describe('newVersionObjectKey', () => {
  it('generates 43-character base64url keys that differ across calls', () => {
    const first = newVersionObjectKey();
    const second = newVersionObjectKey();
    expect(first).toHaveLength(43);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
  });

  it('requests 32 bytes and deterministically encodes the injected bytes', () => {
    const random = (bytes: number): Uint8Array => {
      expect(bytes).toBe(32);
      return new Uint8Array(bytes);
    };
    expect(newVersionObjectKey(random)).toBe('A'.repeat(43));
    expect(newVersionObjectKey(random)).toBe(newVersionObjectKey(random));
  });

  it('accepts 32 bytes from another VM context', () => {
    const bytes = vm.runInNewContext('new Uint8Array(32)') as Uint8Array;
    expect(newVersionObjectKey(() => bytes)).toBe('A'.repeat(43));
  });

  it('rejects bytes whose encoded length is not 32 bytes even if byteLength is spoofed', () => {
    const bytes = new Uint8Array(31);
    Object.defineProperty(bytes, 'byteLength', { value: 32 });

    expect(() => newVersionObjectKey(() => bytes)).toThrow(RangeError);
  });

  it.each([0, 31, 33])('rejects an injected result of %i bytes', (length) => {
    expect(() => newVersionObjectKey(() => new Uint8Array(length))).toThrow(RangeError);
  });
});

describe('listVersions', () => {
  const { path: _path, ...currentVersion } = current;
  const currentListing = { ...currentVersion, current: true, supersededAt: null };

  it('lists the current version first, followed by history from newest to oldest', () => {
    const result = listVersions(entry);
    expect(result).toEqual([
      currentListing,
      { ...previous, current: false },
      { ...oldest, current: false },
    ]);
    expect(result[1]).not.toBe(previous);
    expect(result[2]).not.toBe(oldest);
    expect(entry.versions).toEqual([previous, oldest]);
  });

  it('lists just the current version with absent or empty history', () => {
    expect(listVersions(current)).toEqual([currentListing]);
    expect(listVersions({ ...current, versions: [] })).toEqual([currentListing]);
  });

  it('sorts copied history newest first without changing stale input order', () => {
    const input = { ...current, versions: [oldest, previous] };
    const result = listVersions(input);

    expect(result.map(({ objectKey }) => objectKey)).toEqual(['current', 'previous', 'oldest']);
    expect(input.versions).toEqual([oldest, previous]);
  });

  it('sorts history by timestamp rather than lexicographic offset text', () => {
    const offsetEarlier = { ...previous, objectKey: 'offset-earlier', uploadedAt: '2026-01-02T23:30:00.000+09:00' };
    const utcLater = { ...oldest, objectKey: 'utc-later', uploadedAt: '2026-01-02T15:00:00.000Z' };
    const result = listVersions({ ...current, versions: [offsetEarlier, utcLater] });

    expect(result.map(({ objectKey }) => objectKey)).toEqual(['current', 'utc-later', 'offset-earlier']);
  });

  it('accepts expanded years and fractional precision beyond milliseconds', () => {
    const expanded = { ...current, uploadedAt: '+010000-01-01T00:00:00.1234Z' };

    expect(listVersions(expanded)[0]?.uploadedAt).toBe('+010000-01-01T00:00:00.1234Z');
  });

  it('rejects malformed or sparse history entries', () => {
    const sparse = { ...current, versions: new Array(1) as ManifestVersion[] };

    expect(() => listVersions(sparse)).toThrow(RangeError);
  });
});

describe('supersedeCurrent', () => {
  it('moves the current version into copied history and clears missingSince', () => {
    const input = { ...entry, missingSince: entry.uploadedAt };
    const before = structuredClone(input);
    const replacementBefore = { ...replacement };
    const result = supersedeCurrent(input, replacement, updateAt);
    const { path, ...currentVersion } = current;

    expect(result).toEqual({
      path,
      ...replacement,
      versions: [{ ...currentVersion, supersededAt: updateAt.toISOString(), deletedAt: input.missingSince }, previous, oldest],
    });
    expect(result).not.toHaveProperty('missingSince');
    expect(result).not.toBe(input);
    expect(result.versions).not.toBe(input.versions);
    expect(result.versions?.[1]).not.toBe(previous);
    expect(result.versions?.[2]).not.toBe(oldest);
    expect(input).toEqual(before);
    expect(replacement).toEqual(replacementBefore);
  });

  describe.each([
    { state: 'present', marker: {} },
    { state: 'present with an orphaned flag', marker: { missingSinceUnverified: true as const } },
    { state: 'verified missing', marker: { missingSince: '2026-01-03T18:00:00.000Z' } },
    { state: 'unverified missing', marker: { missingSince: '2026-01-03T18:00:00.000Z', missingSinceUnverified: true as const } },
  ])('superseding a $state entry', ({ marker }) => {
    it.each([false, true])('starts retention at replacement time (server time missing: %s)', (serverTimeMissing) => {
      const result = supersedeCurrent({ ...entry, ...marker }, replacement, updateAt, serverTimeMissing);
      const { path: _path, ...currentVersion } = current;

      expect(result).not.toHaveProperty('missingSince');
      expect(result).not.toHaveProperty('missingSinceUnverified');
      expect(result.versions?.[0]).toEqual({
        ...currentVersion,
        supersededAt: updateAt.toISOString(),
        ...('missingSince' in marker ? { deletedAt: marker.missingSince } : {}),
        ...(serverTimeMissing ? { supersededAtUnverified: true } : {}),
      });
    });
  });

  it('does not end a version before its upload time when the clock runs behind', () => {
    const earlier = new Date('2026-01-03T11:59:59.999Z');
    const result = supersedeCurrent(current, replacement, earlier);
    expect(result.versions?.[0]?.supersededAt).toBe(current.uploadedAt);
  });

  it('prepends each superseded version starting from a legacy entry without history', () => {
    const first = supersedeCurrent(current, replacement, updateAt);
    const nextUpdateAt = new Date('2026-01-05T12:00:00.000Z');
    const next = { ...replacement, objectKey: 'next', uploadedAt: nextUpdateAt.toISOString() };
    const second = supersedeCurrent(first, next, nextUpdateAt);

    expect(second.versions?.map(({ objectKey, supersededAt }) => [objectKey, supersededAt])).toEqual([
      [replacement.objectKey, nextUpdateAt.toISOString()],
      [current.objectKey, updateAt.toISOString()],
    ]);
    expect(first.versions).toHaveLength(1);
  });

  it.each([current, previous, oldest])('rejects reusing object key $objectKey', ({ objectKey }) => {
    expect(() => supersedeCurrent(entry, { ...replacement, objectKey }, updateAt)).toThrow(/already in use/);
  });

  it('rejects invalid replacement metadata instead of making it current', () => {
    const invalidReplacements = [
      { ...replacement, size: -1 },
      { ...replacement, size: 1.5 },
      { ...replacement, mtimeMs: Number.NaN },
      { ...replacement, sha256: 'invalid' },
      { ...replacement, uploadedAt: '2026-02-30T00:00:00.000Z' },
      { ...replacement, uploadedAt: updateAt as unknown as string },
    ];

    for (const invalidReplacement of invalidReplacements) {
      expect(() => supersedeCurrent(entry, invalidReplacement, updateAt)).toThrow(RangeError);
    }
  });

  it('rejects a non-Date clock and round-trips an expanded-year supersededAt', () => {
    expect(() => supersedeCurrent(entry, replacement, updateAt.toISOString() as unknown as Date)).toThrow(RangeError);

    const expandedNow = new Date('+010000-01-01T00:00:00.000Z');
    const expandedReplacement = { ...replacement, uploadedAt: expandedNow.toISOString() };
    const result = supersedeCurrent(current, expandedReplacement, expandedNow);

    expect(result.versions?.[0]?.supersededAt).toBe('+010000-01-01T00:00:00.000Z');
    expect(() => listVersions(result)).not.toThrow();
  });
});

describe('selectVersionAsOf', () => {
  it('includes the current version at the exact upload time', () => {
    expect(selectVersionAsOf(entry, new Date(current.uploadedAt))).toMatchObject({
      objectKey: current.objectKey,
      current: true,
      supersededAt: null,
    });
  });

  it('selects the latest eligible past upload using the timestamp, including an equal time with an offset', () => {
    const offsetPrevious = { ...previous, uploadedAt: '2026-01-02T21:00:00.000+09:00' };
    const input = { ...current, versions: [oldest, offsetPrevious] };
    expect(selectVersionAsOf(input, new Date(previous.uploadedAt))).toEqual({
      ...offsetPrevious,
      current: false,
    });
  });

  it('returns null one millisecond before the oldest upload', () => {
    expect(selectVersionAsOf(entry, new Date('2026-01-01T11:59:59.999Z'))).toBeNull();
  });

  it('reports known deletion gaps before applying the retention horizon', () => {
    const input = { ...current, versions: [oldest] };
    const cutoff = new Date(oldest.supersededAt);
    expect(selectVersionAsOfDetailed(input, cutoff)).toEqual({ status: 'deleted-at-that-time' });
    expect(selectVersionAsOfDetailed(input, cutoff, { days: 7, now: new Date('2026-02-01') }))
      .toEqual({ status: 'deleted-at-that-time' });
    expect(selectVersionAsOfDetailed(input, new Date(oldest.uploadedAt), { days: 7, now: new Date('2026-02-01') }))
      .toMatchObject({ status: 'found', version: { objectKey: oldest.objectKey } });
    expect(selectVersionAsOfDetailed(input, new Date('2025-12-31T12:00:00Z'), { days: 7, now: updateAt }))
      .toEqual({ status: 'before-history' });
    expect(selectVersionAsOfDetailed(input, new Date('2025-12-31T12:00:00Z'), { days: 7, now: new Date('2026-02-01') }))
      .toEqual({ status: 'outside-retention' });
    expect(selectVersionAsOf(input, new Date(cutoff.getTime() - 1))?.objectKey).toBe(oldest.objectKey);
    expect(selectVersionAsOf(input, new Date(current.uploadedAt))?.objectKey).toBe(current.objectKey);
  });

  it('uses supersededAt when a recorded deletion predates the upload', () => {
    const history = { ...oldest, deletedAt: '2026-01-01T20:59:59.999+09:00' };
    const input = { ...current, versions: [history] };
    expect(selectVersionAsOf(input, new Date(history.uploadedAt))?.objectKey).toBe(history.objectKey);
    expect(selectVersionAsOfDetailed(input, history.supersededAt)).toEqual({ status: 'deleted-at-that-time' });
  });

  it('reports pre-current requests as outside retention at zero days', () => {
    const retention = { days: 0, now: updateAt } as const;
    expect(selectVersionAsOfDetailed(current, '2026-01-03T11:59:59.999Z', retention))
      .toEqual({ status: 'outside-retention' });
    expect(selectVersionAsOfDetailed(current, current.uploadedAt, retention))
      .toMatchObject({ status: 'found', version: { objectKey: current.objectKey } });
    expect(selectVersionAsOfDetailed({ ...current, missingSince: updateAt.toISOString() }, updateAt, retention))
      .toEqual({ status: 'deleted-at-that-time' });
  });

  it('chooses the greatest upload timestamp in overlapping intervals and breaks ties by object key', () => {
    const newer = { ...previous, objectKey: 'a-newer', uploadedAt: '2026-01-04T12:00:00.000Z', supersededAt: '2026-01-06T12:00:00.000Z' };
    const tied = { ...newer, objectKey: 'z-newer' };
    const cutoff = new Date(newer.uploadedAt);
    for (const versions of [[newer, tied], [tied, newer]]) {
      expect(selectVersionAsOf({ ...current, versions }, cutoff)?.objectKey).toBe(newer.objectKey);
    }
    expect(selectVersionAsOf({ ...current, versions: [newer] }, new Date(newer.supersededAt))?.objectKey).toBe(current.objectKey);
  });

  it('rejects an invalid asOf or upload timestamp', () => {
    expect(() => selectVersionAsOf(entry, new Date(NaN))).toThrow(RangeError);
    expect(() => selectVersionAsOf({ ...entry, uploadedAt: 'invalid' }, updateAt)).toThrow(RangeError);
    expect(() => selectVersionAsOf({ ...entry, uploadedAt: '2026-02-30T00:00:00.000Z' }, updateAt)).toThrow(RangeError);
    expect(() => selectVersionAsOf({ ...entry, uploadedAt: updateAt as unknown as string }, updateAt)).toThrow(RangeError);
    const invalid = { ...entry, versions: [{ ...oldest, uploadedAt: 'invalid' }] };
    expect(() => selectVersionAsOf(invalid, updateAt)).toThrow(RangeError);
    const invalidCalendarDate = { ...entry, versions: [{ ...oldest, uploadedAt: '2026-02-30T00:00:00.000Z' }] };
    expect(() => selectVersionAsOf(invalidCalendarDate, updateAt)).toThrow(RangeError);
  });

  it('compares fractional seconds at sub-millisecond precision', () => {
    const precise = { ...current, uploadedAt: '2026-01-01T00:00:00.0004Z' };

    expect(selectVersionAsOf(precise, new Date('2026-01-01T00:00:00.000Z'))).toBeNull();
    expect(selectVersionAsOf(precise, new Date('2026-01-01T00:00:00.001Z'))?.objectKey).toBe(current.objectKey);
    expect(selectVersionAsOfDetailed(precise, '2026-01-01T09:00:00.0004+09:00')).toMatchObject({ status: 'found' });
  });
});

describe('pruneExpiredVersions', () => {
  it('keeps a version exactly seven days old and removes one older by a millisecond', () => {
    const edge = { ...oldest, supersededAt: '2026-01-03T11:59:59.999Z' };
    const input = { ...current, missingSince: current.uploadedAt, versions: [previous, edge] };
    const before = structuredClone(input);
    const result = pruneExpiredVersions(input, 7, new Date('2026-01-10T12:00:00.000Z'));

    expect(result.entry).toEqual({ ...input, versions: [previous] });
    expect(result.removed).toEqual([edge]);
    expect(result.entry).not.toBe(input);
    expect(result.entry.versions).not.toBe(input.versions);
    expect(result.entry.versions?.[0]).not.toBe(previous);
    expect(result.removed[0]).not.toBe(edge);
    expect(input).toEqual(before);
  });

  it('keeps zero-retention versions for twenty-four hours, then removes them', () => {
    const zeroEntry: ManifestEntry = { ...current, versions: [previous] };
    const supersededAt = new Date(previous.supersededAt);
    const withinGrace = pruneExpiredVersions(zeroEntry, 0, new Date(supersededAt.getTime() + 24 * 60 * 60 * 1000));
    expect(withinGrace.entry.versions).toEqual([previous]);
    expect(withinGrace.removed).toEqual([]);

    const afterGrace = pruneExpiredVersions(zeroEntry, 0, new Date(supersededAt.getTime() + 24 * 60 * 60 * 1000 + 1));
    expect(afterGrace.entry).toEqual(current);
    expect(afterGrace.removed).toEqual([previous]);
    expect(afterGrace.removed[0]).not.toBe(previous);
  });

  it('does not expire a future supersededAt at zero retention days', () => {
    const future = { ...oldest, objectKey: 'future', supersededAt: '2026-02-01T00:00:00.000Z' };
    const result = pruneExpiredVersions({ ...current, versions: [future] }, 0, updateAt);

    expect(result.entry.versions).toEqual([future]);
    expect(result.removed).toEqual([]);
  });

  it.each([0, 7] as const)('does not use an unverified supersededAt for %i-day retention', (days) => {
    const unverified: ManifestVersion = { ...previous, supersededAtUnverified: true };
    const now = new Date('2026-03-01T00:00:00.000Z');
    const result = pruneExpiredVersions({ ...current, versions: [unverified, oldest] }, days, now);

    expect(result.entry.versions).toEqual([unverified]);
    expect(result.removed).toEqual([oldest]);
  });

  it('omits versions when all expire at seven days or when history is already empty', () => {
    const now = new Date('2026-01-10T12:00:00.001Z');
    const result = pruneExpiredVersions(entry, 7, now);
    expect(result.entry).not.toHaveProperty('versions');
    expect(result.removed).toEqual([previous, oldest]);
    expect(pruneExpiredVersions({ ...current, versions: [] }, 7, now).entry).not.toHaveProperty('versions');
  });

  it.each([-1, 1, 7.5, NaN])('rejects unsupported retentionDays %s', (days) => {
    expect(() => pruneExpiredVersions(entry, days as RetentionDays, updateAt)).toThrow(RangeError);
  });

  it('rejects an invalid clock or supersession date when checking expiry', () => {
    expect(() => pruneExpiredVersions(entry, 7, new Date(NaN))).toThrow(RangeError);
    expect(() => pruneExpiredVersions(entry, 7, updateAt.toISOString() as unknown as Date)).toThrow(RangeError);
    const invalid = { ...entry, versions: [{ ...oldest, supersededAt: 'invalid' }] };
    expect(() => pruneExpiredVersions(invalid, 7, updateAt)).toThrow(RangeError);
    const invalidCalendarDate = { ...entry, versions: [{ ...oldest, supersededAt: '2026-02-30T00:00:00.000Z' }] };
    expect(() => pruneExpiredVersions(invalidCalendarDate, 7, updateAt)).toThrow(RangeError);
  });

  it('rejects corrupted entries whose current or historical object keys overlap', () => {
    const duplicatedCurrent = { ...entry, versions: [{ ...previous, objectKey: current.objectKey }, oldest] };
    const duplicatedHistory = { ...entry, versions: [previous, { ...oldest, objectKey: previous.objectKey }] };

    for (const corrupted of [duplicatedCurrent, duplicatedHistory]) {
      expect(() => pruneExpiredVersions(corrupted, 7, updateAt)).toThrow('Duplicate version object key');
      expect(() => listVersions(corrupted)).toThrow('Duplicate version object key');
    }
  });
});

describe('retainedVersionBytes', () => {
  it('adds only historical sizes across entries', () => {
    const otherEntry = { ...current, path: 'other.txt', versions: [{ ...oldest, size: 5 }] };
    const noHistory = { ...current, path: 'current-only.txt' };
    const manifest: Manifest = {
      version: 1,
      generatedAt: current.uploadedAt,
      retentionDays: 7,
      entries: { [entry.path]: entry, [otherEntry.path]: otherEntry, [noHistory.path]: noHistory },
    };

    expect(retainedVersionBytes(manifest)).toBe(35);
    expect(retainedVersionBytes({ ...manifest, entries: { [noHistory.path]: noHistory } })).toBe(0);
  });
});
