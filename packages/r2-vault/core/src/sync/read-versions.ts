import { MANIFEST_OBJECT_KEY, type CryptoApi, type ManifestEntry, type ManifestVersion, type MasterKey } from 'r2-vault-contracts';
import { isRecord } from './disk-files.js';
import type { VaultApiClient } from './index.js';
import { iso8601TimestampMs, listVersions, type VersionListing } from './versions.js';

export type VaultVersionList = Array<{
  path: string;
  missingSince?: string;
  versions: Array<Pick<VersionListing, 'size' | 'mtimeMs' | 'uploadedAt' | 'supersededAt' | 'current'>>;
}>;

function metadata(value: unknown): value is Omit<ManifestVersion, 'supersededAt' | 'supersededAtUnverified'> {
  return isRecord(value) && typeof value.objectKey === 'string'
    && /^[A-Za-z0-9_-]{1,128}(?:\.enc)?$/u.test(value.objectKey) && !/[\r\n]/u.test(value.objectKey)
    && typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0
    && typeof value.mtimeMs === 'number' && Number.isFinite(value.mtimeMs)
    && typeof value.sha256 === 'string' && value.sha256.length === 64 && /^[a-f0-9]+$/u.test(value.sha256)
    && iso8601TimestampMs(value.uploadedAt) !== null;
}

function history(value: unknown): value is ManifestVersion {
  return isRecord(value) && iso8601TimestampMs(value.supersededAt) !== null
    && (value.supersededAtUnverified === undefined || typeof value.supersededAtUnverified === 'boolean')
    && metadata(value);
}

function manifestEntries(value: unknown): ManifestEntry[] {
  if (!isRecord(value) || (value.version !== 1 && value.version !== 2 && value.version !== 3 && value.version !== 4)
    || iso8601TimestampMs(value.generatedAt) === null || !isRecord(value.entries)) {
    throw new Error('Invalid manifest');
  }
  return Object.entries(value.entries).map(([path, raw]): ManifestEntry => {
    if (!isRecord(raw) || !path || path.includes('\0') || raw.path !== path
      || (raw.versions !== undefined && (!Array.isArray(raw.versions) || !raw.versions.every(history)))
      || (raw.missingSince !== undefined && iso8601TimestampMs(raw.missingSince) === null)
      || (raw.missingSinceUnverified !== undefined && typeof raw.missingSinceUnverified !== 'boolean')
      || !metadata(raw)) throw new Error('Invalid manifest entry');
    return { ...raw, path };
  });
}

/** Read the encrypted manifest without running a backup or evaluating expiry. */
export async function readVaultVersions(
  api: VaultApiClient, fetch: typeof globalThis.fetch, crypto: CryptoApi, key: MasterKey,
): Promise<VaultVersionList> {
  const snapshot = await api.downloadUrls([MANIFEST_OBJECT_KEY]);
  const url = snapshot.get(MANIFEST_OBJECT_KEY);
  if (url === undefined && snapshot.manifestVersion === 0) return [];
  if (!url) throw new Error('Manifest download URL is missing');
  const response = await fetch(url, { method: 'GET' });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Manifest download failed');
  }
  const value = await crypto.decryptJson<unknown>(key, new Uint8Array(await response.arrayBuffer()));
  const entries = manifestEntries(value);
  return entries.sort((left, right) => left.path.localeCompare(right.path)).map((entry) => {
    const versions = listVersions(entry).map(({ size, mtimeMs, uploadedAt, supersededAt, current }) => ({
      size, mtimeMs, uploadedAt, supersededAt, current,
    }));
    return { path: entry.path, versions, ...(entry.missingSince === undefined ? {} : { missingSince: entry.missingSince }) };
  });
}
