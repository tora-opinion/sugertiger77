import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readdir, rename } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MANIFEST_OBJECT_KEY, MULTIPART_MAX_PART_BYTES, MULTIPART_MAX_PARTS, multipartPartCount, multipartPartSize,
  type CommitResponse, type LlmClient, type MasterKey,
} from 'r2-vault-contracts';
import { vaultCrypto } from '../crypto/index.js';
import { readManifestDataKeys, VaultApiError, type DownloadUrlMap, type VaultApiClient } from './index.js';
import {
  atomicDiskWrite, connectDiskVault, directory, DiskDestinationError, diskIoError, DISK_LOCK_STALE_MS,
  errno, freeDiskBytes, isRecord, openRegular, regularFile, requireFreeSpace, STAGING_KEY,
  syncDirectory, unlinkIfPresent, validDiskObjectKey, type DiskIdentity,
} from './disk-files.js';
import {
  archiveLegacyDiskState, diskCounter as version, EVIDENCE_DIRECTORY, isRetryableDiskStateRead, loadDiskState, migratedDiskState,
  writeDiskState, writeDiskWitness, type StorageState,
} from './disk-state.js';

export { connectDiskVault, DiskDestinationError, DISK_BACKUP_DIRECTORY, isDiskIdentity, type DiskIdentity } from './disk-files.js';
export { selectDiskVault } from './disk-state.js';

const ORIGIN = 'https://disk.invalid';
const VERSION_KEY = /^[A-Za-z0-9_-]{43}$/u;
const LOCK_NAME = /^\.write-([a-f0-9]{16})-(\d+)-[a-f0-9-]{36}\.lock$/u;
const HOST_ID = createHash('sha256').update(hostname()).digest('hex').slice(0, 16);
const localLocks = new Set<string>();
const MAX_BATCH = 500;
const ORPHAN_AGE_MS = 24 * 60 * 60_000;
const READ_LOCK_TIMEOUT_MS = 30_000;
const READ_LOCK_POLL_MS = 25;
const TEMPORARY_NAME = /^\.tmp-[a-f0-9-]{36}$/u;
const UNCOMMITTED_PREFIX = '.uncommitted-';
const LEGACY_RESERVATION_PREFIX = '.reserve-';

type DiskVault = Awaited<ReturnType<typeof connectDiskVault>>;

interface Multipart {
  objectKey: string;
  size: number;
  partSize: number;
  partCount: number;
  parts: Map<number, { etag: string; size: number }>;
}

type Upload = { objectKey: string; size: number; part?: { uploadId: string; number: number } };

interface DiskOptions {
  serverTimeMs?: () => number | undefined;
  freeBytes?: (path: string) => Promise<bigint>;
  multipartSizing?: { partSize(size: number): number; partCount(size: number): number };
  llm?: LlmClient;
  signal?: AbortSignal;
  /** Required to validate new manifest publications. */
  manifestKey?: MasterKey;
}

function invalidRequest(message = 'Invalid disk storage request', status = 400): VaultApiError {
  return new VaultApiError('invalid_request', message, status);
}

function key(value: unknown): string {
  if (!validDiskObjectKey(value)) throw invalidRequest();
  return value;
}

function validDiskDataKey(value: string): boolean {
  const lower = value.toLowerCase();
  return validDiskObjectKey(value) && lower !== MANIFEST_OBJECT_KEY && !STAGING_KEY.test(lower);
}

function keys(values: string[]): string[] {
  if (!Array.isArray(values) || values.length > MAX_BATCH) throw invalidRequest();
  return [...new Set(values.map(key))];
}

function localProcessExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errno(error) !== 'ESRCH';
  }
}

async function activeWriteLock(root: string, name: string): Promise<boolean> {
  const match = LOCK_NAME.exec(name);
  if (!match) return false;
  const info = await regularFile(join(root, name));
  if (!info) return false;
  const pid = Number(match[2]);
  return Date.now() - Number(info.mtimeMs) <= DISK_LOCK_STALE_MS
    || (match[1] === HOST_ID && (pid === process.pid ? localLocks.has(name) : localProcessExists(pid)));
}

