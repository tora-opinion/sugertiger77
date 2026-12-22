import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { TextDecoder } from 'node:util';

// 端末ローカルの同期状態の保存先。他端末のファイルを「消えた」と誤認しないために、
// この端末が過去にアップロード/確認したことのあるパス(knownPaths)を覚えておく。
export type StateRecoveryReason = 'invalid-json' | 'invalid-schema';
/** Metadata recorded before sending the data commit, with the object key as the journal key. */
export interface UnpublishedUpload {
  path: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  createdAt: string;
  dataCommitPending?: true;
  /** This upload protected an existing backup without claiming the path for local deletion tracking. */
  protectionOnly?: true;
}

/** Older journals used scalars for data uploads and staging objects. */
export type UnpublishedUploadState = 'data-commit-pending' | 'legacy-rescue-unknown' | null | number | UnpublishedUpload;

export interface PendingManifest {
  stagingKey: string;
  baseVersion: number;
  deletionEpoch?: number;
  /** Local only. Absent for legacy journals and incomplete first backups. */
  planFingerprint?: string;
}

export interface SyncState {
  version: 1;
  /** この端末が過去にアップロードまたは確認したパス（マニフェストのキーと同じ表記）。重複なし、辞書順。 */
  knownPaths: string[];
  /** 現行版との内容比較が済むまで、サイズと更新時刻だけで未変更と判定しないパス。 */
  verifyPaths?: string[];
  updatedAt: string; // ISO8601
  unpublishedUploads?: Array<[objectKey: string, state: UnpublishedUploadState]>;
  /** The prior journal used a CAS version for both ordinary uploads and deferred rescues. */
  unpublishedJournalVersion?: 2;
  pendingManifest?: PendingManifest;
  /** Successful deletes, keyed by immutable object key across manifest versions. */
  acknowledgedDeletes?: { keys: string[] };
  recovered?: true;
  recoveryReason?: StateRecoveryReason;
}

export interface SyncStateStore {
  /** Returns empty state for ENOENT or after quarantining corrupt data. Other I/O errors abort. */
  load(): Promise<SyncState>;
  /** 原子的に保存する。resolvedUploads は今回の同期で解決を確認したジャーナルのキー。 */
  save(state: SyncState, resolvedUploads?: ReadonlySet<string>): Promise<void>;
  acquireLock?(): Promise<() => Promise<void>>;
}

export class SyncStateLockLostError extends Error {
  constructor() {
    super('Sync state lock was lost');
    this.name = 'SyncStateLockLostError';
  }
}

export function emptySyncState(now?: Date): SyncState {
  return { version: 1, knownPaths: [], updatedAt: (now ?? new Date()).toISOString() };
}

const ISO_DATE_TIME_PATTERN = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function isValidIso8601DateTime(value: string): boolean {
  const match = ISO_DATE_TIME_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLengths = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day > monthLengths[month - 1]) return false;

  const timezone = match[7];
  if (timezone !== 'Z') {
    const offsetHour = Number(timezone.slice(1, 3));
    const offsetMinute = Number(timezone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function normalizeUnpublishedUpload(value: object, key: string): UnpublishedUpload {
  const { path, sha256, size, mtimeMs, createdAt, dataCommitPending, protectionOnly } = value as Partial<UnpublishedUpload>;
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)
    || typeof path !== 'string' || path.length === 0 || path.includes('\0')
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0
    || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)
    || typeof createdAt !== 'string' || !isValidIso8601DateTime(createdAt)
    || (dataCommitPending !== undefined && dataCommitPending !== true)
    || (protectionOnly !== undefined && protectionOnly !== true)) {
    throw new TypeError('Invalid unpublished upload metadata');
  }
  return { path, sha256, size, mtimeMs, createdAt,
    ...(dataCommitPending ? { dataCommitPending: true } : {}),
    ...(protectionOnly ? { protectionOnly: true } : {}),
  };
}

