import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, statfs, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

export type DiskErrorCode = 'destination_unavailable' | 'destination_state_corrupt' | 'destination_full' | 'busy';

export class DiskDestinationError extends Error {
  constructor(readonly code: DiskErrorCode) {
    super(code);
    this.name = 'DiskDestinationError';
  }
}

export const DISK_BACKUP_DIRECTORY = 'r2-vault-backup';
export const DISK_FREE_RESERVE = 1024 ** 3;
export const DISK_LOCK_STALE_MS = 10 * 60_000;
export const MARKER = 'vault.json';
export const STATE_FILE = 'manifest-state.json';
export const STAGING_KEY = /^manifest-[A-Za-z0-9_-]{16,64}\.enc$/u;
export const OBJECTS_DIRECTORY = 'objects';
export const PARTS_DIRECTORY = 'parts';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export interface DiskIdentity {
  userId: string;
  accountId: string;
  vaultId: string;
}

export function isDiskIdentity(value: unknown): value is DiskIdentity {
  return isRecord(value) && validAccount(value) && typeof value.vaultId === 'string' && value.vaultId.length === 36 && UUID.test(value.vaultId);
}

export function validAccount(value: Record<string, unknown>): boolean {
  return typeof value.userId === 'string' && /^[a-z0-9-]{1,53}$/u.test(value.userId)
    && !/[\r\n]/u.test(value.userId) && !windowsDeviceName(value.userId)
    && typeof value.accountId === 'string' && /^[a-f0-9]{64}$/u.test(value.accountId) && value.accountId.length === 64;
}

export function windowsDeviceName(value: string): boolean {
  return /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(value);
}

export function validDiskObjectKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}(?:\.enc)?$/u.test(value)
    && !/[\r\n]/u.test(value) && !windowsDeviceName(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errno(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

export function diskIoError(error: unknown): DiskDestinationError {
  if (error instanceof DiskDestinationError) return error;
  return new DiskDestinationError(errno(error) === 'ENOSPC' || errno(error) === 'EDQUOT'
    ? 'destination_full' : 'destination_unavailable');
}

export async function directory(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new DiskDestinationError('destination_unavailable');
  return info;
}

export async function regularFile(path: string) {
  try {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) throw new DiskDestinationError('destination_unavailable');
    return info;
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function openRegular(path: string) {
  const info = await regularFile(path);
  if (!info) return undefined;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) {
      throw new DiskDestinationError('destination_unavailable');
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readJson(path: string): Promise<unknown> {
  const handle = await openRegular(path);
  if (!handle) throw new DiskDestinationError('destination_unavailable');
  try {
    return JSON.parse(await handle.readFile('utf8')) as unknown;
  } finally {
    await handle.close();
  }
}

export async function syncDirectory(path: string): Promise<void> {
  // Windows cannot open a directory as a Node FileHandle. Some removable
  // filesystems also do not support syncing directory handles on macOS.
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(String(errno(error)))) throw error;
  } finally {
    await handle.close();
  }
}

export async function freeDiskBytes(path: string): Promise<bigint> {
  const info = await statfs(path, { bigint: true });
  return info.bavail * info.bsize;
}

export async function requireFreeSpace(path: string, size: number, freeBytes = freeDiskBytes): Promise<void> {
  if (await freeBytes(path) < BigInt(DISK_FREE_RESERVE) + BigInt(size)) {
    throw new DiskDestinationError('destination_full');
  }
}

export async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
  }
}

export async function atomicDiskWrite(
  path: string,
  size: number,
  body: AsyncIterable<Uint8Array>,
  beforeRename: () => Promise<void>,
  signal?: AbortSignal,
  temporaryDirectory = dirname(path),
): Promise<number> {
  const parent = dirname(path);
  const temporary = join(temporaryDirectory, `.tmp-${randomUUID()}`);
  let bytes = 0;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      for await (const chunk of body) {
        signal?.throwIfAborted();
        bytes += chunk.byteLength;
        if (bytes > size) break;
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset);
          if (bytesWritten === 0) throw new DiskDestinationError('destination_unavailable');
          offset += bytesWritten;
        }
      }
      if (bytes !== size) return -1;
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await beforeRename();
    signal?.throwIfAborted();
    await rename(temporary, path);
    await syncDirectory(parent);
    return bytes;
  } finally {
    // The random name belongs to this write, including when the disk was detached.
    await unlinkIfPresent(temporary).catch(() => undefined);
  }
}

export async function writeJson(path: string, value: unknown, guard: () => Promise<void>): Promise<void> {
  const data = Buffer.from(JSON.stringify(value));
  await atomicDiskWrite(path, data.length, (async function* () { yield data; })(), guard);
}

export async function readMarker(root: string): Promise<DiskIdentity> {
  const value = await readJson(join(root, MARKER));
  if (!isDiskIdentity(value) || !isRecord(value) || value.formatVersion !== 1
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) {
    throw new DiskDestinationError('destination_unavailable');
  }
  return { userId: value.userId, accountId: value.accountId, vaultId: value.vaultId };
}

export function assertIdentity(actual: DiskIdentity, expected: Omit<DiskIdentity, 'vaultId'> & { vaultId?: string }): void {
  if (actual.accountId !== expected.accountId || actual.userId !== expected.userId
    || (expected.vaultId !== undefined && actual.vaultId !== expected.vaultId)) {
    throw new DiskDestinationError('destination_unavailable');
  }
}

export async function connectDiskVault(path: string, identity: DiskIdentity) {
  try {
    if (!isAbsolute(path) || !isDiskIdentity(identity)) throw new DiskDestinationError('destination_unavailable');
    const selected = await realpath(path);
    const parent = join(selected, DISK_BACKUP_DIRECTORY);
    const root = join(parent, identity.userId);
    const objects = join(root, OBJECTS_DIRECTORY);
    const parts = join(root, PARTS_DIRECTORY);
    const directories = [selected, parent, root, objects, parts];
    const initial = await Promise.all(directories.map(directory));
    const volume = initial[0]!.dev;
    if (initial.some((info) => info.dev !== volume)) throw new DiskDestinationError('destination_unavailable');
    const guard = async () => {
      try {
        if (await realpath(path) !== selected) throw new DiskDestinationError('destination_unavailable');
        const current = await Promise.all(directories.map(directory));
        if (current.some((info, index) => info.dev !== volume || info.ino !== initial[index]!.ino)) {
          throw new DiskDestinationError('destination_unavailable');
        }
        assertIdentity(await readMarker(root), identity);
      } catch (error) {
        throw diskIoError(error);
      }
    };
    await guard();
    return { root, objects, parts, volume, guard };
  } catch (error) {
    throw diskIoError(error);
  }
}