async function acquireWriteLock(vault: DiskVault) {
  await vault.guard();
  // Every contender publishes a unique exclusive file before checking peers.
  // Two simultaneous contenders can both back off; they can't both win.
  // Releasing or reaping one filename can't unlink a newer owner's lock.
  const name = `.write-${HOST_ID}-${process.pid}-${randomUUID()}.lock`;
  const path = join(vault.root, name);
  const handle = await open(path, 'wx', 0o600);
  localLocks.add(name);
  const release = async () => {
    try {
      await handle.close();
      await vault.guard();
      await unlinkIfPresent(path);
    } finally {
      localLocks.delete(name);
    }
  };
  try {
    const acquiredAt = new Date(Date.now());
    await handle.utimes(acquiredAt, acquiredAt);
    for (const peer of await readdir(vault.root)) {
      if (peer === name || !LOCK_NAME.test(peer)) continue;
      if (await activeWriteLock(vault.root, peer)) throw new DiskDestinationError('busy');
      await vault.guard();
      await unlinkIfPresent(join(vault.root, peer));
    }
    const assertHeld = async () => {
      await vault.guard();
      const info = await regularFile(path);
      if (!info || Date.now() - Number(info.mtimeMs) > DISK_LOCK_STALE_MS) throw new DiskDestinationError('busy');
    };
    await assertHeld();
    let heartbeat = Promise.resolve();
    const timer = setInterval(() => {
      heartbeat = heartbeat.then(async () => {
        await assertHeld();
        const now = new Date();
        await handle.utimes(now, now);
      }).catch(() => undefined);
    }, DISK_LOCK_STALE_MS / 4);
    timer.unref();
    return {
      assertHeld,
      async release() {
        clearInterval(timer);
        await heartbeat;
        await release();
      },
    };
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
}

class InvalidUploadBody extends Error {}

async function* uploadBytes(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read().catch(() => { throw new InvalidUploadBody(); });
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function diskDestinationStatus(path: string, identity: DiskIdentity, sourceRoots: string[]) {
  const vault = await connectDiskVault(path, identity);
  const [freeBytes, sourceVolumes] = await Promise.all([
    freeDiskBytes(vault.root),
    Promise.all(sourceRoots.map((root) => lstat(root, { bigint: true }).catch(() => undefined))),
  ]);
  return {
    freeBytes: Number(freeBytes),
    sameVolume: sourceVolumes.some((info) => info !== undefined && !info.isSymbolicLink() && info.dev === vault.volume),
  };
}

export async function openDiskDestination(path: string, identity: DiskIdentity, options: DiskOptions = {}) {
  const vault = await connectDiskVault(path, identity);
  const { signal } = options;
  const sizing = options.multipartSizing ?? { partSize: multipartPartSize, partCount: multipartPartCount };
  const uploadUrls = new Map<string, Upload>();
  const reserved = new Set<string>();
  const multipart = new Map<string, Multipart>();
  let lock: Awaited<ReturnType<typeof acquireWriteLock>> | undefined;
  let queued = Promise.resolve();
  let failure: DiskDestinationError | undefined;
  let lockedState: Awaited<ReturnType<typeof loadDiskState>> | undefined;

  const objectPath = (objectKey: string) => join(vault.objects, objectKey);
  const pendingPath = (objectKey: string) => objectPath(`${UNCOMMITTED_PREFIX}${objectKey}`);
  const uploadPath = (objectKey: string) => STAGING_KEY.test(objectKey) ? objectPath(objectKey) : pendingPath(objectKey);
  const partPath = (uploadId: string, part: number) => join(vault.parts, `${uploadId}.${part}`);

  function remember(error: unknown): never {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof VaultApiError) throw error;
    if (error instanceof InvalidUploadBody) throw invalidRequest('Invalid upload body');
    const diskError = diskIoError(error);
    if ((lock || diskError.code !== 'busy') && (failure === undefined || diskError.code !== 'destination_full')) failure = diskError;
    throw diskError;
  }

  async function guard(): Promise<void> {
    if (failure && failure.code !== 'destination_full') throw failure;
    await vault.guard();
  }

  const checkWriter = async () => {
    if (failure && failure.code !== 'destination_full') throw failure;
    if (!lock) throw invalidRequest('Disk write lock is required', 409);
    await lock.assertHeld();
  };

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = queued.then(async () => {
      try {
        await checkWriter();
        await repairWitness();
        return await task();
      } catch (error) {
        return remember(error);
      }
    });
    queued = next.then(() => undefined, () => undefined);
    return next;
  }

  async function ensureSpace(size: number, metadata = false): Promise<void> {
    // A quota failure stops new data uploads. A small manifest may still fit,
    // allowing the engine to publish already completed objects.
    if (failure?.code === 'destination_full' && !metadata) throw failure;
    await requireFreeSpace(vault.root, size, options.freeBytes ?? freeDiskBytes);
  }

  async function hasActiveWriter(): Promise<boolean> {
    for (const name of await readdir(vault.root)) {
      if (await activeWriteLock(vault.root, name)) return true;
    }
    return false;
  }

  async function readState(): Promise<StorageState> {
    if (lockedState) return lockedState.state;
    const deadline = performance.now() + READ_LOCK_TIMEOUT_MS;
    let retriedWithoutWriter = false;
    for (;;) {
      try {
        return (await loadDiskState(vault.root, vault.objects, true)).state;
      } catch (error) {
        // A rename can race a reader's file identity check or span its reads of the slots and witnesses.
        if (!isRetryableDiskStateRead(error)) throw error;
        if (await hasActiveWriter()) {
          do {
            const remaining = deadline - performance.now();
            if (remaining <= 0) throw new DiskDestinationError('busy');
            await delay(Math.min(READ_LOCK_POLL_MS, remaining), undefined, { signal });
            await vault.guard();
          } while (await hasActiveWriter());
          retriedWithoutWriter = false;
        } else if (error instanceof DiskDestinationError && error.code === 'busy') {
          if (performance.now() >= deadline) throw error;
          retriedWithoutWriter = false;
        } else {
          // A writer may have completed before the lock lookup. Read a fresh snapshot once.
          if (retriedWithoutWriter) throw error;
          retriedWithoutWriter = true;
        }
        await vault.guard();
      }
    }
  }

  async function repairWitness(): Promise<void> {
    if (!lockedState?.witnessPending) return;
    await ensureSpace(4, true);
    await writeDiskWitness(vault.root, vault.objects, lockedState.state, checkWriter);
    lockedState.witnessPending = false;
  }

  async function saveState(state: StorageState): Promise<void> {
    try {
      const legacy = lockedState?.legacy === true;
      await writeDiskState(vault.root, vault.objects, state, checkWriter, (size) => ensureSpace(size, true), legacy);
      if (legacy) await archiveLegacyDiskState(vault.root, checkWriter);
      lockedState = { state, legacy: false, witnessPending: false };
    } catch (error) {
      // A rename may have succeeded before a directory sync reported failure.
      try {
        lockedState = await loadDiskState(vault.root, vault.objects);
        if (!lockedState.legacy && lockedState.state.deletionEpoch === state.deletionEpoch
          && lockedState.state.adopted.length === state.adopted.length) lockedState.witnessPending = true;
      } catch {
        throw new DiskDestinationError('destination_state_corrupt');
      }
      throw error;
    }
  }

  async function checkUnused(objectKey: string): Promise<void> {
    if ((!STAGING_KEY.test(objectKey) && !validDiskDataKey(objectKey))
      || [...reserved].some((name) => name.toLowerCase() === objectKey.toLowerCase())
      || (STAGING_KEY.test(objectKey) && (await readState()).adopted.some((name) => name.toLowerCase() === objectKey.toLowerCase()))
      || await regularFile(objectPath(objectKey)) || await regularFile(pendingPath(objectKey))) {
      throw invalidRequest('Upload key is already in use', 409);
    }
  }

  async function checkManifestData(stagingKey: string): Promise<void> {
    if (!options.manifestKey) throw invalidRequest('A key is required to validate the disk manifest');
    const handle = await openRegular(objectPath(stagingKey));
    if (!handle) throw invalidRequest('Invalid staging object');
    const encrypted = await handle.readFile().finally(() => handle.close());
    let references: Set<string>;
    try {
      references = readManifestDataKeys(await vaultCrypto.decryptJson<unknown>(options.manifestKey, encrypted));
    } catch {
      throw invalidRequest('Invalid staging manifest');
    }
    for (const objectKey of references) {
      if (!validDiskDataKey(objectKey) || !(await regularFile(objectPath(objectKey)))) {
        throw invalidRequest('Manifest references missing or uncommitted data', 409);
      }
    }
  }

  function createUploadUrl(upload: Upload): string {
    const id = randomUUID();
    uploadUrls.set(id, upload);
    return `${ORIGIN}/put/${id}`;
  }

  function multipartFor(objectKey: string, uploadId: string): Multipart {
    key(objectKey);
    const upload = multipart.get(uploadId);
    if (!upload || upload.objectKey !== objectKey) throw invalidRequest('Unknown multipart upload', 404);
    return upload;
  }

  async function removeMultipart(uploadId: string, upload: Multipart): Promise<void> {
    for (const number of upload.parts.keys()) {
      await checkWriter();
      await unlinkIfPresent(partPath(uploadId, number));
    }
    for (const [id, entry] of uploadUrls) if (entry.part?.uploadId === uploadId) uploadUrls.delete(id);
    multipart.delete(uploadId);
    reserved.delete(upload.objectKey);
  }

  async function collectAbandoned(): Promise<void> {
    const cutoff = Date.now() - ORPHAN_AGE_MS;
    // A published manifest can only reference files under their committed names.
    for (const dir of [vault.root, vault.parts, vault.objects, join(vault.objects, EVIDENCE_DIRECTORY)]) {
      const initial = await directory(dir);
      if (initial.dev !== vault.volume) throw new DiskDestinationError('destination_unavailable');
      for (const name of await readdir(dir)) {
        if (!TEMPORARY_NAME.test(name)
          && !(dir === vault.parts && /^[a-f0-9-]{36}\.\d+$/u.test(name))
          && !(dir === vault.root && name.startsWith(LEGACY_RESERVATION_PREFIX)
            && validDiskObjectKey(name.slice(LEGACY_RESERVATION_PREFIX.length)))
          && !(dir === vault.objects && name.startsWith(UNCOMMITTED_PREFIX)
            && validDiskObjectKey(name.slice(UNCOMMITTED_PREFIX.length)))
          && !(dir === vault.objects && name.endsWith('.tmp') && validDiskObjectKey(name.slice(0, -4)))) continue;
        await checkWriter();
        const current = await directory(dir);
        if (current.dev !== initial.dev || current.ino !== initial.ino) throw new DiskDestinationError('destination_unavailable');
        const path = join(dir, name);
        const info = await regularFile(path);
        if (info && Number(info.mtimeMs) <= cutoff) await unlinkIfPresent(path);
      }
    }
  }

  const api: VaultApiClient = {
    replayPendingDiskManifest: true,
    uploadUrls: (objects) => serialize(async () => {
      signal?.throwIfAborted();
      if (!Array.isArray(objects) || objects.some((entry) => !isRecord(entry) || !version(entry.size))) throw invalidRequest();
      const objectKeys = keys(objects.map(({ objectKey }) => objectKey));
      if (new Set(objectKeys.map((objectKey) => objectKey.toLowerCase())).size !== objects.length) throw invalidRequest();
      if (failure?.code === 'destination_full' && objectKeys.some((objectKey) => !STAGING_KEY.test(objectKey))) throw failure;
      for (const objectKey of objectKeys) {
        await checkUnused(objectKey);
      }
      const result = new Map<string, string>();
      for (const { objectKey, size } of objects) {
        // Check each write against actual remaining space when its body arrives.
        reserved.add(objectKey);
        result.set(objectKey, createUploadUrl({ objectKey, size }));
      }
      return result;
    }),
    async downloadUrls(objectKeys) {
      const unique = keys(objectKeys);
      try {
        await guard();
        const state = await readState();
        const active = state.adopted.at(-1);
        if (active && unique.includes(MANIFEST_OBJECT_KEY) && !(await regularFile(objectPath(active)))) {
          throw new DiskDestinationError('destination_unavailable');
        }
        const urls: DownloadUrlMap = Object.assign(new Map<string, string>(), {
          manifestVersion: state.adopted.length,
          manifestDeletionEpoch: state.deletionEpoch,
        });
        for (const objectKey of unique) {
          const actualKey = objectKey === MANIFEST_OBJECT_KEY ? active : objectKey;
          if (actualKey !== undefined) urls.set(objectKey, `${ORIGIN}/get/${actualKey}`);
        }
        const serverTimeMs = options.serverTimeMs?.();
        if (serverTimeMs !== undefined) urls.serverTimeMs = serverTimeMs;
        return urls;
      } catch (error) {
        return remember(error);
      }
    },
    commit: (uploaded, deleted, manifest, deleteBaseVersion) => serialize(async () => {
      signal?.throwIfAborted();
      const uploads = keys(uploaded);
      const deletions = keys(deleted).filter((objectKey) => !uploads.includes(objectKey));
      if (uploads.some((objectKey) => !validDiskDataKey(objectKey))) throw invalidRequest();
      if (deleteBaseVersion !== undefined && (!version(deleteBaseVersion) || uploads.length || manifest !== undefined
        || deletions.includes(MANIFEST_OBJECT_KEY))) throw invalidRequest();
      if (deleteBaseVersion === undefined && deletions.some((objectKey) => VERSION_KEY.test(objectKey))) {
        throw invalidRequest('Version object deletion requires a manifest version', 409);
      }
      if (manifest !== undefined && (!isRecord(manifest) || !validDiskObjectKey(manifest.stagingKey) || !STAGING_KEY.test(manifest.stagingKey)
        || !version(manifest.baseVersion) || (manifest.deletionEpoch !== undefined && !version(manifest.deletionEpoch)))) {
        throw invalidRequest();
      }
      if (manifest && deletions.length > 0) throw invalidRequest('Publish the manifest before deleting objects', 409);
      const state = await readState();
      const currentVersion = state.adopted.length;
      const active = state.adopted.at(-1);
      const protectedNames = new Set([MANIFEST_OBJECT_KEY, ...state.adopted, ...reserved, ...(manifest ? [manifest.stagingKey] : [])]
        .map((name) => name.toLowerCase()));
      const result: CommitResponse = { usage: { bytesUsed: 0, quotaBytes: 0 } };
      const missingObjectKeys: string[] = [];
      if (deleteBaseVersion !== undefined && (deleteBaseVersion !== currentVersion
        || deletions.some((objectKey) => !STAGING_KEY.test(objectKey) && reserved.has(objectKey)))) {
        throw invalidRequest('Storage state changed during commit', 409);
      }
      if (deleteBaseVersion === undefined && active === undefined && deletions.some((objectKey) => STAGING_KEY.test(objectKey))) {
        throw invalidRequest('Staging deletion requires a manifest version', 409);
      }
      for (const objectKey of uploads) {
        if (reserved.has(objectKey)) {
          missingObjectKeys.push(objectKey);
          continue;
        }
        const committed = objectPath(objectKey);
        if (await regularFile(committed)) continue;
        const pending = pendingPath(objectKey);
        if (!(await regularFile(pending))) {
          missingObjectKeys.push(objectKey);
          continue;
        }
        await checkWriter();
        // The name is the commit record. Existing plain object names predate this distinction.
        await rename(pending, committed);
      }
      // Also sync on retries after a rename succeeded but its receipt was lost.
      if (uploads.length > missingObjectKeys.length) await syncDirectory(vault.objects);
      if (missingObjectKeys.length) result.missingObjectKeys = missingObjectKeys;

      const removable: string[] = [];
      for (const objectKey of deletions) {
        if (protectedNames.has(objectKey.toLowerCase()) || (STAGING_KEY.test(objectKey) && deleteBaseVersion === undefined)) continue;
        if (await regularFile(objectPath(objectKey))) removable.push(objectKey);
      }
      if (removable.length) {
        if (failure) throw failure;
        // Even a legacy, unfenced request must invalidate all earlier stages.
        await saveState({ ...state, deletionEpoch: state.deletionEpoch + 1 });
        for (const objectKey of removable) {
          await checkWriter();
          await unlinkIfPresent(objectPath(objectKey));
        }
      }
      if (!manifest) return result;
      if (state.adopted[manifest.baseVersion] === manifest.stagingKey) {
        result.manifest = { status: 'applied', version: manifest.baseVersion + 1 };
        return result;
      }
      const stageName = manifest.stagingKey.toLowerCase();
      if (state.adopted.some((name) => name.toLowerCase() === stageName)
        || [...reserved].some((name) => name.toLowerCase() === stageName)
        || !(await regularFile(objectPath(manifest.stagingKey)))) throw invalidRequest('Invalid staging object');
      if (state.deletionEpoch !== (manifest.deletionEpoch ?? 0) || manifest.baseVersion !== currentVersion) {
        await checkWriter();
        await unlinkIfPresent(objectPath(manifest.stagingKey));
        if (state.deletionEpoch !== (manifest.deletionEpoch ?? 0)) {
          throw invalidRequest('Objects were deleted since publication began', 409);
        }
        result.manifest = { status: 'conflict', version: currentVersion };
        return result;
      }
      await checkManifestData(manifest.stagingKey);
      await saveState({ ...state, adopted: [...state.adopted, manifest.stagingKey] });
      result.manifest = { status: 'applied', version: currentVersion + 1 };
      return result;
    }),
    multipartCreate: (objectKey, size) => serialize(async () => {
      signal?.throwIfAborted();
      await checkUnused(key(objectKey));
      if (!version(size) || size < 1) throw invalidRequest();
      let partSize: number;
      let partCount: number;
      try {
        partSize = sizing.partSize(size);
        partCount = sizing.partCount(size);
      } catch {
        throw invalidRequest();
      }
      if (!version(partSize) || partSize < 1 || partSize > MULTIPART_MAX_PART_BYTES
        || partCount !== Math.ceil(size / partSize) || partCount > MULTIPART_MAX_PARTS) {
        throw invalidRequest();
      }
      await ensureSpace(size, STAGING_KEY.test(objectKey));
      reserved.add(objectKey);
      const uploadId = randomUUID();
      multipart.set(uploadId, { objectKey, size, partSize, partCount, parts: new Map() });
      return { uploadId, partSize, partCount };
    }),
    multipartPartUrls: (objectKey, uploadId, numbers) => serialize(async () => {
      signal?.throwIfAborted();
      const upload = multipartFor(objectKey, uploadId);
      if (!Array.isArray(numbers) || numbers.length > MULTIPART_MAX_PARTS
        || numbers.some((number) => !version(number) || number < 1 || number > upload.partCount)) throw invalidRequest();
      return new Map([...new Set(numbers)].map((number) => {
        const size = Math.min(upload.partSize, upload.size - (number - 1) * upload.partSize);
        return [number, createUploadUrl({ objectKey, size, part: { uploadId, number } })];
      }));
    }),
    multipartComplete: (objectKey, uploadId, parts) => serialize(async () => {
      signal?.throwIfAborted();
      const upload = multipartFor(objectKey, uploadId);
      if (!Array.isArray(parts) || parts.length !== upload.partCount) throw invalidRequest('Invalid multipart completion');
      for (const [index, part] of parts.entries()) {
        if (!isRecord(part) || part.partNumber !== index + 1 || part.etag !== upload.parts.get(index + 1)?.etag
          || typeof part.etag !== 'string') throw invalidRequest('Invalid multipart completion');
      }
      const metadata = STAGING_KEY.test(objectKey);
      await ensureSpace(0, metadata);
      const buffer = Buffer.allocUnsafe(Math.min(upload.partSize, upload.size));
      async function readVerifiedPart(partNumber: number, etag: string): Promise<Buffer> {
        signal?.throwIfAborted();
        const { size } = upload.parts.get(partNumber)!;
        const handle = await openRegular(partPath(uploadId, partNumber));
        if (!handle) throw invalidRequest('Multipart part is missing');
        const contents = buffer.subarray(0, size);
        try {
          let offset = 0;
          while (offset < size) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(contents, offset, size - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          if (offset !== size || (await handle.stat()).size !== size
            || createHash('sha256').update(contents).digest('hex') !== etag) {
            throw invalidRequest('Multipart part was changed');
          }
        } finally {
          await handle.close();
        }
        return contents;
      }
      // Validate the full set first so a rejected part can be replaced and completion retried.
      for (const { partNumber, etag } of parts) await readVerifiedPart(partNumber, etag);
      const concatenate = async function* () {
        for (const { partNumber, etag } of parts) {
          const contents = await readVerifiedPart(partNumber, etag);
          await checkWriter();
          signal?.throwIfAborted();
          // The assembled file is still temporary. Release this part before writing its bytes.
          await unlinkIfPresent(partPath(uploadId, partNumber));
          upload.parts.delete(partNumber);
          await ensureSpace(contents.byteLength, metadata);
          yield contents;
        }
      };
      const size = await atomicDiskWrite(uploadPath(objectKey), upload.size, concatenate(), checkWriter, signal, vault.parts);
      if (size !== upload.size) throw invalidRequest('Multipart size mismatch');
      await removeMultipart(uploadId, upload);
      return { size };
    }),
    multipartAbort: (objectKey, uploadId) => serialize(async () => {
      key(objectKey);
      if (multipart.has(uploadId)) await removeMultipart(uploadId, multipartFor(objectKey, uploadId));
    }),
    classify: (request) => options.llm?.classify(request) ?? Promise.resolve({ results: [] }),
  };

  const diskFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const [, operation, id, extra] = url.pathname.split('/');
    if ((typeof input === 'string' && input !== url.href) || url.origin !== ORIGIN || url.username || url.password
      || url.search || url.hash || !id || extra !== undefined) {
      throw invalidRequest();
    }
    if (operation === 'get' && request.method === 'GET') {
      const objectKey = key(id);
      try {
        signal?.throwIfAborted();
        await guard();
        const handle = await openRegular(objectPath(objectKey));
        if (!handle) {
          if (STAGING_KEY.test(objectKey)) throw new DiskDestinationError('destination_unavailable');
          return new Response(null, { status: 404 });
        }
        const stream = handle.createReadStream({ signal });
        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>);
      } catch (error) {
        return remember(error);
      }
    }
    if (operation !== 'put' || request.method !== 'PUT' || !request.body) throw invalidRequest();
    const body = request.body;
    try {
      return await serialize(async () => {
        signal?.throwIfAborted();
        const upload = uploadUrls.get(id);
        if (!upload) throw invalidRequest('Unknown upload URL');
        const { objectKey, size, part } = upload;
        if (request.headers.get('content-length') !== String(size)) throw invalidRequest('Invalid upload length');
        const multi = part ? multipartFor(objectKey, part.uploadId) : undefined;
        const output = part ? partPath(part.uploadId, part.number) : uploadPath(objectKey);
        if (!part && await regularFile(output)) throw invalidRequest('Upload key is already in use', 409);
        await ensureSpace(size, STAGING_KEY.test(objectKey));
        const hash = createHash('sha256');
        const bytes = async function* () {
          for await (const chunk of uploadBytes(body)) {
            if (part) hash.update(chunk);
            yield chunk;
          }
        };
        if (await atomicDiskWrite(output, size, bytes(), checkWriter, signal, vault.parts) !== size) throw invalidRequest('Invalid upload length');
        if (part && multi) {
          const etag = hash.digest('hex');
          multi.parts.set(part.number, { etag, size });
          return new Response(null, { headers: { etag } });
        }
        uploadUrls.delete(id);
        reserved.delete(objectKey);
        return new Response(null);
      });
    } finally {
      await body.cancel().catch(() => undefined);
    }
  };

  return {
    api,
    fetch: diskFetch,
    async verify(): Promise<void> {
      try {
        await vault.guard();
        await readState();
      } catch (error) {
        remember(error);
      }
      if (failure) throw failure;
    },
    async withWriteLock<T>(task: () => Promise<T>): Promise<T> {
      if (lock) throw new DiskDestinationError('busy');
      try {
        lock = await acquireWriteLock(vault);
      } catch (error) {
        throw diskIoError(error);
      }
      try {
        signal?.throwIfAborted();
        lockedState = await loadDiskState(vault.root, vault.objects);
        if (lockedState.legacy) {
          await saveState(migratedDiskState(lockedState.state));
        }
        await repairWitness();
        await collectAbandoned();
        return await task();
      } catch (error) {
        // Raw filesystem errors during startup cleanup still report the disk
        // failure. Task errors keep their original meaning for the engine.
        if (typeof errno(error) === 'string') return remember(error);
        throw error;
      } finally {
        await queued;
        try {
          await lock.release();
        } catch (error) {
          // A disappearing disk can prevent removal of the lease file.
          if (!failure) failure = diskIoError(error);
        } finally {
          lock = undefined;
          lockedState = undefined;
          reserved.clear();
          uploadUrls.clear();
          multipart.clear();
        }
      }
    },
  };
}