function normalizeSyncState(state: unknown): SyncState {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    throw new TypeError('Invalid sync state');
  }

  const { version, knownPaths, verifyPaths, updatedAt, unpublishedUploads, unpublishedJournalVersion, pendingManifest, acknowledgedDeletes: receipt } =
    state as Partial<Record<keyof SyncState, unknown>>;
  if (version !== 1 || !Array.isArray(knownPaths)
    || (verifyPaths !== undefined && !Array.isArray(verifyPaths))
    || typeof updatedAt !== 'string' || !isValidIso8601DateTime(updatedAt)
    || (unpublishedJournalVersion !== undefined && unpublishedJournalVersion !== 2)) {
    throw new TypeError('Invalid sync state');
  }

  const paths = new Set<string>();
  for (const path of knownPaths as unknown[]) {
    if (typeof path !== 'string' || /\p{Cc}/u.test(path)) {
      throw new TypeError('Invalid path in sync state');
    }
    paths.add(path);
  }
  const pathsToVerify = new Set<string>();
  for (const path of (verifyPaths ?? []) as unknown[]) {
    if (typeof path !== 'string' || /\p{Cc}/u.test(path)) {
      throw new TypeError('Invalid path in sync state');
    }
    pathsToVerify.add(path);
  }
  const uploads = new Map<string, UnpublishedUploadState>();
  if (unpublishedUploads !== undefined) {
    if (!Array.isArray(unpublishedUploads)) throw new TypeError('Invalid unpublished uploads');
    for (const upload of unpublishedUploads) {
      if (!Array.isArray(upload) || upload.length !== 2) throw new TypeError('Invalid unpublished upload');
      const [key, uploadState] = upload as unknown[];
      if (typeof key !== 'string' || uploads.has(key)
        || (!/^[A-Za-z0-9_-]{43}$/.test(key) && !/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/.test(key))) {
        throw new TypeError('Invalid unpublished upload');
      }
      if (uploadState !== null && typeof uploadState === 'object' && !Array.isArray(uploadState)) {
        uploads.set(key, normalizeUnpublishedUpload(uploadState, key));
      } else if (uploadState === null || uploadState === 'data-commit-pending'
        || (uploadState === 'legacy-rescue-unknown' && /^[A-Za-z0-9_-]{43}$/.test(key))
        || (typeof uploadState === 'number' && Number.isSafeInteger(uploadState) && uploadState >= 0)) {
        uploads.set(key, uploadState);
      } else {
        throw new TypeError('Invalid unpublished upload');
      }
    }
  }
  let publication: PendingManifest | undefined;
  if (pendingManifest !== undefined) {
    if (typeof pendingManifest !== 'object' || pendingManifest === null || Array.isArray(pendingManifest)) {
      throw new TypeError('Invalid pending manifest');
    }
    const { stagingKey, baseVersion, deletionEpoch, planFingerprint } = pendingManifest as Partial<PendingManifest>;
    if (typeof stagingKey !== 'string' || !/^manifest-[A-Za-z0-9_-]{16,64}\.enc$/.test(stagingKey)
      || typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 0
      || (deletionEpoch !== undefined && (!Number.isSafeInteger(deletionEpoch) || deletionEpoch < 0))) {
      throw new TypeError('Invalid pending manifest');
    }
    publication = { stagingKey, baseVersion, deletionEpoch };
    // An unverifiable plan still has a receipt to check and uploads to protect.
    if (typeof planFingerprint === 'string' && /^[a-f0-9]{64}$/.test(planFingerprint)) {
      publication.planFingerprint = planFingerprint;
    }
  }
  // An invalid receipt can be discarded because deletes are idempotent.
  let acknowledgedDeletes: SyncState['acknowledgedDeletes'];
  if (typeof receipt === 'object' && receipt !== null && !Array.isArray(receipt)) {
    // Older state also recorded manifestVersion. The keys remain valid across versions.
    const { keys } = receipt as { keys?: unknown };
    if (Array.isArray(keys) && keys.length > 0 && keys.every((key: unknown) =>
        typeof key === 'string' && /^[A-Za-z0-9_-]{1,128}(\.enc)?$/.test(key))) {
      acknowledgedDeletes = { keys: [...new Set<string>(keys)] };
    }
  }
  return { version, knownPaths: [...paths].sort(), updatedAt,
    ...(pathsToVerify.size ? { verifyPaths: [...pathsToVerify].sort() } : {}),
    ...(uploads.size ? { unpublishedUploads: [...uploads] } : {}),
    ...(uploads.size && unpublishedJournalVersion === 2 ? { unpublishedJournalVersion: 2 } : {}),
    ...(publication ? { pendingManifest: publication } : {}),
    ...(acknowledgedDeletes ? { acknowledgedDeletes } : {}) };
}

let saveQueue = Promise.resolve();

function enqueueSave(write: () => Promise<void>): Promise<void> {
  const result = saveQueue.then(write);
  saveQueue = result.catch(() => {});
  return result;
}

/** テスト/既定用のメモリ実装。load は保存された内容のコピーを返す（呼び出し側の変更が内部に影響しない）。 */
export function createMemoryStateStore(initial?: SyncState): SyncStateStore {
  let state = initial === undefined ? emptySyncState() : normalizeSyncState(initial);
  return {
    async load() {
      return normalizeSyncState(state);
    },
    async save(input) {
      state = normalizeSyncState(input);
    },
  };
}

const LOCK_STALE_MS = 10 * 60_000;

async function lockStat(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (ioCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

async function openReclaimLock(path: string) {
  try {
    return await open(path, 'wx', 0o600);
  } catch (error) {
    if (ioCode(error) !== 'EEXIST') throw error;
    const observed = await lockStat(path);
    if (observed && Date.now() - observed.mtimeMs < LOCK_STALE_MS) throw new Error('Sync state is locked');
    if (observed) await rm(path, { force: true });
    return open(path, 'wx', 0o600);
  }
}

function ioCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function syncDirectory(directory: string): Promise<void> {
  // Windows does not support opening a directory handle for fsync via Node.
  if (process.platform === 'win32') return;
  try {
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'ENOSYS', 'EBADF'].includes(ioCode(error) ?? '')) throw error;
  }
}

/**
 * Pass createFileStateStore(dir, scope) as createSyncEngine({ ..., stateStore }).
 * Use a stable scope per account and local sync configuration. The one-argument
 * overload accepts a complete file path for existing callers.
 */
