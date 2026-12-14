import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MANIFEST_OBJECT_KEY, type Classification, type Manifest } from 'r2-vault-contracts';
import { vaultCrypto } from '../../../core/src/crypto/index.js';
import { createApiClient, createSyncEngine } from '../../../core/src/sync/index.js';
import { activateSubscription, makeRouterHarness, registerAndLogin, signedUrlFetch, withFakeServerTime } from './helpers.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

afterEach(() => vi.unstubAllGlobals());

it('keeps a superseded version for seven days, restores it as of an earlier time, and prunes it after expiry', async () => {
  vi.stubGlobal('fetch', async () => {
    throw new Error('unexpected outbound network request in r2-vault E2E test');
  });
  const harness = makeRouterHarness();
  const { token, userId } = await registerAndLogin(harness, 'retention@e2e.invalid');
  await activateSubscription(harness, userId);

  const initialTime = new Date('2026-01-02T03:04:05.000Z');
  const updateTime = new Date(initialTime.getTime() + DAY_MS);
  let currentTime = initialTime;
  const key = vaultCrypto.masterKeyFromPhrase(vaultCrypto.generateRecoveryPhrase());
  const api = createApiClient({
    baseUrl: 'https://api.example.test',
    token,
    homeDir: tmpdir(),
    fetch: withFakeServerTime(harness.apiFetch, () => currentTime),
    sleep: async () => undefined,
  });
  const fetchSigned = signedUrlFetch(harness);
  const engine = createSyncEngine({
    api,
    crypto: vaultCrypto,
    key,
    fetch: fetchSigned,
    retentionDays: 7,
    now: () => currentTime,
    monotonicNow: () => 0,
  });

  const tempRoot = await mkdtemp(path.join(tmpdir(), 'r2-vault-retention-e2e-'));
  const basename = 'retention-fixture.txt';
  const sourcePath = path.join(tempRoot, basename);
  const classification: Classification = {
    path: sourcePath,
    verdict: 'keep',
    reason: 'personal-file',
    detail: 'E2E retention fixture',
    confidence: 1,
    sensitive: false,
  };

  async function writeVersion(contents: string) {
    await writeFile(sourcePath, contents);
    await utimes(sourcePath, currentTime, currentTime);
    const { size, mtimeMs } = await stat(sourcePath);
    return [{ entry: { path: sourcePath, size, mtimeMs, isSymlink: false }, classification }];
  }

  try {
    const v1Contents = 'retention fixture v1\n';
    const v1Candidates = await writeVersion(v1Contents);
    const first = await engine.run(v1Candidates);
    expect(first.failed).toEqual([]);
    expect(first.uploaded).toBe(1);
    const v1 = first.manifest.entries[sourcePath];
    const prefix = `u/${userId}/`;
    const v1R2Key = `${prefix}${v1.objectKey}`;
    expect(harness.objectBytes.has(v1R2Key)).toBe(true);

    currentTime = updateTime;
    // Different sizes and hashes make a restore that validates against v2 metadata fail.
    const v2Candidates = await writeVersion('retention fixture v2 with updated contents\n');
    const updated = await engine.run(v2Candidates);
    expect(updated.failed).toEqual([]);
    expect(updated.uploaded).toBe(1);
    expect(updated.manifest.retentionDays).toBe(7);
    const v2 = updated.manifest.entries[sourcePath];
    expect(v2.objectKey).not.toBe(v1.objectKey);
    expect(v2.versions).toMatchObject([{
      objectKey: v1.objectKey,
      size: v1.size,
      sha256: v1.sha256,
      uploadedAt: initialTime.toISOString(),
      supersededAt: updateTime.toISOString(),
    }]);
    expect(updated.retainedVersionBytes).toBe(v1Candidates[0].entry.size);

    const v2R2Key = `${prefix}${v2.objectKey}`;
    for (const r2Key of [v1R2Key, v2R2Key]) {
      expect(harness.bucket.objects.has(r2Key)).toBe(true);
      expect(harness.objectBytes.has(r2Key)).toBe(true);
    }
    for (const r2Key of harness.bucket.objects.keys()) {
      expect(r2Key.startsWith(prefix)).toBe(true);
      expect(r2Key.slice(prefix.length)).toMatch(/^[A-Za-z0-9_-]{1,128}(\.enc)?$/);
      expect(r2Key).not.toContain(basename);
    }

    const destination = path.join(tempRoot, 'restored');
    const asOf = new Date(initialTime.getTime() + HOUR_MS);
    const restored = await engine.restore(destination, undefined, asOf);
    expect(restored.restored).toBe(1);
    expect(restored.errors ?? []).toEqual([]);
    const restoredFiles = (await readdir(destination, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile());
    expect(restoredFiles.map((entry) => entry.name)).toEqual([basename]);
    expect(await readFile(path.join(restoredFiles[0].parentPath, basename), 'utf8')).toBe(v1Contents);

    currentTime = new Date(updateTime.getTime() + 8 * DAY_MS);
    const expired = await engine.run(v2Candidates);
    expect(expired.failed).toEqual([]);
    expect(expired.uploaded).toBe(0);
    expect(expired.retainedVersionBytes).toBe(0);

    const urls = await api.downloadUrls([MANIFEST_OBJECT_KEY]);
    const manifestUrl = urls.get(MANIFEST_OBJECT_KEY);
    if (!manifestUrl) throw new Error('committed manifest download URL is missing');
    const manifestResponse = await fetchSigned(manifestUrl);
    expect(manifestResponse.ok).toBe(true);
    const encryptedManifest = new Uint8Array(await manifestResponse.arrayBuffer());
    const manifest = await vaultCrypto.decryptJson<Manifest>(key, encryptedManifest);
    expect(manifest.version).toBe(4);
    expect(manifest.entries[sourcePath].objectKey).toBe(v2.objectKey);
    expect(manifest.entries[sourcePath].versions ?? []).toEqual([]);
    // The pruned version waits out the rescue window before physical deletion.
    expect(manifest.pendingDeleted?.map(({ key, path: pendingPath }) => [key, pendingPath])).toEqual([[v1.objectKey, sourcePath]]);
    expect(harness.bucket.objects.has(v1R2Key)).toBe(true);

    currentTime = new Date(currentTime.getTime() + 7 * DAY_MS + 1);
    const reclaimed = await engine.run(v2Candidates, undefined, { scope: { scannedRoots: [tempRoot], unreadable: [] } });
    expect(reclaimed.failed).toEqual([]);
    expect(harness.bucket.objects.has(v1R2Key)).toBe(false);
    // The acknowledged delete leaves the queue on the next sync, even with no file changes.
    const folded = await engine.run(v2Candidates);
    expect(folded.failed).toEqual([]);
    expect(folded.manifest.pendingDeleted ?? []).toEqual([]);
    expect(harness.objectBytes.has(v1R2Key)).toBe(false);
    expect(harness.bucket.objects.has(v2R2Key)).toBe(true);
    expect(harness.objectBytes.has(v2R2Key)).toBe(true);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