export function createFileStateStore(filePath: string, scope?: string): SyncStateStore {
  const targetPath = scope === undefined ? resolve(filePath)
    : resolve(filePath, `sync-${createHash('sha256').update(scope).digest('hex')}.json`);
  const targetDirectory = dirname(targetPath);
  const lockPath = `${targetPath}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let owner: string | undefined;

  async function readLock(): Promise<string | undefined> {
    try {
      return await readFile(lockPath, 'utf8');
    } catch (error) {
      if (ioCode(error) !== 'ENOENT') throw error;
      return undefined;
    }
  }

  async function assertOwner(expected: string | undefined): Promise<void> {
    if (await readLock() === expected) return;
    if (expected === undefined) throw new Error('Sync state is locked');
    throw new SyncStateLockLostError();
  }

  async function withReclaimLock<T>(operation: () => Promise<T>): Promise<T> {
    const reclaim = await openReclaimLock(reclaimPath);
    try {
      return await operation();
    } finally {
      await reclaim.close();
      await rm(reclaimPath, { force: true });
    }
  }

  async function quarantine(reason: StateRecoveryReason): Promise<SyncState> {
    try {
      await rename(targetPath, `${targetPath}.corrupt-${Date.now()}-${randomUUID()}`);
    } catch (error) {
      if (ioCode(error) !== 'ENOENT') throw error;
    }
    return { ...emptySyncState(), recovered: true, recoveryReason: reason };
  }

  async function load(): Promise<SyncState> {
    let contents: Buffer;
    try {
      contents = await readFile(targetPath);
    } catch (error) {
      if (ioCode(error) === 'ENOENT') return emptySyncState();
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(contents));
    } catch {
      return quarantine('invalid-json');
    }
    try {
      return normalizeSyncState(parsed);
    } catch {
      return quarantine('invalid-schema');
    }
  }

  return {
    async acquireLock() {
      await mkdir(targetDirectory, { recursive: true });
      const contents = JSON.stringify({ pid: process.pid, timestamp: Date.now(), token: randomUUID() });
      const claim = async () => open(lockPath, 'wx', 0o600);
      let file;
      try {
        file = await claim();
      } catch (error) {
        if (ioCode(error) !== 'EEXIST') throw error;
        // Serialize stale reclamation among contenders. A live owner renews
        // the lock mtime and the second check runs under the reclamation lock.
        const observed = await lockStat(lockPath);
        if (observed && Date.now() - observed.mtimeMs < LOCK_STALE_MS) throw new Error('Sync state is locked');
        file = await withReclaimLock(async () => {
          const current = await lockStat(lockPath);
          if (current && Date.now() - current.mtimeMs < LOCK_STALE_MS) throw new Error('Sync state is locked');
          if (current) await rm(lockPath, { force: true });
          return claim();
        });
      }

      try {
        await file.writeFile(contents, 'utf8');
      } catch (error) {
        await file.close();
        await rm(lockPath, { force: true });
        throw error;
      }
      owner = contents;
      const heartbeat = setInterval(() => {
        const time = new Date();
        void file.utimes(time, time).catch(() => undefined);
      }, LOCK_STALE_MS / 4);
      heartbeat.unref();
      return async () => {
        clearInterval(heartbeat);
        if (owner === contents) owner = undefined;
        try {
          await file.close();
          await withReclaimLock(async () => {
            if (await readLock() === contents) await rm(lockPath, { force: true });
          });
        } catch {
          // Release is best-effort. With the heartbeat stopped, a lock left
          // behind by a competing reclaim or I/O error can expire normally.
        }
      };
    },
    load,
    async save(state, resolvedUploads) {
      const snapshot = normalizeSyncState(state);
      const resolved = new Set(resolvedUploads);
      const expectedOwner = owner;
      return enqueueSave(async () => {
        await mkdir(targetDirectory, { recursive: true });
        await assertOwner(expectedOwner);
        // Serialize the read, merge and replacement with stale-lock reclamation.
        await withReclaimLock(async () => {
          await assertOwner(expectedOwner);
          const disk = await load();
          const uploads = new Map(snapshot.unpublishedUploads);
          for (const [key, journal] of disk.unpublishedUploads ?? []) {
            if (!uploads.has(key) && !resolved.has(key)) uploads.set(key, journal);
          }
          const contents = JSON.stringify(normalizeSyncState({
            ...snapshot,
            unpublishedUploads: [...uploads],
            unpublishedJournalVersion: snapshot.unpublishedJournalVersion ?? disk.unpublishedJournalVersion,
          }));
          const temporaryPath = join(targetDirectory, `.sync-state-${randomUUID()}.tmp`);
          const file = await open(temporaryPath, 'wx', 0o600);
          try {
            try {
              await file.writeFile(contents, 'utf8');
              await file.sync();
            } finally {
              await file.close();
            }
            await assertOwner(expectedOwner);
            await rename(temporaryPath, targetPath);
            await syncDirectory(targetDirectory);
          } catch (error) {
            await rm(temporaryPath, { force: true });
            throw error;
          }
        });
      });
    },
  };
}
